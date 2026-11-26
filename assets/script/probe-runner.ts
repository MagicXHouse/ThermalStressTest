import { director, Director, game, thermal } from 'cc';

/**
 * W3 一键归因探针（2D）——协议照抄一期汇报 p32/p33，只换场景：
 *
 *   预热 5s @1.00 → A1 10s @1.00 → B1 10s @0.70 → A2 10s @1.00 → B2 10s @0.70
 *   每段丢弃前 2s（换档那一帧 RT 重建、ft_max 尖峰），取 8s 稳态均值
 *   fpsA=(A1+A2)/2，fpsB=(B1+B2)/2，gain=(fpsB/fpsA-1)*100
 *   判定：>20% GPU 主导·PASS；<5% CPU 主导·FAIL；5~20% 混合·不可用
 *
 * 三处输出：控制台固定格式一行、屏幕 Label（同内容）、CSV（probe_segment 列）。
 * 计时全部走 Component.schedule（0.1s tick），不用 setInterval；帧时间由控制器 update 逐帧喂进来。
 *
 * 总时长 45±2s（5s 预热 + 40s 测量）。
 * probeGpu()/probeCpu() 会先自动把稳态帧率压进目标区间再开探针
 * （GPU 27–48fps，放宽整数层数跳档；CPU 30–45fps）；找不到负载点就明确报错，不硬跑。
 */
const PHASES = [
    { name: 'warmup', scale: 1.00, duration: 5, measured: false },
    { name: 'A1', scale: 1.00, duration: 10, measured: true },
    { name: 'B1', scale: 0.70, duration: 10, measured: true },
    { name: 'A2', scale: 1.00, duration: 10, measured: true },
    { name: 'B2', scale: 0.70, duration: 10, measured: true },
];

const LOW_SCALE = 0.70;      // 阈值/段长/低档倍率都不许改（任务书 §4.2 / §7）
const GAIN_GPU = 20;
const GAIN_CPU = 5;
const FPS_MIN = 30;
const FPS_MAX = 45;
// N1：GPU 组逐层加负载时，整数层数常常跳档（上一层 50fps、这层 28fps），
// 所以 GPU 自动找负载点放宽到 27–48fps，并在日志里打实测值；CPU 组仍按 30–45。
const GPU_FPS_MIN = 27;
const GPU_FPS_MAX = 48;
const SETTLE_MS = 1200;      // 加负载后等 RT/批处理/频率稳定
const SHOT_SETTLE_MS = 1500; // 换档后等下一帧 RT 重建完再抓

const TUNE_COUNTS = [100, 200, 400, 600, 800, 1000, 1200, 1500, 1800, 2100, 2400, 2700, 3000];
const TUNE_OPS = [4000, 8000, 12000, 16000, 20000];

interface Segment { sum: number; count: number; }

/** 一张截图：浏览器存 dataURL，微信小游戏存临时路径 + probe-shots 留档路径 */
interface ShotRecord {
    name: string;
    dataUrl: string;
    filePath?: string;
    archivePath?: string;
    error?: string;
}

export class ProbeRunner {
    private _ctrl: any;
    private _mode: 'idle' | 'probe' | 'tuneGpu' | 'tuneCpu' | 'shots' = 'idle';

    // 探针四段
    private _phase = -1;
    private _phaseStart = 0;
    private _seg: { [name: string]: Segment } = {};
    private _warm: Segment = { sum: 0, count: 0 };

    // 调度
    private _scheduled = false;

    // 自动找负载点
    private _tuneKind: 'gpu' | 'cpu' = 'gpu';
    private _gpuN = 1;
    private _cpuIdx = 0;
    private _cpuOps = 4000;
    private _cpuCount = 0;
    private _cpuStage: 'counts' | 'bisectCount' | 'ops' | 'bisectOps' = 'counts';
    private _loVal = 0;
    private _hiVal = 0;
    private _bisectLeft = 0;
    private _readAt = 0;
    private _readRetry = 0;
    private _lastAbove = -1;   // 最近一次 >45fps 的负载值

    // 截图
    private _shots: ShotRecord[] = [];
    private _shotIdx = 0;
    private _shotAt = 0;
    private _shotCb: ((url: string) => void) | null = null;
    private _shotPrevSprites = 0;
    private _shotPrevOverdraw = 0;
    private _shotPrevJsOps = 4000;

    private _destroyed = false;

    constructor (ctrl: any) {
        this._ctrl = ctrl;
        director.on(Director.EVENT_AFTER_RENDER, this._onAfterRender);
    }

    // ==================== 对外 ====================

    public get running (): boolean { return this._mode !== 'idle'; }

    /** 控制器每帧调用：只在"测量段的 2s 之后"累计帧时间 */
    public onFrame (dt: number): void {
        if (this._mode !== 'probe') return;
        const p = PHASES[this._phase];
        if (!p) return;
        const t = (performance.now() - this._phaseStart) / 1000;
        if (t < 2 || t > p.duration) return;   // 丢前 2s；段末到 tick 切档之间的帧也不计
        const ms = dt * 1000;
        if (!(ms > 0) || ms >= 1000) return;
        if (p.name === 'warmup') {
            this._warm.sum += ms;
            this._warm.count++;
        } else {
            const s = this._seg[p.name];
            if (s) {
                s.sum += ms;
                s.count++;
            }
        }
    }

    public runProbe (): void {
        if (this._busy()) return;
        if (!this._precheck()) return;
        this._startProbe('runProbe');
    }

    /** GPU 组：overdraw 1→32 逐档加，稳态进 27–48fps 后开探针（sprites 固定 0） */
    public probeGpu (): void {
        if (this._busy()) return;
        if (!this._precheck()) return;
        this._mode = 'tuneGpu';
        this._tuneKind = 'gpu';
        this._gpuN = 1;
        this._lastAbove = -1;
        this._ctrl.hideProbeResult();
        this._ensureScheduled();
        console.log('[Probe2D] probeGpu: 从 overdraw=1 开始加负载，目标稳态 27–48fps'
            + '（放宽档位；sprites=0，实测值会逐档打在日志里）');
        this._ctrl.setScale(1.0);   // 调参一律在 1.00 档做，否则探针 A1 的基线对不上
        this._applyGpu(1);
    }

    /** CPU 组：overdraw=1，sprites 从 100 往上加（必要时加 jsOps），稳态进 30–45fps 后开探针 */
    public probeCpu (): void {
        if (this._busy()) return;
        if (!this._precheck()) return;
        this._mode = 'tuneCpu';
        this._tuneKind = 'cpu';
        this._cpuIdx = 0;
        this._cpuOps = 4000;
        this._cpuStage = 'counts';
        this._lastAbove = -1;
        this._ctrl.hideProbeResult();
        this._ensureScheduled();
        console.log('[Probe2D] probeCpu: overdraw=1，sprites 从 ' + TUNE_COUNTS[0]
            + ' 开始加，目标稳态 30–45fps（jsOps=' + this._cpuOps + '）');
        this._ctrl.setScale(1.0);   // 调参一律在 1.00 档做
        this._applyCpu(TUNE_COUNTS[0], this._cpuOps);
    }

    /** 同取景抓 1.00 / 0.85 / 0.70 / 0.70+FSR 四张 */
    public captureShots (): void {
        if (this._busy()) return;
        // 冻结 SpriteSwarm：它在每帧动，四张图精灵位置不同，SSIM/肉眼都没法比。
        // 用 setSprites(0) 把 CPU 精灵层收起（3D 那边等价于 rot:0 冻结取景）。
        this._shotPrevSprites = Number(this._ctrl.spriteCount) || 0;
        this._shotPrevJsOps = Number(this._ctrl.jsOps) || 0;
        this._shotPrevOverdraw = Number(this._ctrl.overdrawCount) || 0;
        this._ctrl.setSprites(0);
        // 抓图用固定的 4 层：probeGpu 找到的几十层会把画面埋成一片灰，四张图没法比画质
        this._ctrl.setOverdraw(4);
        console.log('[Probe2D] captureShots: 冻结 SpriteSwarm（' + this._shotPrevSprites + ' → 0），保证四张取景一致');
        this._mode = 'shots';
        this._shotIdx = 0;
        this._shots = [];
        this._shotCb = null;
        this._ctrl.hideProbeResult();
        this._ctrl.setProbeSegment('shots');
        this._ensureScheduled();
        console.log('[Probe2D] captureShots: 同取景抓 1.00 / 0.85 / 0.70 / 0.70+FSR 四张（每档等 ' + SHOT_SETTLE_MS + 'ms）');
        this._applyShot(0);
    }

    public destroy (): void {
        this._destroyed = true;
        if (this._mode === 'shots') this._setFsr(false);   // 抓图中途销毁别把 FSR 留着
        this._unschedule();
        director.off(Director.EVENT_AFTER_RENDER, this._onAfterRender);
        this._mode = 'idle';
        this._shotCb = null;
    }

    // ==================== 探针时序 ====================

    private _startProbe (tag: string): void {
        this._mode = 'probe';
        this._phase = -1;
        this._warm = { sum: 0, count: 0 };
        this._seg = {};
        for (let i = 0; i < PHASES.length; i++) this._seg[PHASES[i].name] = { sum: 0, count: 0 };
        this._ctrl.hideProbeResult();
        this._ctrl.setProbeSegment('warmup');
        this._ensureScheduled();
        console.log('[Probe2D] ' + tag + ' 开始：预热 5s @1.00 → A1 10s → B1 10s → A2 10s → B2 10s'
            + '（每段丢前 2s，总时长 45±2s = 5s 预热 + 40s 测量）');
        this._enterPhase(0);
    }

    private _enterPhase (idx: number): void {
        // 换段前先把刚结束那一段写一行 CSV（此时 probe_segment 还是旧段名）
        if (idx > 0) this._ctrl.flushCsvRow();
        this._phase = idx;
        const p = PHASES[idx];
        this._phaseStart = performance.now();
        this._ctrl.setScale(p.scale);
        this._ctrl.setProbeSegment(p.name);
        console.log('[Probe2D] ' + p.name + ' start @' + p.scale.toFixed(2) + '（' + p.duration + 's）');
    }

    private _tickProbe (): void {
        const p = PHASES[this._phase];
        if (!p) return;
        const t = (performance.now() - this._phaseStart) / 1000;
        if (t < p.duration) return;

        if (p.name === 'warmup') {
            const wf = this._fpsOf('warmup');
            console.log('[Probe2D] warmup 稳态 ' + wf.toFixed(1) + 'fps');
            const cap = Number(game.frameRate);
            if (wf > 0 && cap > 0 && wf >= cap - 1) {
                this._abort('预热稳态 ' + wf.toFixed(1) + 'fps 撞上限 game.frameRate=' + cap
                    + '：先加负载（probeGpu/probeCpu）或取消限帧，否则 gain 会被封顶掩盖');
                return;
            }
        }

        if (this._phase >= PHASES.length - 1) {
            this._finishProbe();
            return;
        }
        this._enterPhase(this._phase + 1);
    }

    private _finishProbe (): void {
        const a1 = this._fpsOf('A1');
        const b1 = this._fpsOf('B1');
        const a2 = this._fpsOf('A2');
        const b2 = this._fpsOf('B2');
        if (!(a1 > 0) || !(b1 > 0) || !(a2 > 0) || !(b2 > 0)) {
            this._abort('四段中有段没采到帧（a1=' + a1.toFixed(1) + ' b1=' + b1.toFixed(1)
                + ' a2=' + a2.toFixed(1) + ' b2=' + b2.toFixed(1) + '）');
            return;
        }

        const fpsA = (a1 + a2) / 2;
        const fpsB = (b1 + b2) / 2;
        const gain = (fpsB / fpsA - 1) * 100;

        let verdict: string;
        let grade: string;
        if (gain > GAIN_GPU) {
            verdict = 'GPU 主导 · PASS';
            grade = 'gpu';
        } else if (gain < GAIN_CPU) {
            verdict = 'CPU 主导 · FAIL（2D 分辨率杠杆无收益）';
            grade = 'cpu';
        } else {
            verdict = '混合 · 不可用（建议 overdraw +4 重测）';
            grade = 'mixed';
        }

        const rounded = Math.round(gain);
        const pct = (rounded >= 0 ? '+' : '') + (rounded === 0 ? '0' : rounded);
        const od = this._ctrl.overdrawCount;
        const sp = this._ctrl.spriteCount;
        const line = '[Probe2D] overdraw=' + od + ' sprites=' + sp
            + ' | ' + PHASES[1].scale.toFixed(2) + ' → ' + PHASES[2].scale.toFixed(2)
            + ' | ' + fpsA.toFixed(1) + ' → ' + fpsB.toFixed(1) + ' fps (' + pct + '%) | ' + verdict;

        console.log(line);
        console.log('[Probe2D] segments A1=' + a1.toFixed(2) + ' A2=' + a2.toFixed(2)
            + ' B1=' + b1.toFixed(2) + ' B2=' + b2.toFixed(2)
            + ' | fpsA=' + fpsA.toFixed(2) + ' fpsB=' + fpsB.toFixed(2) + ' | gain=' + gain.toFixed(2) + '%');

        this._ctrl.showProbeResult(line);
        this._ctrl.flushCsvRow();          // B2 那一段的 CSV 行（probe_segment 还是 B2）
        this._ctrl.setProbeSegment('done');
        this._ctrl.setScale(1.0);
        this._mode = 'idle';
        this._unschedule();

        (globalThis as any).__probeLast = {
            line,
            verdict,
            grade,
            gain: Number(gain.toFixed(2)),
            fpsA: Number(fpsA.toFixed(2)),
            fpsB: Number(fpsB.toFixed(2)),
            a1: Number(a1.toFixed(2)),
            a2: Number(a2.toFixed(2)),
            b1: Number(b1.toFixed(2)),
            b2: Number(b2.toFixed(2)),
            overdraw: od,
            sprites: sp,
            jsOps: this._ctrl.jsOps ? this._ctrl.jsOps() : 0,
        };
        console.log('[Probe2D] 提示：CSV 的 probe_segment 列已记录 warmup/A1/B1/A2/B2，'
            + 'stress2d.getCsvText() 可取回全文');
    }

    private _fpsOf (name: string): number {
        const s = name === 'warmup' ? this._warm : this._seg[name];
        if (!s || s.count <= 0 || s.sum <= 0) return 0;
        return 1000 / (s.sum / s.count);
    }

    // ==================== 自动找负载点 ====================

    private _applyGpu (n: number): void {
        this._gpuN = n;
        this._ctrl.setSprites(0);
        this._ctrl.setOverdraw(n);
        console.log('[Probe2D] probeGpu: 试 overdraw=' + n + '（等 ' + SETTLE_MS + 'ms 稳态）');
        this._armRead();
    }

    private _applyCpu (count: number, ops: number): void {
        this._cpuCount = count;
        this._cpuOps = ops;
        this._ctrl.setOverdraw(1);
        this._ctrl.setSprites(count, ops);
        console.log('[Probe2D] probeCpu: 试 sprites=' + count + ' jsOps=' + ops
            + '（等 ' + SETTLE_MS + 'ms 稳态）');
        this._armRead();
    }

    private _armRead (): void {
        this._readAt = performance.now() + SETTLE_MS;
        this._readRetry = 0;
    }

    private _tickTune (): void {
        if (performance.now() < this._readAt) return;
        const fps = Number(this._ctrl.lastFps);
        if (!(fps > 0)) {
            if (++this._readRetry <= 10) {
                this._readAt = performance.now() + 300;
                return;
            }
            this._abort('读不到稳态帧率（lastFps=0），检查场景是否在渲染');
            return;
        }
        if (this._tuneKind === 'gpu') this._onGpuSample(fps);
        else this._onCpuSample(fps);
    }

    private _onGpuSample (fps: number): void {
        console.log('[Probe2D] probeGpu: overdraw=' + this._gpuN + ' 实测 '
            + fps.toFixed(1) + 'fps（目标 27–48）');
        if (fps >= GPU_FPS_MIN && fps <= GPU_FPS_MAX) {
            this._tuneOk('overdraw=' + this._gpuN + ' sprites=0', fps);
            return;
        }
        if (fps > GPU_FPS_MAX) {
            if (this._gpuN >= 256) {
                this._abort('probeGpu: overdraw=256 仍有 ' + fps.toFixed(1)
                    + 'fps（旋钮上限 256 层），找不到 27–48fps 负载点；这台机器 GPU 太快/场景不够重，'
                    + '可改用 setOverdraw(n) 手动定负载 + runProbe()，或换目标机');
                return;
            }
            this._applyGpu(this._gpuN + 1);
            return;
        }
        // fps < 27：上一层必然 >48（否则上面就成功了），整数层数跳过了 27–48
        if (this._gpuN <= 1) {
            this._abort('probeGpu: overdraw=1 只有 ' + fps.toFixed(1)
                + 'fps（<27），场景本身太重；可改用 setOverdraw(n) 手动定负载 + runProbe()，或减小场景负载');
            return;
        }
        this._abort('probeGpu: overdraw=' + this._gpuN + ' 只有 ' + fps.toFixed(1)
            + 'fps（<27），上一档 overdraw=' + (this._gpuN - 1)
            + ' 已高于 48fps，整数档位跳过了 27–48；可改用 setOverdraw(n) 手动定负载 + runProbe()');
    }

    private _onCpuSample (fps: number): void {
        if (this._inRange(fps)) {
            this._tuneOk('overdraw=1 sprites=' + this._cpuCount + ' jsOps=' + this._cpuOps, fps);
            return;
        }

        if (this._cpuStage === 'counts') {
            if (fps > FPS_MAX) {
                this._lastAbove = this._cpuCount;
                if (this._cpuIdx + 1 < TUNE_COUNTS.length) {
                    this._cpuIdx++;
                    this._applyCpu(TUNE_COUNTS[this._cpuIdx], this._cpuOps);
                    return;
                }
                // 3000 个还把帧率压在 45 以上 → 加 jsOps 继续压
                this._cpuStage = 'ops';
                this._lastAbove = 4000;   // 3000×4000 这一档已确认 >45fps
                this._cpuIdx = 1;         // 从 8000 开始（4000 已经试过）
                this._applyCpu(3000, TUNE_OPS[this._cpuIdx]);
                return;
            }
            // fps < 30：在上一档和这一档之间二分
            if (this._cpuIdx === 0) {
                this._abort('probeCpu: 最小 sprites=' + TUNE_COUNTS[0] + ' 就已低于 30fps（'
                    + fps.toFixed(1) + '），没有更小的负载点');
                return;
            }
            this._cpuStage = 'bisectCount';
            this._loVal = this._lastAbove > 0 ? this._lastAbove : TUNE_COUNTS[this._cpuIdx - 1];
            this._hiVal = this._cpuCount;
            this._bisectLeft = 4;
            this._bisectStep();
            return;
        }

        if (this._cpuStage === 'bisectCount') {
            if (fps > FPS_MAX) this._loVal = this._cpuCount;
            else this._hiVal = this._cpuCount;
            if (--this._bisectLeft <= 0) {
                this._abort('probeCpu: sprites=' + this._loVal + '~' + this._hiVal
                    + ' 之间找不到 30–45fps（最近 ' + fps.toFixed(1) + 'fps）');
                return;
            }
            this._bisectStep();
            return;
        }

        if (this._cpuStage === 'ops') {
            if (fps > FPS_MAX) {
                this._lastAbove = this._cpuOps;
                if (this._cpuIdx + 1 < TUNE_OPS.length) {
                    this._cpuIdx++;
                    this._applyCpu(3000, TUNE_OPS[this._cpuIdx]);
                    return;
                }
                this._abort('probeCpu: sprites=3000 + jsOps=20000 仍有 ' + fps.toFixed(1)
                    + 'fps，CPU 旋钮到顶也压不到 45fps 以下');
                return;
            }
            this._cpuStage = 'bisectOps';
            this._loVal = this._lastAbove > 0 ? this._lastAbove : 4000;
            this._hiVal = this._cpuOps;
            this._bisectLeft = 4;
            this._bisectStepOps();
            return;
        }

        // bisectOps
        if (fps > FPS_MAX) this._loVal = this._cpuOps;
        else this._hiVal = this._cpuOps;
        if (--this._bisectLeft <= 0) {
            this._abort('probeCpu: jsOps=' + this._loVal + '~' + this._hiVal
                + ' 之间找不到 30–45fps（最近 ' + fps.toFixed(1) + 'fps）');
            return;
        }
        this._bisectStepOps();
    }

    private _bisectStep (): void {
        const mid = Math.floor((this._loVal + this._hiVal) / 2);
        if (mid <= this._loVal || mid >= this._hiVal) {
            this._abort('probeCpu: sprites 二分区间收敛到 ' + this._loVal + '~' + this._hiVal
                + '，没有 30–45fps 的档位');
            return;
        }
        this._applyCpu(mid, this._cpuOps);
    }

    private _bisectStepOps (): void {
        const mid = Math.floor((this._loVal + this._hiVal) / 1000) * 1000;
        if (mid <= this._loVal || mid >= this._hiVal) {
            this._abort('probeCpu: jsOps 二分区间收敛到 ' + this._loVal + '~' + this._hiVal
                + '，没有 30–45fps 的档位');
            return;
        }
        this._applyCpu(3000, mid);
    }

    private _tuneOk (label: string, fps: number): void {
        const range = this._tuneKind === 'gpu' ? '27–48' : '30–45';
        console.log('[Probe2D] 负载点命中：' + label + '，稳态 ' + fps.toFixed(1)
            + 'fps（目标 ' + range + '），开探针');
        this._startProbe(this._tuneKind === 'gpu' ? 'probeGpu' : 'probeCpu');
    }

    private _inRange (fps: number): boolean {
        return fps >= FPS_MIN && fps <= FPS_MAX;
    }

    // ==================== 截图 ====================

    private _applyShot (idx: number): void {
        if (idx >= 4) {
            this._setFsr(false);
            this._restoreShotLoad();
            this._ctrl.setScale(1.0);
            this._ctrl.setProbeSegment('--');
            this._mode = 'idle';
            this._unschedule();
            console.log('[Probe2D] captureShots 完成：' + this._shots.length + ' 张'
                + '（浏览器 __probeShots 存 dataURL；微信存临时路径 + 相册 + probe-shots 留档）');
            return;
        }

        const scale = idx === 0 ? 1.0 : idx === 1 ? 0.85 : 0.70;
        const fsr = idx === 3;
        this._setFsr(fsr);
        if (fsr && !this._fsrOn()) {
            console.warn('[Probe2D] FSR 没打开/对 2D 窗口无效（W2 的 2D FSR 通道还没做），'
                + '第 4 张与 0.70 档画面可能一致，按任务书仍抓');
        }
        this._ctrl.setScale(scale);
        this._shotAt = performance.now() + SHOT_SETTLE_MS;
        this._shotIdx = idx;
        this._shotCb = null;
        console.log('[Probe2D] shot ' + (idx + 1) + '/4：scale=' + scale.toFixed(2)
            + (fsr ? ' + FSR' : '') + '，等 ' + SHOT_SETTLE_MS + 'ms 后抓帧');
    }

    private _tickShots (): void {
        if (this._shotCb) return;                 // 上一张还在等 after-render
        if (performance.now() < this._shotAt) return;
        const idx = this._shotIdx;
        const name = idx === 0 ? '1.00' : idx === 1 ? '0.85' : idx === 2 ? '0.70' : '0.70-fsr';
        this._shotCb = (url: string): void => {
            this._saveShot(name, url);
            this._applyShot(idx + 1);
        };
    }

    /** 在 after-render 同步读 canvas：此时 drawing buffer 还没被浏览器合成清掉 */
    private _onAfterRender = (): void => {
        if (!this._shotCb) return;
        const cb = this._shotCb;
        this._shotCb = null;
        let url = '';
        try {
            const canvas: any = (game as any).canvas;
            if (canvas && typeof canvas.toDataURL === 'function') {
                url = canvas.toDataURL('image/png');
            }
        } catch (e) {
            console.warn('[Probe2D] toDataURL 失败: ' + e);
        }
        cb(url);
    };

    private _saveShot (name: string, url: string): void {
        const filename = 'probe-' + name + '.png';
        const record: ShotRecord = { name, dataUrl: url };

        // 浏览器：保持 canvas.toDataURL + <a download> 不变
        if (url) {
            this._shots.push(record);
            (globalThis as any).__probeShots = this._shots;
            console.log('[Probe2D] shot ' + filename + '（' + Math.round(url.length / 1024) + 'KB）');
            const doc: any = (globalThis as any).document;
            if (doc && typeof doc.createElement === 'function') {
                try {
                    const a = doc.createElement('a');
                    a.href = url;
                    a.download = filename;
                    doc.body.appendChild(a);
                    a.click();
                    a.remove();
                } catch (e) { /* 浏览器禁止下载时忽略，dataURL 仍在 __probeShots */ }
            }
            return;
        }

        // 微信小游戏：canvas 没有 toDataURL，用 toTempFilePathSync 抓当前帧
        const wx: any = (globalThis as any).wx;
        const canvas: any = (game as any).canvas;
        if (wx && wx.getFileSystemManager && wx.env && canvas
            && typeof canvas.toTempFilePathSync === 'function') {
            let tmp = '';
            try {
                tmp = canvas.toTempFilePathSync({
                    x: 0,
                    y: 0,
                    width: canvas.width,
                    height: canvas.height,
                    destWidth: canvas.width,
                    destHeight: canvas.height,
                    fileType: 'png',
                });
            } catch (e) {
                record.error = 'toTempFilePathSync: ' + e;
                console.warn('[Probe2D] shot ' + filename + ' toTempFilePathSync 失败: ' + e);
            }

            if (tmp) {
                const fs = wx.getFileSystemManager();
                const dir = wx.env.USER_DATA_PATH + '/probe-shots';
                const dest = dir + '/' + filename;
                try { fs.mkdirSync(dir, true); } catch (e) { /* 已存在 */ }

                // 留档：工程外沙箱（adb pull / fs 读取）
                try {
                    try { if (typeof fs.unlinkSync === 'function') fs.unlinkSync(dest); } catch (e) { /* 不存在 */ }
                    if (typeof fs.copyFileSync === 'function') fs.copyFileSync(tmp, dest);
                    else fs.writeFileSync(dest, fs.readFileSync(tmp));
                    record.filePath = tmp;
                    record.archivePath = dest;
                    console.log('[Probe2D] shot ' + filename + ' 留档 ' + dest);
                } catch (e) {
                    record.error = (record.error ? record.error + '; ' : '') + 'copy: ' + e;
                    console.warn('[Probe2D] shot ' + filename + ' 留档失败: ' + e);
                }

                // 关键：进相册，真机才取得到
                try {
                    if (typeof wx.saveImageToPhotosAlbum === 'function') {
                        wx.saveImageToPhotosAlbum({
                            filePath: tmp,
                            success: () => console.log('[Probe2D] shot ' + filename + ' 已写入相册'),
                            fail: (err: any) => console.warn('[Probe2D] shot ' + filename
                                + ' 写入相册失败（检查相册权限）: ' + JSON.stringify(err)),
                        });
                    }
                } catch (e) {
                    record.error = (record.error ? record.error + '; ' : '') + 'album: ' + e;
                    console.warn('[Probe2D] shot ' + filename + ' saveImageToPhotosAlbum 异常: ' + e);
                }
            }
        } else {
            record.error = 'no toDataURL / no wx canvas.toTempFilePathSync';
            console.warn('[Probe2D] shot ' + filename + ' 抓帧失败：既没有 canvas.toDataURL，'
                + '也没有微信 canvas.toTempFilePathSync');
        }

        this._shots.push(record);
        (globalThis as any).__probeShots = this._shots;
    }

    /** 抓图结束后把 SpriteSwarm / overdraw 恢复回抓图前的值 */
    private _restoreShotLoad (): void {
        if (this._shotPrevSprites > 0) {
            this._ctrl.setSprites(this._shotPrevSprites, this._shotPrevJsOps);
            console.log('[Probe2D] captureShots: 恢复 SpriteSwarm ' + this._shotPrevSprites + ' 个');
        }
        if (this._shotPrevOverdraw > 0) this._ctrl.setOverdraw(this._shotPrevOverdraw);
    }

    private _setFsr (on: boolean): void {
        const th: any = thermal;
        try {
            if (th && typeof th.setFsrEnabled === 'function') th.setFsrEnabled(on);
            else if (on) console.warn('[Probe2D] 本包没有 thermal.setFsrEnabled，0.70+FSR 这张抓不到 FSR 差异');
        } catch (e) {
            console.warn('[Probe2D] setFsrEnabled(' + on + ') 失败: ' + e);
        }
    }

    private _fsrOn (): boolean {
        const th: any = thermal;
        try {
            return !!(th && typeof th.isFsrEnabled === 'function' && th.isFsrEnabled());
        } catch (e) {
            return false;
        }
    }

    // ==================== 前置自检 / 调度 / 中止 ====================

    private _precheck (): boolean {
        if (this._ctrl.enableThermalControl) {
            this._abort('enableThermalControl=true：温控会和探针抢 shadingScale，先关掉');
            return false;
        }
        const low = Number(this._ctrl.lowScale);
        if (Math.abs(low - LOW_SCALE) > 1e-6) {
            this._abort('探针低档必须 0.70（当前 ' + low.toFixed(2) + '），阈值/档位不许改');
            return false;
        }
        if (this._fsrOn()) {
            this._abort('FSR 开着：FSR 会吃掉降分辨率收益，先把 thermal.setFsrEnabled(false) 再跑');
            return false;
        }
        const cap = Number(game.frameRate);
        if (isFinite(cap) && cap > 0 && cap < 60) {
            this._abort('帧率被 game.frameRate=' + cap + ' 限制，56fps 封顶最多涨 7%，永远到不了 20% 阈值；'
                + '先把 game.frameRate 恢复到 60 或去掉 frame-limiter');
            return false;
        }
        const pipeline: any = (director as any).root?.pipeline;
        if (!pipeline || typeof pipeline.shadingScale !== 'number') {
            this._abort('当前管线没有 shadingScale（引擎没打 A2 补丁），降分辨率不会生效');
            return false;
        }
        return true;
    }

    private _busy (): boolean {
        if (this._mode === 'idle') return false;
        console.error('[Probe2D] 已有探针/调参/抓图在运行（mode=' + this._mode + '），本次调用忽略；'
            + '等它结束或重进场景');
        return true;
    }

    private _ensureScheduled (): void {
        if (this._scheduled || this._destroyed) return;
        this._ctrl.schedule(this._tick, 0.1);
        this._scheduled = true;
    }

    private _unschedule (): void {
        if (!this._scheduled) return;
        this._ctrl.unschedule(this._tick);
        this._scheduled = false;
    }

    private _abort (reason: string): void {
        if (this._destroyed) return;
        const wasShots = this._mode === 'shots';
        console.error('[Probe2D] 中止：' + reason);
        this._setFsr(false);   // 抓图/探针中断时别把 FSR 留在开启状态
        this._ctrl.showProbeResult('[Probe2D] 中止：' + reason, true);
        this._ctrl.setProbeSegment('--');
        this._ctrl.setScale(1.0);
        if (wasShots) this._restoreShotLoad();
        this._mode = 'idle';
        this._shotCb = null;
        this._unschedule();
        (globalThis as any).__probeLast = { error: reason };
    }

    /** 0.1s 调度心跳：按模式分发（计时用 schedule，不用 setInterval） */
    private _tick = (): void => {
        if (this._destroyed) return;
        if (this._mode === 'probe') this._tickProbe();
        else if (this._mode === 'tuneGpu' || this._mode === 'tuneCpu') this._tickTune();
        else if (this._mode === 'shots') this._tickShots();
    };
}
