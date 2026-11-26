import {
    _decorator, Component, Node, Label, LabelOutline, UITransform, director, view,
    ResolutionPolicy, cclegacy, game, Color, Layers,
} from 'cc';
import { OverdrawWall } from './overdraw-wall';
import { SpriteSwarm } from './sprite-swarm';
import { CsvRecorder } from './csv-recorder';
import { ProbeRunner } from './probe-runner';

const { ccclass, property } = _decorator;

/**
 * W3 2D 压测场景主控（3a 旋钮 + 状态面板；3b 一键归因探针）。
 *
 * 场景结构（scene-2d.scene，Canvas 下固定顺序）：
 *   Canvas
 *   ├── Camera          唯一相机，ortho，visibility = UI_2D | UI_3D（不含 DEFAULT）
 *   ├── BgSprite        1 张不透明背景（避免黑边）
 *   ├── OverdrawWall     GPU 旋钮：overdraw-wall.ts
 *   ├── SpriteSwarm      CPU 旋钮：sprite-swarm.ts
 *   ├── LabelGroup       5 个中文 Label（画质判定用，不参与动画）
 *   └── StatusPanel      状态面板（fps / ft_avg / shadingScale / overdraw / sprites / probe）
 *
 * 控制台入口（运行时挂在 globalThis.stress2d 上）：
 *   stress2d.setOverdraw(n)            重建 OverdrawWall（1–32）
 *   stress2d.setSprites(m, jsOps?)     重建 SpriteSwarm（0–3000）
 *   stress2d.setScale(s)               写 pipeline.shadingScale + forceResizeAllWindows
 *   stress2d.runProbe()                一键探针（5s 预热 + 四段 10s）
 *   stress2d.probeGpu() / probeCpu()   自动找负载点（GPU 27–48fps / CPU 30–45fps）后跑探针
 *   stress2d.captureShots()            同取景抓 1.00 / 0.85 / 0.70 / 0.70+FSR
 *   stress2d.getStatus() / logStatus() 当前实测值（探针与现场复现都读这个）
 *
 * 为什么 shadingScale 必须再调 forceResizeAllWindows：WebPipeline 的 setter 只写
 * pipelineSceneData，不重建 RT，会出现"值变了但 RT 尺寸没变"（见 StressTestController.setScale）。
 * 2D 场景里 0 台 DEFAULT 相机 → 走引擎 A2 整窗降分辨率（任务书 §1 前置条件）。
 */
@ccclass('Stress2DController')
export class Stress2DController extends Component {
    // ==================== 场景引用（Inspector 可拖；留空时按节点名兜底） ====================

    @property(OverdrawWall) public overdrawWall: OverdrawWall | null = null;
    @property(SpriteSwarm) public spriteSwarm: SpriteSwarm | null = null;
    @property(Label) public statusLabel: Label | null = null;
    @property(Node) public statusPanel: Node | null = null;
    @property(Node) public bgSprite: Node | null = null;
    @property(Node) public labelGroup: Node | null = null;

    // ==================== 启动负载（与任务书默认值一致） ====================

    @property({ tooltip: '启动时的 overdraw（1–32）；运行时用 setOverdraw(n)' })
    public startOverdraw = 8;

    @property({ tooltip: '启动时的 Sprite 数（0–3000）；运行时用 setSprites(m, jsOps)' })
    public startSprites = 0;

    @property({ tooltip: '每个 Sprite 每帧的 JS 浮点运算次数' })
    public startJsOps = 4000;

    @property({ tooltip: '探针低档倍率（必须 0.70，任务书不允许改；手动 setScale(0.5) 做引擎补丁自检）' })
    public probeLowScale = 0.70;

    @property({ tooltip: '探针前置检查：温控会和探针抢 shadingScale，开着必须关' })
    public enableThermalControl = false;

    // ==================== CSV 适配（CsvRecorder 只认这几个字段；2D 没有平面/立方体，固定 0） ====================

    public readonly planes = { count: 0 };
    public readonly cubes = { count: 0 };
    public writeCsv = true;

    // ==================== 实测状态 ====================

    private _fps = 0;
    private _ftAvg = 0;
    private _ftSum = 0;
    private _ftCount = 0;
    private _winStart = 0;
    private _panelTimer = 0;
    private _probeSegment = '--';

    private _canvasW = 1280;
    private _canvasH = 720;

    private _probe: ProbeRunner | null = null;
    private _csv: CsvRecorder | null = null;

    private _probeNode: Node | null = null;
    private _probeLabel: Label | null = null;

    /** 进场景前的全局设计分辨率（切回 3D 场景时还原，避免全局副作用） */
    private _oldDesign: { width: number; height: number; policy: any } | null = null;

    protected onLoad (): void {
        // 进入 2D 场景才把设计分辨率改成 1280x720（16:9，fitHeight）；
        // 先存旧值，onDestroy 还原，切回 3D 场景不会带着这个副作用。
        const oldSize = view.getDesignResolutionSize();
        this._oldDesign = {
            width: oldSize.width,
            height: oldSize.height,
            policy: view.getResolutionPolicy(),
        };
        view.setDesignResolutionSize(1280, 720, ResolutionPolicy.FIXED_HEIGHT);

        this._autoWire();
        this._syncCanvasSize(true);

        if (this.overdrawWall) this.overdrawWall.setCount(this.startOverdraw);
        else console.error('[Stress2D] 找不到 OverdrawWall 组件（场景节点丢了？）');
        if (this.spriteSwarm) this.spriteSwarm.setCount(this.startSprites, this.startJsOps);
        else console.error('[Stress2D] 找不到 SpriteSwarm 组件（场景节点丢了？）');

        this._probe = new ProbeRunner(this);
        this._csv = new CsvRecorder(this);
        this._csv.start();

        this._winStart = performance.now();
        this._panelTimer = 0;

        (globalThis as any).stress2d = this;
        console.log('[Stress2D] 场景就绪：overdraw=' + this.overdraw() + '，sprites=' + this.sprites()
            + '，jsOps=' + this.jsOps() + '，shadingScale=' + this.shadingScale().toFixed(2));
        console.log('  API: stress2d.setOverdraw(n) | setSprites(m, jsOps) | setScale(s) | runProbe() | probeGpu() | probeCpu() | captureShots() | getStatus()');
        console.log('  自检: stress2d.setScale(0.5) 画面必须明显变糊；不变糊 = 引擎没打 A2 补丁');
        if (this.enableThermalControl) {
            console.warn('[Stress2D] enableThermalControl=true：温控会写 shadingScale，与探针互斥（探针会拒绝运行）');
        }
        this.refreshPanel();

        // Canvas 的对齐/缩放由引擎在 onEnable 之后才完成，0.1s 后再同步一次尺寸
        this.scheduleOnce(() => this._syncCanvasSize(true), 0.1);
    }

    protected onDestroy (): void {
        const g: any = globalThis as any;
        if (g.stress2d === this) g.stress2d = null;

        if (this._probe) {
            this._probe.destroy();
            this._probe = null;
        }
        if (this._csv) {
            this._csv.stop();
            this._csv = null;
        }

        // shadingScale 也是全局状态：切回 3D 场景前还原 1.00（否则 3D 会带着 0.70 起跑）
        try {
            const pipeline: any = (director as any).root?.pipeline;
            if (pipeline && typeof pipeline.shadingScale === 'number' && pipeline.shadingScale !== 1) {
                pipeline.shadingScale = 1;
                cclegacy.rendering?.forceResizeAllWindows?.();
                console.log('[Stress2D] 已还原 shadingScale=1.00');
            }
        } catch (e) {
            console.warn('[Stress2D] 还原 shadingScale 失败: ' + e);
        }

        // 还原进场景前的设计分辨率/策略（全局 API 的副作用必须还回去）
        if (this._oldDesign) {
            view.setDesignResolutionSize(this._oldDesign.width, this._oldDesign.height, this._oldDesign.policy);
            console.log('[Stress2D] 已还原设计分辨率 ' + this._oldDesign.width + 'x' + this._oldDesign.height);
            this._oldDesign = null;
        }
    }

    protected update (dt: number): void {
        // 帧时间自采：0.5s 一个窗口，fps = 1000 / ft_avg（与 CSV 的 ft_avg_ms 同口径）
        const ms = dt * 1000;
        if (ms > 0 && ms < 1000) {
            this._ftSum += ms;
            this._ftCount++;
        }
        const now = performance.now();
        if (now - this._winStart >= 500 && this._ftCount > 0) {
            this._ftAvg = this._ftSum / this._ftCount;
            this._fps = this._ftAvg > 0 ? 1000 / this._ftAvg : 0;
            this._ftSum = 0;
            this._ftCount = 0;
            this._winStart = now;
        }

        if (this._csv) this._csv.tick();
        if (this._probe) this._probe.onFrame(dt);

        // 面板 4Hz 刷新：够现场看，又不给 update 增加可观测的负载
        this._panelTimer += dt;
        if (this._panelTimer >= 0.25) {
            this._panelTimer = 0;
            this._syncCanvasSize(false);
            this.refreshPanel();
        }
    }

    // ==================== 对外 API（globalThis.stress2d） ====================

    /** 重建 OverdrawWall：n = 全屏半透明叠层数（1–32） */
    public setOverdraw (n: number): void {
        if (!this.overdrawWall) {
            console.error('[Stress2D] setOverdraw: 没有 OverdrawWall 组件');
            return;
        }
        this.overdrawWall.setCount(n);
        this.refreshPanel();
    }

    /** 重建 SpriteSwarm：m = Sprite 数（0–3000），jsOps = 每个每帧浮点运算次数（0–20000） */
    public setSprites (m: number, jsOps?: number): void {
        if (!this.spriteSwarm) {
            console.error('[Stress2D] setSprites: 没有 SpriteSwarm 组件');
            return;
        }
        this.spriteSwarm.setCount(m, jsOps);
        this.refreshPanel();
    }

    /**
     * 写引擎的运行时分辨率倍率：pipeline.shadingScale + forceResizeAllWindows()。
     * s 必须是 (0, 1]；0.5 用来做"引擎 A2 补丁是否生效"的肉眼自检。
     */
    public setScale (s: number): void {
        const v = Number(s);
        if (!isFinite(v) || v <= 0 || v > 1) {
            console.error('[Stress2D] setScale: 只接受 (0, 1] 的倍率，收到 ' + s);
            return;
        }
        const root: any = (director as any).root;
        const pipeline = root ? root.pipeline : null;
        if (!pipeline || typeof pipeline.shadingScale !== 'number') {
            console.error('[Stress2D] setScale: 当前管线没有 shadingScale（引擎没打 A2 补丁）——降分辨率不会生效');
            return;
        }
        const from = Number(pipeline.shadingScale);
        pipeline.shadingScale = v;
        cclegacy.rendering?.forceResizeAllWindows?.();
        const readback = Number(pipeline.shadingScale);
        console.log('[Stress2D] shadingScale ' + from.toFixed(2) + ' → ' + readback.toFixed(2)
            + '（forceResizeAllWindows 已调用）');
        if (Math.abs(readback - v) > 1e-6) {
            console.warn('[Stress2D] setScale: readback(' + readback + ') != 目标(' + v + ')，检查管线实现');
        }
        this.refreshPanel();
    }

    /** 一键探针：预热 5s @1.00 → A1/B1/A2/B2 各 10s，每段丢前 2s；总时长 45±2s（5s 预热 + 40s 测量） */
    public runProbe (): void {
        this._ensureProbe();
        this._probe!.runProbe();
    }

    /** GPU 组：overdraw 从小到大加，找到稳态 27–48fps 后跑探针（sprites=0） */
    public probeGpu (): void {
        this._ensureProbe();
        this._probe!.probeGpu();
    }

    /** CPU 组：overdraw=1，把 sprites 拉高到稳态 30–45fps 后跑探针 */
    public probeCpu (): void {
        this._ensureProbe();
        this._probe!.probeCpu();
    }

    /** 同取景抓 1.00 / 0.85 / 0.70 / 0.70+FSR 四张（挂到 globalThis.__probeShots + 尝试下载） */
    public captureShots (): void {
        this._ensureProbe();
        this._probe!.captureShots();
    }

    /** 供探针写"当前段"（warmup / A1 / B1 / A2 / B2），面板与 CSV 都读它 */
    public setProbeSegment (seg: string): void {
        this._probeSegment = String(seg || '--');
        this.refreshPanel();
    }

    /** 屏幕 Label：探针结论（同控制台一行），isError=true 时显示红色 */
    public showProbeResult (text: string, isError: boolean = false): void {
        this._ensureProbeLabel();
        if (!this._probeNode || !this._probeLabel) return;
        this._probeNode.active = true;
        this._probeLabel.string = String(text || '');
        this._probeLabel.color = isError ? new Color(255, 120, 120, 255) : new Color(255, 255, 255, 255);
        this._syncProbeLabelRect();
    }

    /** 抓图/重跑前把上一轮结论收起，保持取景干净 */
    public hideProbeResult (): void {
        if (this._probeNode && this._probeNode.isValid) this._probeNode.active = false;
    }

    /** 当前实测 fps（0.5s 窗口） */
    public get lastFps (): number { return this._fps; }

    /** 探针低档倍率：读取时 clamp 到 (0,1)，防止手滑写成 0 / 1.2 让探针跑出无意义结果 */
    public get lowScale (): number {
        const v = Number(this.probeLowScale);
        if (!isFinite(v)) return 0.70;
        return Math.min(0.99, Math.max(0.01, v));
    }

    /** 与 3D 控制器同名的兼容入口（面板/脚本里习惯叫 drsLowScale） */
    public get drsLowScale (): number { return this.lowScale; }
    public set drsLowScale (v: number) { this.probeLowScale = v; }

    /** CSV 适配字段：当前 overdraw / sprites / 探针段 */
    public get overdrawCount (): number { return this.overdraw(); }
    public get spriteCount (): number { return this.sprites(); }
    public get probeSegment (): string { return this._probeSegment; }

    /** CSV 适配：CsvRecorder.cleanOld 会用到（本轮不调用，留一个安全实现） */
    public _log (msg: string): void {
        console.log('[Stress2D] ' + msg);
    }

    /** 当前 CSV 全文（探针结束后落盘/复制用） */
    public getCsvText (): string {
        return this._csv ? this._csv.getCsvText() : '';
    }

    /** 探针换段时立即落一行 CSV（在切 probe_segment 之前调用，记的是刚结束那一段） */
    public flushCsvRow (): void {
        if (this._csv) this._csv.flushNow();
    }

    /** 一次取全部实测值（探针、CSV 扩展、现场复现都读这里，避免各自造数） */
    public getStatus (): any {
        return {
            fps: Number(this._fps.toFixed(1)),
            ftAvgMs: Number(this._ftAvg.toFixed(2)),
            shadingScale: Number(this.shadingScale().toFixed(3)),
            overdraw: this.overdraw(),
            sprites: this.sprites(),
            jsOps: this.jsOps(),
            probeSegment: this._probeSegment,
            probeRunning: this._probe ? this._probe.running : false,
            canvasW: this._canvasW,
            canvasH: this._canvasH,
            designResolution: '1280x720',
            probeLowScale: this.lowScale,
            frameRateCap: Number(game.frameRate),
            thermalControl: this.enableThermalControl,
        };
    }

    /** 打一行 JSON 状态（真机控制台排查用） */
    public logStatus (): any {
        const s = this.getStatus();
        console.log('[Stress2D] status: ' + JSON.stringify(s));
        return s;
    }

    // ==================== 内部 ====================

    private _ensureProbe (): void {
        if (!this._probe) this._probe = new ProbeRunner(this);
    }

    /** 读 pipeline 的实时值（温控/外部脚本改过也能反映出来） */
    private shadingScale (): number {
        const pipeline: any = (director as any).root?.pipeline;
        const s = pipeline ? Number(pipeline.shadingScale) : 1;
        return isFinite(s) && s > 0 ? s : 1;
    }

    private overdraw (): number {
        return this.overdrawWall ? this.overdrawWall.overdraw : 0;
    }

    private sprites (): number {
        return this.spriteSwarm ? this.spriteSwarm.sprites : 0;
    }

    private jsOps (): number {
        return this.spriteSwarm ? this.spriteSwarm.jsOps : 0;
    }

    /** 状态面板：一行一个指标，便于手机拍照取证 */
    public refreshPanel (): void {
        if (!this.statusLabel || !this.statusLabel.isValid) return;
        const scale = this.shadingScale();
        const line = [
            'fps          ' + this._fps.toFixed(1),
            'ft_avg       ' + this._ftAvg.toFixed(1) + ' ms',
            'shadingScale ' + scale.toFixed(2) + ' (live)',
            'overdraw     ' + this.overdraw(),
            'sprites      ' + this.sprites() + ' (jsOps ' + this.jsOps() + ')',
            'probe        ' + this._probeSegment,
        ];
        this.statusLabel.string = line.join('\n');
    }

    /** 探针结论 Label（运行时创建，场景里不留节点；抓图时会被收起） */
    private _ensureProbeLabel (): void {
        if (this._probeNode && this._probeNode.isValid) return;
        const node = new Node('ProbeResult');
        node.layer = Layers.Enum.UI_2D;
        node.parent = this.node;

        const t = node.addComponent(UITransform);
        t.setContentSize(1240, 56);
        t.setAnchorPoint(0.5, 0.5);

        const label = node.addComponent(Label);
        label.fontSize = 22;
        label.lineHeight = 28;
        label.color = new Color(255, 255, 255, 255);
        label.horizontalAlign = Label.HorizontalAlign.CENTER;
        label.verticalAlign = Label.VerticalAlign.CENTER;
        label.overflow = Label.Overflow.SHRINK;
        label.enableWrapText = false;

        const outline = node.addComponent(LabelOutline);
        outline.color = new Color(0, 0, 0, 255);
        outline.width = 2;

        node.active = false;
        this._probeNode = node;
        this._probeLabel = label;
        this._syncProbeLabelRect();
    }

    private _syncProbeLabelRect (): void {
        if (!this._probeNode || !this._probeNode.isValid) return;
        const t = this._probeNode.getComponent(UITransform);
        if (t) t.setContentSize(Math.min(this._canvasW - 40, 1600), 56);
        this._probeNode.setPosition(0, -this._canvasH / 2 + 48, 0);
    }

    /** Inspector 引用留空时按场景约定名兜底，避免拖漏一个引用整个面板空白 */
    private _autoWire (): void {
        const find = (name: string): Node | null => this.node.getChildByName(name);
        if (!this.overdrawWall) {
            const n = find('OverdrawWall');
            if (n) this.overdrawWall = n.getComponent(OverdrawWall);
        }
        if (!this.spriteSwarm) {
            const n = find('SpriteSwarm');
            if (n) this.spriteSwarm = n.getComponent(SpriteSwarm);
        }
        if (!this.bgSprite) this.bgSprite = find('BgSprite');
        if (!this.labelGroup) this.labelGroup = find('LabelGroup');
        if (!this.statusPanel) this.statusPanel = find('StatusPanel');
        if (!this.statusLabel && this.statusPanel) {
            this.statusLabel = this.statusPanel.getComponentInChildren(Label);
        }
    }

    /** 画布尺寸/比例变化时：背景铺满、旋钮区同步、面板贴左上角、结论 Label 贴底 */
    private _syncCanvasSize (force: boolean): void {
        const t = this.node.getComponent(UITransform);
        let w = t ? t.contentSize.width : 1280;
        let h = t ? t.contentSize.height : 720;
        if (!(w > 0) || !(h > 0)) {
            w = 1280;
            h = 720;
        }
        const changed = Math.abs(w - this._canvasW) > 0.5 || Math.abs(h - this._canvasH) > 0.5;
        if (!changed && !force) return;
        this._canvasW = w;
        this._canvasH = h;

        this.overdrawWall?.setArea(w, h);
        this.spriteSwarm?.setArea(w, h);

        // 背景铺满画布（非 16:9 设备上也不留黑边）
        const bgT = this.bgSprite ? this.bgSprite.getComponent(UITransform) : null;
        if (bgT) bgT.setContentSize(w, h);

        // 状态面板固定贴左上角（anchor 0,1）
        if (this.statusPanel) {
            const st = this.statusPanel.getComponent(UITransform);
            if (st) st.setAnchorPoint(0, 1);
            this.statusPanel.setPosition(-w / 2 + 20, h / 2 - 20, 0);
        }
        // 文字组保持画面中心
        if (this.labelGroup) this.labelGroup.setPosition(0, 0, 0);

        this._syncProbeLabelRect();
    }
}
