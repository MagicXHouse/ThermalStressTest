import { _decorator, Component, Label, Toggle, director, thermal } from 'cc';
import { thermalSetup } from './thermal-setup';
import { bind, applyTierPreset, installTierLadder } from './load-applier';
import type { LoadRig } from './load-rig';

const { ccclass, property } = _decorator;

/**
 * 自动场景专属控制器：自动升降档 + 该场景的命令转发。
 *
 * 只依赖 cc、thermal-setup、tier-presets、load-applier 和 load-rig 的类型；
 * 不 import manual-scene-controller。LoadRig 只负责负载/CSV/UI，热控生命周期在 thermal-setup。
 */
@ccclass('AutoSceneController')
export class AutoSceneController extends Component {
    @property(Label)
    public labelStatus: Label | null = null;

    private _ftWindow: number[] = [];
    private _cooldown = 0;
    private _thermal: any = null;
    private _autoEnabled = true;
    private _lastAction = '—';
    private _lastContext: any = null;
    private _rig: LoadRig | null = null;

    public start (): void {
        this._rig = this._findRig();
        bind(this._rig);
        thermalSetup.enable(this._options(), () => {
            this._install();
            applyTierPreset(0);
            if (this._rig) this._rig.modeActive = thermalSetup.isActive();
        });
        this._rig?.registerModeCommands((name, arg) => this._onModeCommand(name, arg));
        this.refreshLabel();
    }

    public onDestroy (): void {
        thermalSetup.disable();
        if (this._rig) this._rig.modeActive = false;
    }

    public setEnabled (on: boolean): void {
        this._autoEnabled = on;
        this._ftWindow.length = 0;
        this._cooldown = 0;
        this.refreshLabel();
    }

    public onToggleAuto (t: Toggle): void {
        this.setEnabled(t.isChecked);
    }

    public switchToManual (): void {
        director.loadScene('scene_3d_manual');
    }

    public update (dt: number): void {
        this._ftWindow.push(dt * 1000);
        if (this._ftWindow.length > 300) this._ftWindow.shift();

        if (!this._autoEnabled || this._ftWindow.length < 60) {
            this.refreshLabel();
            return;
        }
        if (this._cooldown > 0) {
            this._cooldown = Math.max(0, this._cooldown - dt);
            this.refreshLabel();
            return;
        }

        const avg = this._ftWindow.reduce((s, v) => s + v, 0) / this._ftWindow.length;
        const budget = 16.67;
        if (avg > budget * 1.10) {
            if (this._step(1)) {
                this._cooldown = 10;
                this._lastAction = 'down';
                this._ftWindow.length = 0;
            }
        } else if (avg < budget * 0.85) {
            if (this._step(-1)) {
                this._cooldown = 20;
                this._lastAction = 'up';
                this._ftWindow.length = 0;
            }
        }
        this.refreshLabel(avg);
    }


    /** 当前模式名：手动/自动场景的可靠标识（Scene.name 在运行时是空串） */
    public sceneModeName (): string {
        return 'auto';
    }

    public refreshLabel (avg?: number): void {
        if (!this.labelStatus) return;
        const tier = this._thermal && typeof this._thermal.getTier === 'function'
            ? Number(this._thermal.getTier()) : -1;
        const value = avg !== undefined ? avg : this._currentAvg();
        const ctx = this._lastContext;
        const callback = ctx
            ? '#' + String(ctx.index) + ' prev=' + String(ctx.previous) + ' reason=' + String(ctx.reason)
            : '无';
        this.labelStatus.string = '档位 ' + String(tier) + ' / avg '
            + (Number.isFinite(value) ? value.toFixed(2) : '—') + 'ms / 上次 ' + this._lastAction
            + '\n上次回调: ' + callback;
    }

    private _findRig (): LoadRig | null {
        return (this.node.scene?.getComponentInChildren('LoadRig') as LoadRig | null) ?? null;
    }

    private _options () {
        return {
            enableThermalControl: this._rig ? this._rig.modeEnabled : true,
            enableScale: this._rig ? this._rig.enableScale : true,
            enableFrameRate: this._rig ? this._rig.enableFrameRate : true,
        };
    }

    private _install (): void {
        this._thermal = thermal;
        installTierLadder(thermal);
        thermal.onTierChange((ctx: any) => {
            this._lastContext = ctx;
            this.refreshLabel();
        });
    }

    private _onModeCommand (name: string, arg: string): any {
        switch (name) {
            case 'down': return this._step(1);
            case 'up': return this._step(-1);
            case 'tier': {
                // 无参数 = 读取当前档位（控制台排查用）；tier:N = 设置档位
                if (arg === '') return this._thermal?.getTier?.() ?? -1;
                const n = Number(arg);
                if (!Number.isFinite(n)) return false;
                const ok = this._thermal?.setTier?.(n);
                this.refreshLabel();
                return ok;
            }
            case 'mode': return this.sceneModeName();
            case 'probe': {
                // 引擎探针：business 字段只有新引擎认得。会临时替换阶梯，结束后还原。
                const th: any = this._thermal;
                if (!th) return 'thermal 未就绪';
                const before = (th.getDowngradeLadder?.() ?? []).length;
                th.setDowngradeLadder([{ business: true, onApply: () => {} }], { frameRate: 60 });
                const after = (th.getDowngradeLadder?.() ?? []).length;
                installTierLadder(th);   // 还原本工程的阶梯
                return {
                    engine: after === 2 ? 'new (business 支持)' : 'old (business 被当未知字段丢弃)',
                    ladderBefore: before,
                    ladderAfterProbe: after,
                };
            }
            case 'ladder': {
                // 打印档位表：索引 0 = base，后面依次是降档阶梯
                const list = this._thermal?.getDowngradeLadder?.() ?? [];
                return list.map((t: any, i: number) => ({
                    index: i, frameRate: t.frameRate, scale: t.scale, hasOnApply: typeof t.onApply === 'function',
                }));
            }
            case 'state': return thermalSetup.getState();
            case 'on':
                thermalSetup.enable(this._options(), () => {
                    this._install();
                    applyTierPreset(0);
                    if (this._rig) this._rig.modeActive = thermalSetup.isActive();
                });
                return true;
            case 'off':
                thermalSetup.disable();
                if (this._rig) this._rig.modeActive = false;
                return true;
            case 'pause':
                thermalSetup.pause();
                return true;
            case 'resume':
                thermalSetup.resume();
                return true;
            case 'diag':
                return thermalSetup.diagFsr();
            default:
                return undefined;
        }
    }

    /** core-only 兼容：stepDown/stepUp 可能因没有 auto executor 返回 false，退回 setTier。 */
    private _step (dir: number): boolean {
        const t = this._thermal;
        if (!t) return false;
        const ok = dir > 0 ? t.stepDown() : t.stepUp();   // dir = 档位索引增量：+1 更深（降档）
        if (ok) return true;

        const cur = typeof t.getTier === 'function' ? Number(t.getTier()) : -1;
        const ladder = typeof t.getDowngradeLadder === 'function' ? t.getDowngradeLadder() : [];
        const max = Math.max(0, (ladder ? ladder.length : 0) - 1);
        if (cur < 0 || max <= 0) return false;
        const next = cur + dir;
        if (next < 0 || next > max) return false;
        return !!t.setTier(next);
    }

    private _currentAvg (): number {
        if (this._ftWindow.length === 0) return NaN;
        return this._ftWindow.reduce((s, v) => s + v, 0) / this._ftWindow.length;
    }

}
