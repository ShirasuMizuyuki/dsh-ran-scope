# -*- coding: utf-8 -*-
"""蓝镜 Ran Scope 0.2.0 / v2.3 GitHub 宣传图（纯代码绘制，无外部素材）。"""
from PIL import Image, ImageDraw, ImageFont, ImageFilter, ImageOps
import os, random, math

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "docs", "assets")
os.makedirs(OUT, exist_ok=True)

FONT = "/system/fonts/HarmonyOS_Sans_SC.ttf"
ICON = os.path.join(ROOT, "icon.png")

C_BG1 = (8, 13, 40)
C_BG2 = (20, 32, 82)
C_TEXT = (240, 245, 255)
C_SUB = (166, 185, 224)
C_ACC = (127, 214, 255)
C_ACC2 = (126, 167, 255)
C_GREEN = (120, 220, 160)
C_CARD = (30, 42, 86)
C_LINE = (74, 98, 160)
C_DIM = (128, 150, 198)

_fonts = {}
def F(size):
    if size not in _fonts:
        _fonts[size] = ImageFont.truetype(FONT, size)
    return _fonts[size]


def bg(w, h, seed=7):
    g = ImageOps.colorize(Image.linear_gradient("L").resize((w, h)), black=C_BG1, white=C_BG2).convert("RGBA")
    for (fx, fy, r, color) in [(0.86, 0.06, int(w * 0.55), (60, 110, 255, 90)),
                               (0.06, 0.96, int(w * 0.5), (95, 60, 205, 70))]:
        layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        cx, cy = int(w * fx), int(h * fy)
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=color)
        layer = layer.filter(ImageFilter.GaussianBlur(int(r * 0.6)))
        g.alpha_composite(layer)
    random.seed(seed)
    ds = ImageDraw.Draw(g)
    for _ in range(int(w * h / 12000)):
        x, y = random.randint(0, w - 1), random.randint(0, h - 1)
        s = random.choice([1, 1, 2])
        ds.ellipse([x, y, x + s, y + s], fill=(255, 255, 255, random.randint(20, 80)))
    # faint grid
    grid = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    for x in range(0, w, 80):
        gd.line([(x, 0), (x, h)], fill=(120, 160, 255, 10), width=1)
    for y in range(0, h, 80):
        gd.line([(0, y), (w, y)], fill=(120, 160, 255, 10), width=1)
    g.alpha_composite(grid)
    return g


def round_rect(d, box, r, fill=None, outline=None, width=2):
    d.rounded_rectangle(box, radius=r, fill=fill, outline=outline, width=width)


def chip(d, x, y, text, size=30, fill=(44, 58, 104), outline=(92, 126, 190), color=C_TEXT, padx=24, pady=12):
    f = F(size)
    w = int(d.textlength(text, font=f)) + padx * 2
    h = size + pady * 2 + 2
    round_rect(d, [x, y, x + w, y + h], h // 2, fill=fill, outline=outline, width=2)
    d.text((x + padx, y + pady - 2), text, font=f, fill=color)
    return w, h


def icon_plate(canvas, x, y, size):
    ic = Image.open(ICON).convert("RGBA").resize((size, size), Image.LANCZOS)
    r = int(size * 0.16)
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, size, size], radius=r, fill=255)
    glow = Image.new("RGBA", (int(size * 1.8), int(size * 1.8)), (0, 0, 0, 0))
    ImageDraw.Draw(glow).rounded_rectangle(
        [(glow.width - size) // 2, (glow.height - size) // 2, (glow.width + size) // 2, (glow.height + size) // 2],
        radius=r, fill=(90, 150, 255, 110))
    glow = glow.filter(ImageFilter.GaussianBlur(int(size * 0.22)))
    canvas.alpha_composite(glow, (x - (glow.width - size) // 2, y - (glow.height - size) // 2))
    canvas.paste(ic, (x, y), mask)
    ImageDraw.Draw(canvas).rounded_rectangle([x, y, x + size, y + size], radius=r, outline=(120, 160, 240), width=3)


def _tokens(text):
    out, buf = [], ""
    for ch in text:
        if ch == "\n":
            if buf: out.append(buf); buf = ""
            out.append("\n"); continue
        if ch.isascii() and not ch.isspace():
            buf += ch
        else:
            if buf: out.append(buf); buf = ""
            out.append(ch)
    if buf: out.append(buf)
    return out


def wrap(d, text, f, max_w):
    lines, cur = [], ""
    for tok in _tokens(text):
        if tok == "\n":
            lines.append(cur); cur = ""; continue
        if d.textlength(cur + tok, font=f) <= max_w:
            cur += tok
        else:
            if cur.strip(): lines.append(cur.rstrip())
            cur = tok if not tok.isspace() else ""
    if cur.strip():
        lines.append(cur.rstrip())
    return lines


def para(d, text, x, y, f, fill, max_w, line_h=None, center=None):
    lines = wrap(d, text, f, max_w)
    line_h = line_h or int(f.size * 1.5)
    for i, ln in enumerate(lines):
        if center is not None:
            d.text((center - d.textlength(ln, font=f) / 2, y + i * line_h), ln, font=f, fill=fill)
        else:
            d.text((x, y + i * line_h), ln, font=f, fill=fill)
    return y + len(lines) * line_h


def card(d, x, y, w, h, fill=C_CARD, outline=C_LINE, r=24):
    round_rect(d, [x, y, x + w, y + h], r, fill=fill, outline=outline, width=2)


# ───────────────── banner ─────────────────
def banner():
    W, H = 1600, 800
    img = bg(W, H, seed=11)
    d = ImageDraw.Draw(img)

    # 顶部小标签
    chip(d, 72, 56, "DSH / DSH Go 插件", 26, fill=(34, 54, 112), outline=(92, 126, 190), color=C_ACC)
    vw, _ = chip(d, W - 72 - int(d.textlength("v0.2.0 · v2.3", font=F(26))) - 48, 56, "v0.2.0 · v2.3", 26,
                 fill=(34, 54, 112), outline=(92, 126, 190), color=C_ACC)

    icon_plate(img, 78, 132, 232)

    d.text((348, 118), "蓝镜", font=F(132), fill=C_TEXT, stroke_width=2, stroke_fill=C_TEXT)
    d.text((354, 270), "Ran Scope", font=F(44), fill=C_ACC)
    para(d, "给 AI 对话装一面镜子：\n看得见上下文，压得准，找得回。", 354, 338, F(36), C_SUB, 600, line_h=52)

    x = 78
    for t in ["上下文透视", "三档压缩", "可逆恢复", "用量账本", "统一设置"]:
        cw, _ = chip(d, x, 470, t, 25, padx=17, pady=10)
        x += cw + 10

    d.text((78, 558), "写作 · 编辑 · 编程", font=F(30), fill=C_ACC2)
    para(d, "写作档看人物、伏笔与设定；编辑档追问题清单与禁改项；编程档记文件、命令与报错。", 78, 608, F(25), C_DIM, 700, line_h=40)

    d.text((78, 724), "github.com/ShirasuMizuyuki/dsh-ran-scope   ·   npm  dsh-ran-scope   ·   MIT", font=F(23), fill=C_DIM)

    # 右侧仪表盘插画
    px, py, pw, ph = 900, 130, 620, 590
    card(d, px, py, pw, ph, fill=(18, 28, 64), outline=(74, 108, 190), r=30)
    d.text((px + 32, py + 26), "当前上下文", font=F(28), fill=C_SUB)
    d.text((px + 32, py + 66), "47.5%", font=F(76), fill=C_TEXT, stroke_width=1, stroke_fill=C_TEXT)
    d.text((px + 270, py + 100), "498.0K / 1.0M", font=F(24), fill=C_DIM)
    # progress bar
    bx, by, bw, bh = px + 32, py + 168, pw - 64, 16
    round_rect(d, [bx, by, bx + bw, by + bh], 8, fill=(28, 40, 82))
    round_rect(d, [bx, by, bx + int(bw * 0.475), by + bh], 8, fill=C_ACC)

    # four stat mini cards
    stats = [("缓存命中率", "97.8%", C_GREEN), ("本轮缓存", "命中 96% · 未命中 4%", C_ACC), ("隔间", "3 个 · 已压缩 12.4K", C_ACC2), ("估算费用", "¥0.046 · 以账单为准", C_SUB)]
    for i, (k, v, col) in enumerate(stats):
        cw2 = (pw - 64 - 16) // 2
        cx = px + 32 + (i % 2) * (cw2 + 16)
        cy = py + 220 + (i // 2) * 92
        card(d, cx, cy, cw2, 78, fill=(26, 38, 80), outline=(60, 88, 150), r=16)
        d.text((cx + 16, cy + 10), k, font=F(20), fill=C_DIM)
        d.text((cx + 16, cy + 38), v, font=F(24), fill=col)

    # settings summary
    d.text((px + 32, py + 432), "统一设置中心", font=F(26), fill=C_TEXT)
    for i, t in enumerate(["压缩设置（三档 · 阈值 · 保护窗口）", "记忆设置（自动提升 · 检索条数）", "向量检索（Provider · TopK · 阈值）", "命令、界面与维护"]):
        yy = py + 472 + i * 28
        d.ellipse([px + 32, yy + 8, px + 40, yy + 16], fill=C_ACC)
        d.text((px + 52, yy), t, font=F(20), fill=C_SUB)

    img.convert("RGB").save(os.path.join(OUT, "banner.png"), optimize=True)


# ───────────────── features ─────────────────
def features():
    W, H = 1600, 900
    img = bg(W, H, seed=23)
    d = ImageDraw.Draw(img)
    d.text((80, 58), "一眼看清，压得准，找得回", font=F(64), fill=C_TEXT, stroke_width=1, stroke_fill=C_TEXT)
    d.text((82, 142), "蓝镜 Ran Scope · DSH / DSH Go 上下文与用量看板", font=F(30), fill=C_SUB)

    cards = [
        ("上下文透视", "压力、构成、缓存命中、每轮 Token 与费用，状态条与回合尾注随时可见", C_ACC),
        ("三档压缩", "写作 / 编辑 / 编程各自的摘要台账与保护窗口；旧对话变成可读摘要，关键事实保留。", C_ACC2),
        ("可逆回收", "ctx_reduce 回收大工具结果，ctx_expand 按隔间找回原文，不重写主线。", C_GREEN),
        ("记忆与检索", "项目/会话记忆自动沉淀并可检索；向量检索走 Provider 接口，默认关闭", C_ACC),
        ("统一设置中心", "一个设置按钮：压缩、记忆、向量、命令、界面与维护全部集中，双端同源。", C_ACC2),
        ("双端同屏", "DSH Go 原生面板 + DSH 网页看板共用同一份数据模型；4 面板、状态条、尾注。", C_GREEN),
    ]
    # 3 columns x 2 rows
    x0, y0 = 70, 210
    cw, ch, gapx, gapy = 460, 285, 40, 34
    for i, (title, desc, col) in enumerate(cards):
        cx = x0 + (i % 3) * (cw + gapx)
        cy = y0 + (i // 3) * (ch + gapy)
        card(d, cx, cy, cw, ch, fill=(28, 40, 84), outline=(74, 98, 160), r=24)
        d.rectangle([cx + 26, cy + 30, cx + 32, cy + 80], fill=col)
        d.text((cx + 50, cy + 30), title, font=F(34), fill=C_TEXT)
        para(d, desc, cx + 30, cy + 104, F(24), C_SUB, cw - 60, line_h=38)

    d.text((70, 842), "状态条 TH-strip  ·  回合尾注 TH-turn  ·  面板 TH-main / TH-usage / TH-context / TH-settings  ·  用量 PNG 导出",
           font=F(22), fill=C_DIM)
    img.convert("RGB").save(os.path.join(OUT, "features.png"), optimize=True)


# ───────────────── settings ─────────────────
def settings():
    W, H = 1600, 900
    img = bg(W, H, seed=37)
    d = ImageDraw.Draw(img)
    d.text((80, 54), "一个设置中心，管理全部", font=F(60), fill=C_TEXT, stroke_width=1, stroke_fill=C_TEXT)
    d.text((82, 132), "点一次「设置」即可调整蓝镜；DSH Go 与 DSH 网页共用同一份设置模型。", font=F(28), fill=C_SUB)

    # left nav
    nav = [("压缩设置", True), ("记忆设置", False), ("向量检索", False), ("命令与界面", False), ("维护", False)]
    lx, ly, lw, lh = 80, 210, 290, 560
    card(d, lx, ly, lw, lh, fill=(20, 30, 66), outline=(70, 94, 156), r=24)
    d.text((lx + 26, ly + 24), "总体设置", font=F(30), fill=C_TEXT)
    for i, (name, active) in enumerate(nav):
        yy = ly + 88 + i * 78
        if active:
            round_rect(d, [lx + 16, yy, lx + lw - 16, yy + 56], 14, fill=(48, 76, 150))
        d.ellipse([lx + 36, yy + 22, lx + 48, yy + 34], fill=C_ACC if active else C_DIM)
        d.text((lx + 62, yy + 12), name, font=F(26), fill=C_TEXT if active else C_SUB)
    d.text((lx + 26, ly + lh - 96), "恢复默认需确认", font=F(20), fill=C_DIM)
    d.text((lx + 26, ly + lh - 66), "修改后立即生效", font=F(20), fill=C_DIM)

    # right: compression form
    rx, ry, rw, rh = 400, 210, 580, 560
    card(d, rx, ry, rw, rh, fill=(26, 38, 82), outline=(74, 98, 160), r=24)
    d.text((rx + 28, ry + 22), "压缩设置", font=F(32), fill=C_TEXT)
    rows = [("压缩模式", "开启（自动压缩并写会话）"), ("档位", "自动（auto）"), ("自动 / 强制阈值", "65% / 85%"), ("冷却", "180 秒"),
            ("保护尾部", "写作 16 · 编辑 12 · 编程 8"), ("输入 / 输出上限", "24000 / 1024 tokens"), ("超时", "15000 ms"),
            ("摘要预算", "p1 500 · p2 200 · p3 80 · p4 30")]
    for i, (k, v) in enumerate(rows):
        yy = ry + 82 + i * 54
        d.text((rx + 28, yy), k, font=F(21), fill=C_DIM)
        d.text((rx + 208, yy), v, font=F(20), fill=C_TEXT)
        if i < len(rows) - 1:
            d.line([(rx + 28, yy + 42), (rx + rw - 28, yy + 42)], fill=(50, 72, 126), width=1)

    # right: vector card
    vx, vy, vw, vh = 1000, 210, 520, 560
    card(d, vx, vy, vw, vh, fill=(26, 38, 82), outline=(74, 98, 160), r=24)
    d.text((vx + 28, vy + 22), "向量检索", font=F(32), fill=C_TEXT)
    d.text((vx + 28, vy + 74), "可选 Provider 接口 · 默认关闭", font=F(21), fill=C_DIM)
    vrows = [("状态", "关闭 / 自动"), ("Provider", "选择已注册的 Provider"), ("模型 / 维度", "model / dimensions"),
             ("TopK / 阈值", "5 / 0.2"), ("批大小", "16"), ("密钥引用", "仅填环境变量名")]
    for i, (k, v) in enumerate(vrows):
        yy = vy + 126 + i * 58
        d.text((vx + 28, yy), k, font=F(22), fill=C_DIM)
        d.text((vx + 176, yy), v, font=F(22), fill=C_TEXT)
        if i < len(vrows) - 1:
            d.line([(vx + 28, yy + 44), (vx + vw - 28, yy + 44)], fill=(50, 72, 126), width=1)
    round_rect(d, [vx + 28, vy + 484, vx + 168, vy + 528], 12, fill=(30, 50, 100), outline=(92, 126, 190), width=2)
    d.text((vx + 44, vy + 492), "保存设置", font=F(22), fill=C_ACC)
    d.text((vx + 28, vy + 536), "无 Provider 时按钮给出可读提示，不假装可用", font=F(18), fill=C_DIM)

    img.convert("RGB").save(os.path.join(OUT, "settings.png"), optimize=True)


if __name__ == "__main__":
    banner()
    features()
    settings()
    for f in ["banner.png", "features.png", "settings.png"]:
        p = os.path.join(OUT, f)
        im = Image.open(p)
        print(f, im.size, os.path.getsize(p))
