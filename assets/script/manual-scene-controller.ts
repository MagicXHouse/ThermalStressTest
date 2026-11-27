import { _decorator, Component, Label, director, thermal } from 'cc';
import { thermalSetup } from './thermal-setup';
import { TIER_PRESETS } from './tier-presets';
import { bind, applyTierPreset, installTierLadder } from './load-applier';
import type { LoadRig } from './load-rig';

const { ccclass, property } = _decorator;

/**
 * 手动场景专属控制器：注册档位表 + 每档 onApply + 按钮方法。
 *
 * 只依赖 cc、thermal-setup、tier-presets、load-applier 和 load-rig 的类型；
 * 不 import auto-scene-controller。onApply 不继承，所以 base/1/2 档都由 installTierLadder 显式安装。
 */
@ccclass('ManualSceneController')
export class ManualSceneController extends Component {
    @property(Label)
    public labelTier: Label | null = null;

    private _thermal: any = null;
    private _lastContext: any = null;
    private _rig: LoadRig | null = null;

    public start (): void {
        this._rig = this._findRig();
        bind(this._rig);
        thermalSetup.enable(this._options(), () => {
            this.registerLadder(thermal);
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

    public registerLadder (th: any): void {
        this._thermal = th;
        if (!installTierLadder(th)) return;
        th.onTierChange((ctx: any) => {
            this._lastContext = ctx;
            this.refreshLabel();
        });
    }

    public onClickDown (): void {
        this._step(1);
        this.refreshLabel();
    }

    public onClickUp (): void {
        this._step(-1);
        this.refreshLabel();
    }

    public onClickRestore (): void {
        this._thermal?.restore?.();
        applyTierPreset(0);
        this.refreshLabel();
    }

    public onClickTier (_e: any, index: string): void {
        const n = Number(index);
        if (!Number.isFinite(n)) {
            console.warn('[ManualTier] onClickTier 收到非法 index=' + index);
            return;
        }
        this._thermal?.setTier?.(n);
        this.refreshLabel();
    }

    public switchToAuto (): void {
        director.loadScene('scene_3d_auto');
    }


    /** 当前模式名：手动/自动场景的可靠标识（Scene.name 在运行时是空串） */
    public sceneModeName (): string {
        return 'manual';
    }

    public refreshLabel (): void {
        if (!this.labelTier) return;
        const tier = this._thermal && typeof this._thermal.getTier === 'function'
            ? Number(this._thermal.getTier()) : -1;
        const preset = TIER_PRESETS[tier];
        const ctx = this._lastContext;
        const callback = ctx
            ? '#' + String(ctx.index) + ' prev=' + String(ctx.previous) + ' reason=' + String(ctx.reason)
            : '无';
        this.labelTier.string = '当前档位 ' + String(tier)
            + '（' + (preset ? preset.label : '—') + '）'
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
                    this.registerLadder(thermal);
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
}
