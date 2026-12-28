"""Render assets/icon.png and assets/icon.ico from assets/logo.svg.

Needs: pip install cairosvg pillow
"""
import io
from pathlib import Path

import cairosvg
from PIL import Image

ASSETS = Path(__file__).resolve().parent.parent / "assets"
SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]


def render(size):
    png = cairosvg.svg2png(url=str(ASSETS / "logo.svg"), output_width=size, output_height=size)
    return Image.open(io.BytesIO(png)).convert("RGBA")


images = [render(s) for s in SIZES]
render(256).save(ASSETS / "icon.png")
images[-1].save(ASSETS / "icon.ico", sizes=[(s, s) for s in SIZES], append_images=images[:-1])
print("Wrote icon.png and icon.ico")
