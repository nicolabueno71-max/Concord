"""Gera os ícones do Klap (K branco em caixa roxa). Rodar na raiz do projeto: python tools/make_icons.py"""
import os
from PIL import Image, ImageDraw

PURPLE = (103, 87, 240, 255)
WHITE = (255, 255, 255, 255)
K = [(13.25, 12), (18.75, 12), (18.75, 22.2), (27.45, 12), (34.25, 12), (23.45, 24),
     (34.75, 36), (27.85, 36), (18.75, 26), (18.75, 36), (13.25, 36)]

def render(size, mode, kfrac):
    S = size * 4
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    if mode == "square":
        d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 14 / 48), fill=PURPLE)
    elif mode == "round":
        d.ellipse([0, 0, S - 1, S - 1], fill=PURPLE)
    sc = kfrac * S / 24.0
    d.polygon([(S / 2 + (x - 24) * sc, S / 2 + (y - 24) * sc) for x, y in K], fill=WHITE)
    return img.resize((size, size), Image.LANCZOS)

# Windows
os.makedirs("app/build", exist_ok=True)
render(512, "square", 0.52).save("app/build/icon.png")
render(256, "square", 0.52).save("app/build/icon.ico",
    sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

# Android
for d, (leg, fg) in {"mdpi": (48, 108), "hdpi": (72, 162), "xhdpi": (96, 216),
                     "xxhdpi": (144, 324), "xxxhdpi": (192, 432)}.items():
    p = "mobile/icons/" + d
    os.makedirs(p, exist_ok=True)
    render(leg, "square", 0.52).save(p + "/ic_launcher.png")
    render(leg, "round", 0.44).save(p + "/ic_launcher_round.png")
    render(fg, "fg", 0.38).save(p + "/ic_launcher_foreground.png")

# ---- imagens do instalador (Windows) ----
from PIL import ImageFont
def font(sz):
    try: return ImageFont.load_default(size=sz)
    except Exception: return ImageFont.load_default()
def logo_inv(size):
    S = size * 4
    img = Image.new("RGBA", (S, S), (0, 0, 0, 0)); d = ImageDraw.Draw(img)
    d.rounded_rectangle([0, 0, S - 1, S - 1], radius=int(S * 14 / 48), fill=WHITE)
    sc = 0.52 * S / 24.0
    d.polygon([(S / 2 + (x - 24) * sc, S / 2 + (y - 24) * sc) for x, y in K], fill=PURPLE)
    return img.resize((size, size), Image.LANCZOS)
def gradient(w, h):
    img = Image.new("RGB", (w, h)); d = ImageDraw.Draw(img)
    for y in range(h):
        t = y / (h - 1)
        d.line([(0, y), (w, y)], fill=(int(103 * (1 - t) + 52 * t), int(87 * (1 - t) + 40 * t), int(240 * (1 - t) + 160 * t)))
    return img
def sidebar():
    w, h = 164, 314
    img = gradient(w, h); d = ImageDraw.Draw(img)
    lg = logo_inv(84); img.paste(lg, ((w - 84) // 2, 56), lg)
    f = font(34); tw = d.textlength("Klap", font=f); d.text(((w - tw) / 2, 160), "Klap", font=f, fill=(255, 255, 255))
    f2 = font(12)
    for i, line in enumerate(["Conversa, voz e", "tela com seus amigos"]):
        tw = d.textlength(line, font=f2); d.text(((w - tw) / 2, 212 + i * 18), line, font=f2, fill=(226, 222, 255))
    return img
def header():
    w, h = 150, 57
    img = Image.new("RGB", (w, h), (103, 87, 240)); d = ImageDraw.Draw(img)
    lg = logo_inv(36); img.paste(lg, (14, 10), lg)
    d.text((60, 14), "Klap", font=font(26), fill=(255, 255, 255))
    return img
os.makedirs("app/build", exist_ok=True)
sidebar().save("app/build/installerSidebar.bmp"); sidebar().save("app/build/uninstallerSidebar.bmp"); header().save("app/build/installerHeader.bmp")
print("icones gerados")
