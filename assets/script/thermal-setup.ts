import { thermal } from 'cc';
import { ThermalBridge } from './thermal-bridge';

/**
 * 温控生命周期唯一入口（非组件）。
 *
 * 两个场景共用这一段启动流程：加载 FSR 材质 → setFsrMaterial → thermal.enable →
 * 按场景开关应用 scale/frameRate 杠杆。谁在什么时候 enable / disable 由各场景控制器决定，
 * 这里只负责“把引擎 thermal 正确地打开/关闭”，不持有任何场景节点。
 */
export interface ThermalSetupOptions {
    enableThermalControl: boolean;
    enableScale: boolean;
    enableFrameRate: boolean;
}

class ThermalSetup {
    private _bridge: ThermalBridge | null = null;
    private _opts: ThermalSetupOptions | null = null;

    /** 先加载 FSR 材质，再 enable；onReady 在 enable 完成（或明确跳过）后调用。 */
    public enable (opts: ThermalSetupOptions, onReady?: () => void): void {
        this._opts = opts;
        if (!opts.enableThermalControl) {
            console.log('[StressTest] modeEnabled=false：不启用温控，只保留纯负载采样');
            onReady?.();
            return;
        }
        if (this._bridge && this._bridge.isActive()) {
            onReady?.();
            return;
        }

        // thermal-bridge 会读取这些字段；core-only 包没有引擎侧自动循环，
        // 这里的阈值/预热只用于让 enable 的 config 完整，不参与项目侧判定。
        const bridge = new ThermalBridge({
            thermalMinFrameRate: 30,
            thermalTriggerPercent: 10,
            thermalScaleTiersText: '',
            thermalMinScale: 0.7,
            thermalWarmupSeconds: 0,
            enableAutoUpgrade: false,
            probeIntervalSeconds: 60,
            recoveryProbeSeconds: 15,
            downgradeOrder: 0,
            enableScaleControl: opts.enableScale,
            enableFrameRateControl: opts.enableFrameRate,
            enableFsr: true,
            _log: () => { /* load-rig 的日志不在这里重复 */ },
        });
        bridge.initFsr(() => {
            bridge.on();
            const th: any = thermal as any;
            th.setScaleEnabled?.(opts.enableScale);
            th.setFrameRateEnabled?.(opts.enableFrameRate);
            this._bridge = bridge;
            onReady?.();
        });
    }

    public disable (): void {
        this._bridge?.off();
        this._bridge = null;
    }

    public pause (): void {
        this._bridge?.pause();
    }

    public resume (): void {
        this._bridge?.resume();
    }

    public diagFsr (): any {
        return this._bridge ? this._bridge.diagFsr() : { available: false, reason: 'thermal not enabled' };
    }

    public isActive (): boolean {
        return !!(this._bridge && this._bridge.isActive());
    }

    public isAvailable (): boolean {
        const th: any = thermal as any;
        return !!(th && typeof th.enable === 'function');
    }

    public getState (): any {
        const th: any = thermal as any;
        return th && typeof th.getState === 'function'
            ? th.getState()
            : { level: -1, shadingScale: 1, frameRate: 0, enabled: false };
    }

    public get opts (): ThermalSetupOptions | null {
        return this._opts;
    }
}

export const thermalSetup = new ThermalSetup();
