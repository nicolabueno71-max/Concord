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
print("icones gerados")
