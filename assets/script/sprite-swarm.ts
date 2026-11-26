import {
    _decorator, Component, Node, Sprite, SpriteFrame, Texture2D, UITransform, Color, Layers, Rect, Size,
} from 'cc';

const { ccclass, property } = _decorator;

/** 一个 swarmer：节点 + 固定种子的轨道参数 + 累加器（防止 JIT 把 JS 运算优化掉） */
interface SwarmItem {
    node: Node;
    baseX: number;
    baseY: number;
    radius: number;
    speed: number;
    phase: number;
    angle0: number;
    acc: number;
    /** 上次布局时的画布宽（尺寸变了要按新区域重算落点） */
    placedW: number;
}

/**
 * CPU 旋钮（W3 2D 场景）：M 个 32x32 小 Sprite，每帧每个 Sprite 做
 * 旋转 + atan2/cos/sin 算圆周位移 + jsOpsPerSprite 次浮点运算。
 *
 * 物理含义：加一个 Sprite = 每帧多一份 JS 顺序运算，与屏幕像素量无关
 * （对照组 probeCpu() 就是"overdraw=1 + 拉高 sprites"，预期 gain 0~+5%）。
 *
 * 合批：所有 Sprite 共用同一张运行时生成的 32x32 圆形贴图和同一个材质，
 * 颜色写在顶点上（不打断 2D 合批），所以 draw call 不随数量线性涨。
 * 位置/角度用固定种子生成，重进场景布局一致，便于截图对比。
 */
@ccclass('SpriteSwarm')
export class SpriteSwarm extends Component {
    @property({ tooltip: 'Sprite 数量 = CPU 旋钮（0–3000）' })
    public count = 0;

    @property({ range: [0, 20000, 100], slide: true, tooltip: '每个 Sprite 每帧的 JS 浮点运算次数（默认 4000）' })
    public jsOpsPerSprite = 4000;

    @property({ tooltip: '单个 Sprite 的显示边长（32 = 屏幕占比可忽略）' })
    public spriteSize = 32;

    /** 已创建的节点池（只增不减，靠 active 复用） */
    private _items: SwarmItem[] = [];
    private _frame: SpriteFrame | null = null;
    private _areaW = 1280;
    private _areaH = 720;
    private _active = 0;
    private _jsOps = 4000;
    private _t = 0;

    protected onLoad (): void {
        this._ensureFrame();
        this._readCanvasArea();
        this._jsOps = this._clampOps(this.jsOpsPerSprite);
        this.rebuild(this.count, this._jsOps);
    }

    /** 当前真实 Sprite 数（状态面板/探针读它） */
    public get sprites (): number { return this._active; }

    /** 当前每个 Sprite 每帧的 JS 运算次数 */
    public get jsOps (): number { return this._jsOps; }

    /** 运行时重建：`stress2d.setSprites(m, jsOps)` 的落地实现 */
    public setCount (m: number, jsOps?: number): void {
        const n = this._clampCount(m);
        if (jsOps !== undefined) this._jsOps = this._clampOps(jsOps);
        this.count = n;
        this.jsOpsPerSprite = this._jsOps;
        this.rebuild(n, this._jsOps);
    }

    /** Canvas 尺寸变化时重算固定种子的落点（不重建节点） */
    public setArea (w: number, h: number): void {
        const nw = Math.max(1, Math.floor(w));
        const nh = Math.max(1, Math.floor(h));
        if (nw === this._areaW && nh === this._areaH) return;
        this._areaW = nw;
        this._areaH = nh;
        for (let i = 0; i < this._items.length; i++) this._place(this._items[i], i, false);
        console.log('[Stress2D][swarm] 画布尺寸同步为 ' + nw + 'x' + nh);
    }

    protected update (dt: number): void {
        const n = this._active;
        if (n <= 0) return;

        this._t += dt;
        const t = this._t;
        const ops = this._jsOps;
        const DEG = 57.29577951308232;

        for (let i = 0; i < n; i++) {
            const it = this._items[i];

            // ① 圆周位移：atan2/cos/sin（任务书要求的三个函数都在热路径上）
            const a = it.phase + t * it.speed;
            const cx = it.baseX + Math.cos(a) * it.radius;
            const cy = it.baseY + Math.sin(a) * it.radius;
            const ang = Math.atan2(cy - it.baseY, cx - it.baseX);

            // ② 旋转 + 位移
            it.node.setPosition(cx, cy, 0);
            it.node.angle = it.angle0 + ang * DEG;

            // ③ 纯 JS 浮点负载：依赖链累加，每次循环正好 1 次浮点加法；
            //    JIT 无法折叠（浮点舍入要求逐次相加），结果写回对象不会被 DCE 掉。
            let acc = it.acc;
            const step = (cx * 0.5 + cy * 0.25) * 1e-9;
            for (let k = 0; k < ops; k++) {
                acc += step;
            }
            it.acc = (acc > 1e9 || acc < -1e9) ? 1 : acc;
        }
    }

    private rebuild (n: number, jsOps: number): void {
        this._ensureFrame();
        this._readCanvasArea();
        const target = this._clampCount(n);

        while (this._items.length < target) {
            this._items.push(this._makeItem(this._items.length));
        }
        for (let i = 0; i < this._items.length; i++) {
            const item = this._items[i];
            const on = i < target;
            if (item.node.active !== on) item.node.active = on;
            if (on && item.placedW !== this._areaW) {
                // 尺寸变过：按新区域重算固定种子落点
                this._place(item, i, false);
            }
        }
        this._active = target;
        this._jsOps = jsOps;
        console.log('[Stress2D][swarm] ' + target + ' 个 Sprite × 每帧 ' + jsOps
            + ' 次 JS 浮点 = 约 ' + (target * jsOps) + ' 次/帧（画布 ' + this._areaW + 'x' + this._areaH + '）');
    }

    private _makeItem (idx: number): SwarmItem {
        const node = new Node('SwarmSprite_' + idx);
        node.layer = Layers.Enum.UI_2D;
        node.parent = this.node;

        const t = node.addComponent(UITransform);
        t.setContentSize(this.spriteSize, this.spriteSize);
        t.setAnchorPoint(0.5, 0.5);

        const sprite = node.addComponent(Sprite);
        sprite.type = Sprite.Type.SIMPLE;
        sprite.sizeMode = Sprite.SizeMode.CUSTOM;
        sprite.spriteFrame = this._frame;
        sprite.color = new Color(
            120 + Math.floor(this._rand(idx, 9) * 135),
            140 + Math.floor(this._rand(idx, 10) * 115),
            160 + Math.floor(this._rand(idx, 11) * 95),
            255,
        );

        const item: SwarmItem = {
            node,
            baseX: 0,
            baseY: 0,
            radius: 10,
            speed: 0.5,
            phase: this._rand(idx, 5) * Math.PI * 2,
            angle0: this._rand(idx, 6) * 360,
            acc: 1 + this._rand(idx, 7),
            placedW: 0,
        };
        this._place(item, idx, true);
        return item;
    }

    /** 固定种子落点：同一个 idx 在任何机器/任何一次重进都落在同一处 */
    private _place (item: SwarmItem, idx: number, resetAngle: boolean): void {
        const margin = this.spriteSize;
        const spanX = Math.max(1, this._areaW - margin * 2);
        const spanY = Math.max(1, this._areaH - margin * 2);
        item.baseX = (this._rand(idx, 1) - 0.5) * spanX;
        item.baseY = (this._rand(idx, 2) - 0.5) * spanY;
        item.radius = 8 + this._rand(idx, 3) * Math.min(160, this._areaH * 0.2);
        item.speed = 0.4 + this._rand(idx, 4) * 1.2;
        item.node.setPosition(item.baseX, item.baseY, 0);
        if (resetAngle) item.node.angle = item.angle0;
        item.placedW = this._areaW;
    }

    private _readCanvasArea (): void {
        let t: UITransform | null = null;
        const canvas = this.node.parent;
        if (canvas) t = canvas.getComponent(UITransform);
        if (!t) t = this.node.getComponent(UITransform);
        if (t && t.contentSize.width > 0 && t.contentSize.height > 0) {
            this._areaW = Math.max(1, Math.floor(t.contentSize.width));
            this._areaH = Math.max(1, Math.floor(t.contentSize.height));
        }
    }

    private _clampCount (m: number): number {
        const v = Math.floor(Number(m));
        if (!isFinite(v)) return 0;
        return Math.max(0, Math.min(3000, v));
    }

    private _clampOps (k: number): number {
        const v = Math.floor(Number(k));
        if (!isFinite(v)) return 4000;
        return Math.max(0, Math.min(20000, v));
    }

    /** 确定性 [0,1) 伪随机：sin 哈希，不依赖 Math.random，跨机器布局一致 */
    private _rand (i: number, k: number): number {
        const x = Math.sin((i + 1) * 12.9898 + k * 78.233) * 43758.5453;
        return x - Math.floor(x);
    }

    /** 运行时生成 32x32 圆形贴图：比 1x1 白块更像"真实 2D 精灵"，仍是一张图、可合批 */
    private _ensureFrame (): void {
        if (this._frame) return;
        const S = 32;
        const tex = new Texture2D();
        tex.reset({
            width: S,
            height: S,
            format: Texture2D.PixelFormat.RGBA8888,
            mipmapLevel: 1,
        });
        const data = new Uint8Array(S * S * 4);
        const r = S / 2 - 1;
        for (let y = 0; y < S; y++) {
            for (let x = 0; x < S; x++) {
                const dx = x + 0.5 - S / 2;
                const dy = y + 0.5 - S / 2;
                const d = Math.sqrt(dx * dx + dy * dy);
                const a = d <= r ? 255 : (d <= r + 1 ? Math.round((r + 1 - d) * 255) : 0);
                const o = (y * S + x) * 4;
                data[o] = 255;
                data[o + 1] = 255;
                data[o + 2] = 255;
                data[o + 3] = a;
            }
        }
        tex.uploadData(data);
        const sf = new SpriteFrame();
        sf.texture = tex;
        // 同 overdraw-wall：运行时自建 frame 必须显式给 rect/originalSize
        sf.rect = new Rect(0, 0, S, S);
        sf.originalSize = new Size(S, S);
        sf.packable = false;
        this._frame = sf;
    }
}
