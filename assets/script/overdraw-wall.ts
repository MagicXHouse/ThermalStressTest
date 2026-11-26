import {
    _decorator, Component, Node, Sprite, SpriteFrame, Texture2D, UITransform, Color, Layers, Rect, Size,
} from 'cc';

const { ccclass, property } = _decorator;

/**
 * GPU 旋钮（W3 2D 场景）：N 张全屏半透明 Sprite 叠层，只压填充率、不压 CPU。
 *
 * 为什么必须半透明：alpha < 1 时每层都走混合（SRC_ALPHA / ONE_MINUS_SRC_ALPHA），
 * 驱动不会把它当成不透明几何走 depth 快速路径，"加一层 = 每像素多着色一次"才成立。
 * 为什么每帧零逻辑：本组件没有 update()；节点只在 setCount() 时创建/显隐，
 * 加层成本全部落在 GPU 光栅化上，与 SpriteSwarm 的 CPU 负载解耦。
 *
 * 贴图是运行时生成的 2x2 纯白 Texture2D（不引资源、不依赖内置图集），
 * 颜色由 Sprite.color 给（深色 + 低 alpha，叠层把背景压暗，白字 Label 仍清晰）。
 */
@ccclass('OverdrawWall')
export class OverdrawWall extends Component {
    @property({ tooltip: '叠层数 = overdraw 旋钮（1–256）；每层 = 每像素多着色一次' })
    public count = 8;

    /** 每层 alpha 的存储（对外是下面的 alpha 访问器，改 property 会立即重绘） */
    private _alpha = 0.25;

    /**
     * 每层 alpha。用访问器而不是普通字段：Inspector / 运行时直接改 `wall.alpha`
     * 也会走 setter 重绘已创建的层（普通字段只在 setAlpha()/重建时才生效，是个坑）。
     */
    @property({ range: [0.05, 1, 0.05], slide: true, tooltip: '每层 alpha；必须 < 1，否则驱动可能走不透明快速路径' })
    public get alpha (): number {
        return this._alpha;
    }
    public set alpha (v: number) {
        const n = Number(v);
        const next = isFinite(n) ? Math.max(0.01, Math.min(1, n)) : 0.25;
        if (next === this._alpha) return;
        this._alpha = next;
        this.repaint();
    }

    @property({ tooltip: '取不到 Canvas 尺寸时用的全屏宽（设计分辨率 1280）' })
    public width = 1280;

    @property({ tooltip: '取不到 Canvas 尺寸时用的全屏高（设计分辨率 720）' })
    public height = 720;

    /** 已创建的层节点（只增不减，靠 active 复用，避免运行时反复建/销毁） */
    private _layers: Node[] = [];
    private _frame: SpriteFrame | null = null;
    private _areaW = 1280;
    private _areaH = 720;
    private _active = 0;

    protected onLoad (): void {
        this._ensureFrame();
        this._areaW = Math.max(1, Math.floor(this.width));
        this._areaH = Math.max(1, Math.floor(this.height));
        this.rebuild(this.count);
    }

    /** 当前真正叠着的层数（状态面板/探针读它） */
    public get overdraw (): number { return this._active; }

    /** 运行时重建：`stress2d.setOverdraw(n)` 的落地实现 */
    public setCount (n: number): void {
        this.count = this._clampCount(n);
        this.rebuild(this.count);
    }

    /** 按当前 alpha 重绘所有层（访问器 setter 也会调它） */
    public repaint (): void {
        for (let i = 0; i < this._layers.length; i++) this._paint(this._layers[i]);
    }

    /** 运行时调每层 alpha（验证"半透明 vs 不透明"是否真的改变填充成本） */
    public setAlpha (a: number): void {
        this.alpha = a;
        console.log('[Stress2D][overdraw] alpha = ' + this._alpha.toFixed(2));
    }

    /** Canvas 尺寸变化时同步全屏尺寸（只改 UITransform，不重建节点） */
    public setArea (w: number, h: number): void {
        const nw = Math.max(1, Math.floor(w));
        const nh = Math.max(1, Math.floor(h));
        if (nw === this._areaW && nh === this._areaH) return;
        this._areaW = nw;
        this._areaH = nh;
        for (let i = 0; i < this._layers.length; i++) {
            const t = this._layers[i].getComponent(UITransform);
            if (t) t.setContentSize(nw, nh);
        }
        console.log('[Stress2D][overdraw] 全屏尺寸同步为 ' + nw + 'x' + nh);
    }

    private rebuild (n: number): void {
        this._ensureFrame();
        const target = this._clampCount(n);
        while (this._layers.length < target) {
            this._layers.push(this._makeLayer(this._layers.length));
        }
        for (let i = 0; i < this._layers.length; i++) {
            const node = this._layers[i];
            const on = i < target;
            if (node.active !== on) node.active = on;
            if (on) this._paint(node);
        }
        this._active = target;
        console.log('[Stress2D][overdraw] ' + target + ' 层全屏半透明 Sprite（alpha='
            + this._alpha.toFixed(2) + '，全屏 ' + this._areaW + 'x' + this._areaH + '）');
    }

    private _makeLayer (idx: number): Node {
        const node = new Node('OverdrawLayer_' + idx);
        node.layer = Layers.Enum.UI_2D;
        node.parent = this.node;
        node.setPosition(0, 0, 0);

        const t = node.addComponent(UITransform);
        t.setContentSize(this._areaW, this._areaH);
        t.setAnchorPoint(0.5, 0.5);

        const sprite = node.addComponent(Sprite);
        sprite.type = Sprite.Type.SIMPLE;
        // CUSTOM：用 UITransform 的 1280x720 铺满，而不是 2x2 贴图原始尺寸
        sprite.sizeMode = Sprite.SizeMode.CUSTOM;
        sprite.spriteFrame = this._frame;
        return node;
    }

    private _paint (node: Node): void {
        const sprite = node.getComponent(Sprite);
        if (!sprite) return;
        // 蓝灰 + alpha：颜色明显区别于背景(26,34,46)，叠层能看出变亮/变实 ——
        // 原来的 (24,32,44) 和背景几乎同色，叠 32 层肉眼看不出变化，无法判断叠层到底有没有在画
        sprite.color = new Color(70, 90, 120, Math.round(this._alpha * 255));
    }

    private _clampCount (n: number): number {
        const v = Math.floor(Number(n));
        if (!isFinite(v)) return 1;
        return Math.max(1, Math.min(256, v));
    }

    /** 2x2 纯白贴图（运行时就地生成，避免引工程资源；packable=false 不被打进动态图集） */
    private _ensureFrame (): void {
        if (this._frame) return;
        const tex = new Texture2D();
        tex.reset({
            width: 2,
            height: 2,
            format: Texture2D.PixelFormat.RGBA8888,
            mipmapLevel: 1,
        });
        tex.uploadData(new Uint8Array([
            255, 255, 255, 255, 255, 255, 255, 255,
            255, 255, 255, 255, 255, 255, 255, 255,
        ]));
        const sf = new SpriteFrame();
        sf.texture = tex;
        // 运行时自建的 frame 不保证 rect/originalSize 有效，显式给一遍：
        // 缺 originalSize 时 SIMPLE 装配器可能算出 0 尺寸四边形（画不出来也不报错）
        sf.rect = new Rect(0, 0, 2, 2);
        sf.originalSize = new Size(2, 2);
        sf.packable = false;
        this._frame = sf;
    }
}
