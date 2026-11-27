import { TIER_PRESETS } from './tier-presets';

/**
 * 档位 → 负载的唯一入口，以及共用阶梯安装。
 *
 * 自动/手动场景都只通过 applyTierPreset() 改负载，避免两边各写一套 spawn/plane 逻辑。
 * 这里必须保持幂等：引擎升档/restore 时可能对同一档重复回调 onApply，重复应用同一档不能产生副作用。
 */

/** 负载 rig 的最小接口；load-rig.ts 实现它，但这里不 import 组件类。 */
export interface LoadRigLike {
    setSpawnCount(count: number): void;
    setHeatPlaneCount(count: number): void;
}

let rig: LoadRigLike | null = null;
/** 场景加载顺序不保证 controller 先于 Panel：先记住最后一次档位请求，bind 后补一次。 */
let pendingIndex: number | null = null;

/** 由模式控制器在 start() 里绑定当前场景的 LoadRig。 */
export function bind (loadRig: LoadRigLike | null): void {
    rig = loadRig;
    if (rig && pendingIndex !== null) {
        const index = pendingIndex;
        pendingIndex = null;
        applyTierPreset(index);
    }
}

/**
 * 安装“base + 降档阶梯”。两个模式控制器共用这一份，避免 ladder 代码重复。
 * 每档 onApply 只调用 applyTierPreset；onTierChange / UI 由调用方自己接。
 */
export function installTierLadder (th: any): boolean {
    if (!th || typeof th.setDowngradeLadder !== 'function') {
        console.warn('[Preset] thermal.setDowngradeLadder 不可用，跳过阶梯安装');
        return false;
    }
    const ladder = TIER_PRESETS.slice(1).map((_p, i) => ({
        business: true as const,   // 只改业务负载（立方体/热平面），不动引擎杠杆
        onApply: () => applyTierPreset(i + 1),
    }));
    const base = { onApply: () => applyTierPreset(0) };
    th.setDowngradeLadder(ladder, { base });
    return true;
}

export function applyTierPreset (index: number): void {
    const p = TIER_PRESETS[index];
    if (!p) {
        console.warn('[Preset] 未知档位 index=' + index + '（合法 0~' + (TIER_PRESETS.length - 1) + '），已忽略');
        return;
    }
    if (!rig) {
        pendingIndex = index;
        return;
    }

    // 幂等：同一档重复调用只是把同样的数量再写一次，不会叠加负载。
    rig.setSpawnCount(p.cubes);
    rig.setHeatPlaneCount(p.gpuLayers);
    console.log('[Preset] 应用档位 ' + index + '（' + p.label + '）'
        + 'cubes=' + p.cubes + ' gpu=' + p.gpuLayers);
}
