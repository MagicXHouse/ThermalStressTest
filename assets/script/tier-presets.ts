/**
 * 档位预设表 —— 只放数据，不放逻辑。
 *
 * 索引 0 = 基准档；后面依次是降档阶梯，必须从好到差。
 * 以后要改“第几档长什么样”，只改这个数组；自动/手动两个场景都会通过 load-applier 走同一份表。
 */
export interface TierPreset {
    cubes: number;
    gpuLayers: number;
    label: string;
}

export const TIER_PRESETS: TierPreset[] = [
    { cubes: 1000, gpuLayers: 3, label: '正常' },
    { cubes: 1000, gpuLayers: 0, label: '降一档：去掉 GPU 负载' },
    { cubes: 0,    gpuLayers: 0, label: '降两档：去掉立方体' },
];
