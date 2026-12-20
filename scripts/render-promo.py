# -*- coding: utf-8 -*-
"""蓝镜 Ran Scope 0.2.2 / v2.4.1 宣传图（纯代码绘制，无外部素材）。"""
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
C_AMBER = (240, 184, 96)
C_VIOLET = (168, 136, 255)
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
    closing = set("，。、；：！？）」』】》〉…,.!?;:)]}")
    for tok in _tokens(text):
        if tok == "\n":
            lines.append(cur); cur = ""; continue
        if tok in closing and cur:
            cur += tok
            continue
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


def donut(d, cx, cy, r_out, r_in, segments, hole=(18, 28, 64), gap=4):
    total = sum(v for v, _ in segments) or 1
    start = -90.0
    for v, color in segments:
        end = start + 360.0 * v / total
        if end - start > 0.01:
            d.pieslice([cx - r_out, cy - r_out, cx + r_out, cy + r_out], start, end, fill=color)
            if gap > 0 and v > 0:
                rad = math.radians(start)
                d.line([(cx + r_in * math.cos(rad), cy + r_in * math.sin(rad)),
                        (cx + r_out * math.cos(rad), cy + r_out * math.sin(rad))], fill=hole, width=gap)
        start = end
    d.ellipse([cx - r_in, cy - r_in, cx + r_in, cy + r_in], fill=hole)


BREAKDOWN = [
    ("系统", 14, (127, 214, 255)),
    ("工具", 24, (126, 167, 255)),
    ("对话", 36, (168, 136, 255)),
    ("摘要", 18, (120, 220, 160)),
    ("记忆", 8, (240, 184, 96)),
]


# ───────────────── banner ─────────────────
def banner():
    W, H = 1600, 800
    img = bg(W, H, seed=11)
    d = ImageDraw.Draw(img)

    chip(d, 72, 56, "DSH / DSH Go 插件", 26, fill=(34, 54, 112), outline=(92, 126, 190), color=C_ACC)
    ver = "v0.2.2 · v2.4.1"
    vw = int(d.textlength(ver, font=F(26))) + 48
    chip(d, W - 72 - vw, 56, ver, 26, fill=(34, 54, 112), outline=(92, 126, 190), color=C_ACC)

    icon_plate(img, 78, 132, 232)

    d.text((348, 118), "蓝镜", font=F(132), fill=C_TEXT, stroke_width=2, stroke_fill=C_TEXT)
    d.text((354, 270), "Ran Scope", font=F(44), fill=C_ACC)
    para(d, "给 AI 对话装一面镜子：\n看得见上下文，压得准，找得回。", 354, 338, F(36), C_SUB, 560, line_h=52)

    for row, items in enumerate([["上下文透视", "三档压缩", "可逆恢复"], ["用量余额", "会话管理", "统一设置"]]):
        x = 78
        for t in items:
            cw, _ = chip(d, x, 468 + row * 62, t, 24, padx=16, pady=10)
            x += cw + 10

    d.text((78, 600), "写作 · 编辑 · 编程", font=F(28), fill=C_ACC2)
    para(d, "写作档看人物、伏笔与设定；编辑档追问题清单与禁改项；编程档记文件、命令与报错。", 78, 644, F(22), C_DIM, 720, line_h=34)

    d.text((78, 748), "github.com/ShirasuMizuyuki/dsh-ran-scope   ·   npm  dsh-ran-scope   ·   MIT", font=F(21), fill=C_DIM)

    # 右侧仪表盘插画
    px, py, pw, ph = 900, 130, 620, 590
    card(d, px, py, pw, ph, fill=(18, 28, 64), outline=(74, 108, 190), r=30)
    d.text((px + 32, py + 24), "当前上下文", font=F(26), fill=C_SUB)
    d.text((px + 32, py + 56), "47.5%", font=F(72), fill=C_TEXT, stroke_width=1, stroke_fill=C_TEXT)
    d.text((px + 300, py + 94), "498.0K / 1.0M", font=F(22), fill=C_DIM)
    bx, by, bw, bh = px + 32, py + 156, pw - 64, 14
    round_rect(d, [bx, by, bx + bw, by + bh], 7, fill=(28, 40, 82))
    round_rect(d, [bx, by, bx + int(bw * 0.475), by + bh], 7, fill=C_ACC)

    # donut 饼图
    cx, cy = px + 150, py + 292
    donut(d, cx, cy, 94, 56, [(v, c) for _, v, c in BREAKDOWN], hole=(18, 28, 64))
    d.text((cx - d.textlength("8.3K", font=F(28)) / 2, cy - 30), "8.3K", font=F(28), fill=C_TEXT)
    d.text((cx - d.textlength("tokens", font=F(16)) / 2, cy + 6), "tokens", font=F(16), fill=C_DIM)

    # 图例
    lx, ly = px + 282, py + 214
    for i, (name, pct, col) in enumerate(BREAKDOWN):
        yy = ly + i * 31
        round_rect(d, [lx, yy + 4, lx + 14, yy + 18], 4, fill=col)
        d.text((lx + 24, yy), name, font=F(21), fill=C_SUB)
        d.text((lx + 96, yy), f"{pct}%", font=F(21), fill=C_TEXT)
    d.text((lx, ly + 5 * 31 + 4), "合计 100% · 最大余数法", font=F(17), fill=C_DIM)

    # 四格指标
    stats = [("缓存命中率", "97.8%", C_GREEN), ("本轮缓存", "命中 96% · 未命中 4%", C_ACC),
             ("余额", "¥128.40 · 官方账号", C_AMBER), ("会话", "已删除 3 · 残留 2 项", C_ACC2)]
    cw2 = (pw - 64 - 16) // 2
    for i, (k, v, col) in enumerate(stats):
        qx = px + 32 + (i % 2) * (cw2 + 16)
        qy = py + 408 + (i // 2) * 74
        card(d, qx, qy, cw2, 64, fill=(26, 38, 80), outline=(60, 88, 150), r=14)
        d.text((qx + 14, qy + 8), k, font=F(18), fill=C_DIM)
        d.text((qx + 14, qy + 31), v, font=F(21), fill=col)

    d.text((px + 32, py + 556), "v0.2.2 · engine 2.4.1 · 修复延后动作 refresh 违规", font=F(18), fill=C_DIM)

    img.convert("RGB").save(os.path.join(OUT, "banner.png"), optimize=True)


# ───────────────── features ─────────────────
def features():
    W, H = 1600, 900
    img = bg(W, H, seed=23)
    d = ImageDraw.Draw(img)
    d.text((80, 52), "一眼看清，压得准，找得回", font=F(60), fill=C_TEXT, stroke_width=1, stroke_fill=C_TEXT)
    d.text((82, 130), "蓝镜 Ran Scope · DSH / DSH Go 上下文与用量看板 · v0.2.2", font=F(28), fill=C_SUB)

    cards = [
        ("上下文透视", "压力、五项构成百分比（合计恒为 100）、缓存命中、每轮 Token 与费用；状态条与回合尾注随时可见", C_ACC),
        ("构成饼图 donut", "Go 原生 chart 与网页 SVG（TH-web-donut）共用同一份模型数据；空数据不乱画，不出现 NaN", C_VIOLET),
        ("三档压缩", "写作 / 编辑 / 编程各自的摘要台账与保护窗口；手动压缩与重算摘要同处一个功能区", C_ACC2),
        ("可逆回收与记忆", "ctx_reduce 回收大工具结果，ctx_expand 按隔间找回原文，ctx_memory 检索与写入记忆", C_GREEN),
        ("用量余额", "DeepSeek 官方余额查询；来源中文显示；密钥存 secrets.json（0600）只写不回显", C_AMBER),
        ("会话管理", "活会话删除只走宿主安全接缝；残留默认 dry-run，分级清理、写前备份、清单日志", C_ACC),
    ]
    x0, y0 = 70, 196
    cw, ch, gapx, gapy = 460, 280, 40, 30
    for i, (title, desc, col) in enumerate(cards):
        cx = x0 + (i % 3) * (cw + gapx)
        cy = y0 + (i // 3) * (ch + gapy)
        card(d, cx, cy, cw, ch, fill=(28, 40, 84), outline=(74, 98, 160), r=24)
        d.rectangle([cx + 26, cy + 28, cx + 32, cy + 76], fill=col)
        d.text((cx + 50, cy + 28), title, font=F(32), fill=C_TEXT)
        para(d, desc, cx + 28, cy + 98, F(23), C_SUB, cw - 56, line_h=36)

    d.text((70, 838), "TH-main 重排：压力 → 档位 → 状态 → 压缩功能区 → 构成/隔间/记忆 → 底部设置",
           font=F(22), fill=C_DIM)
    img.convert("RGB").save(os.path.join(OUT, "features.png"), optimize=True)


# ───────────────── settings ─────────────────
def settings():
    W, H = 1600, 900
    img = bg(W, H, seed=37)
    d = ImageDraw.Draw(img)
    d.text((80, 52), "一个设置中心，管理全部", font=F(58), fill=C_TEXT, stroke_width=1, stroke_fill=C_TEXT)
    d.text((82, 128), "v0.2.2 修复延后动作 refresh 违规 ·「用量与余额」「会话管理」设置同源", font=F(26), fill=C_SUB)

    nav = ["压缩设置", "记忆设置", "向量检索", "命令与界面", "用量与余额", "会话管理", "维护"]
    lx, ly, lw, lh = 80, 196, 270, 580
    card(d, lx, ly, lw, lh, fill=(20, 30, 66), outline=(70, 94, 156), r=24)
    d.text((lx + 24, ly + 20), "总体设置", font=F(28), fill=C_TEXT)
    for i, name in enumerate(nav):
        yy = ly + 76 + i * 64
        active = name in ("用量与余额", "会话管理")
        if active:
            round_rect(d, [lx + 14, yy, lx + lw - 14, yy + 50], 12, fill=(48, 76, 150))
        d.ellipse([lx + 34, yy + 19, lx + 46, yy + 31], fill=C_ACC if active else C_DIM)
        d.text((lx + 58, yy + 9), name, font=F(24), fill=C_TEXT if active else C_SUB)
    d.text((lx + 24, ly + lh - 44), "恢复默认需确认并先备份", font=F(18), fill=C_DIM)

    # 用量与余额
    rx, ry, rw, rh = 380, 196, 560, 580
    card(d, rx, ry, rw, rh, fill=(26, 38, 82), outline=(74, 98, 160), r=24)
    d.text((rx + 26, ry + 20), "用量与余额", font=F(30), fill=C_TEXT)
    rows = [("余额查询", "开启"), ("密钥来源", "auto · 宿主凭据"), ("刷新间隔", "300 秒"),
            ("手动 API Key", "sk-…abcd（只写不回显）"), ("来源显示", "官方账号 / 中转账号"),
            ("当前余额", "¥128.40 · 官方账号"), ("操作", "刷新余额")]
    for i, (k, v) in enumerate(rows):
        yy = ry + 76 + i * 60
        d.text((rx + 26, yy), k, font=F(20), fill=C_DIM)
        d.text((rx + 186, yy), v, font=F(20), fill=C_TEXT)
        if i < len(rows) - 1:
            d.line([(rx + 26, yy + 46), (rx + rw - 26, yy + 46)], fill=(50, 72, 126), width=1)

    # 会话管理
    vx, vy, vw, vh = 970, 196, 550, 580
    card(d, vx, vy, vw, vh, fill=(26, 38, 82), outline=(74, 98, 160), r=24)
    d.text((vx + 26, vy + 20), "会话管理", font=F(30), fill=C_TEXT)
    vrows = [("活会话删除", "只走宿主安全接缝"), ("不可用时", "显示不可用，不手删"), ("残留清理", "默认 dry-run"),
             ("L1 空残留 / 缓存", "可清理"), ("L2 墓碑槽", "需显式授权 + force"),
             ("L3 workspace", "需显式授权 + force"), ("符号链接 / 非空", "只报告不删除"),
             ("写前备份", "*.pre-cleanup + 原子写")]
    for i, (k, v) in enumerate(vrows):
        yy = vy + 70 + i * 56
        d.text((vx + 26, yy), k, font=F(20), fill=C_DIM)
        d.text((vx + 196, yy), v, font=F(19), fill=C_TEXT)
        if i < len(vrows) - 1:
            d.line([(vx + 26, yy + 43), (vx + vw - 26, yy + 43)], fill=(50, 72, 126), width=1)

    d.text((80, 838), "不新增第 5 个面板：入口在 TH-settings「会话管理」区 · 网页设置层同源",
           font=F(22), fill=C_DIM)
    img.convert("RGB").save(os.path.join(OUT, "settings.png"), optimize=True)


# ───────────────── sessions ─────────────────
def sessions():
    W, H = 1600, 900
    img = bg(W, H, seed=53)
    d = ImageDraw.Draw(img)
    d.text((80, 52), "会话与残留，安全地收拾干净", font=F(56), fill=C_TEXT, stroke_width=1, stroke_fill=C_TEXT)
    d.text((82, 128), "活会话删除只走宿主 dshGoDeletion 接缝；残留清理默认 dry-run，先体检再动手。", font=F(26), fill=C_SUB)

    cw, ch, y0 = 460, 600, 196
    xs = [70, 570, 1070]

    # A 活会话
    ax = xs[0]
    card(d, ax, y0, cw, ch, fill=(26, 38, 82), outline=(74, 98, 160), r=24)
    d.text((ax + 24, y0 + 18), "活会话", font=F(30), fill=C_TEXT)
    d.text((ax + 24, y0 + 62), "选择要删除的会话（仅经安全接缝）", font=F(18), fill=C_DIM)
    items = [("会话 A · 12.4k tokens · 今天", False), ("会话 B · 84 条消息 · 昨天", True),
             ("会话 C · 当前会话 · 不可选", False), ("会话 D · 3 天前", True)]
    for i, (text, checked) in enumerate(items):
        yy = y0 + 118 + i * 62
        card(d, ax + 22, yy, cw - 44, 48, fill=(32, 46, 94), outline=(60, 88, 150), r=12)
        round_rect(d, [ax + 38, yy + 14, ax + 58, yy + 34], 5,
                   fill=(90, 140, 230) if checked else (24, 34, 70), outline=(120, 160, 240), width=2)
        d.text((ax + 70, yy + 11), text, font=F(19), fill=C_TEXT if i != 2 else C_DIM)
    round_rect(d, [ax + 22, y0 + 392, ax + 246, y0 + 438], 12, fill=(52, 86, 170), outline=(110, 150, 235), width=2)
    d.text((ax + 44, y0 + 401), "删除选中（需确认）", font=F(20), fill=C_TEXT)
    para(d, "确认后由宿主执行；失败只记日志，不破坏会话。", ax + 24, y0 + 456, F(18), C_DIM, cw - 48, line_h=30)

    # B 残留体检
    bx = xs[1]
    card(d, bx, y0, cw, ch, fill=(26, 38, 82), outline=(74, 98, 160), r=24)
    d.text((bx + 24, y0 + 18), "残留体检（dry-run）", font=F(30), fill=C_TEXT)
    d.text((bx + 24, y0 + 62), "只删白名单内、已核对的目标", font=F(18), fill=C_DIM)
    rows = [("L1 空残留目录 ×3", "12 MB · 可清", C_GREEN), ("L1 token 缓存过期键 ×18", "", C_GREEN),
            ("L1 projcache 孤儿 ×2", "", C_GREEN), ("L2 墓碑槽 ×2", "需授权 + force", C_AMBER),
            ("L3 workspace 孤儿 ×1", "需授权 + force", C_AMBER), ("risky 链接 / 非空目录 ×1", "只报告", C_VIOLET)]
    for i, (name, note, col) in enumerate(rows):
        yy = y0 + 112 + i * 52
        card(d, bx + 22, yy, cw - 44, 46, fill=(32, 46, 94), outline=(60, 88, 150), r=12)
        d.ellipse([bx + 36, yy + 17, bx + 48, yy + 29], fill=col)
        d.text((bx + 58, yy + 10), name, font=F(19), fill=C_TEXT)
        if note:
            d.text((bx + cw - 34 - d.textlength(note, font=F(17)), yy + 13), note, font=F(17), fill=col)
    round_rect(d, [bx + 22, y0 + 440, bx + 150, y0 + 486], 12, fill=(52, 86, 170), outline=(110, 150, 235), width=2)
    d.text((bx + 44, y0 + 449), "扫描残留", font=F(20), fill=C_TEXT)
    round_rect(d, [bx + 162, y0 + 440, bx + 420, y0 + 486], 12, fill=(34, 52, 100), outline=(100, 130, 200), width=2)
    d.text((bx + 178, y0 + 449), "清理选中（需授权）", font=F(20), fill=C_SUB)
    para(d, "清理前备份 *.pre-cleanup，temp + rename 原子写，并写清单日志。", bx + 24, y0 + 506, F(18), C_DIM, cw - 48, line_h=30)

    # C 安全边界
    cx = xs[2]
    card(d, cx, y0, cw, ch, fill=(26, 38, 82), outline=(74, 98, 160), r=24)
    d.text((cx + 24, y0 + 18), "安全边界", font=F(30), fill=C_TEXT)
    d.text((cx + 24, y0 + 62), "失败不动会话，不写半截文件", font=F(18), fill=C_DIM)
    bullets = ["删除只经宿主安全接缝", "不可用时不降级为手删", "默认 dry-run，先看清单",
               "符号链接 / 非空目录只报告", "改写 JSON 前备份 *.pre-cleanup", "temp + rename 原子写",
               "每次执行写清单日志", "删除后清相关缓存键"]
    for i, text in enumerate(bullets):
        yy = y0 + 118 + i * 52
        d.ellipse([cx + 30, yy + 12, cx + 42, yy + 24], fill=C_ACC)
        d.text((cx + 56, yy + 4), text, font=F(21), fill=C_TEXT)

    d.text((70, 838), "TH-settings › 会话管理 · 网页设置层同源 · 不新增第 5 个面板", font=F(22), fill=C_DIM)
    img.convert("RGB").save(os.path.join(OUT, "sessions.png"), optimize=True)


if __name__ == "__main__":
    banner()
    features()
    settings()
    sessions()
    for f in ["banner.png", "features.png", "settings.png", "sessions.png"]:
        p = os.path.join(OUT, f)
        im = Image.open(p)
        print(f, im.size, os.path.getsize(p))
