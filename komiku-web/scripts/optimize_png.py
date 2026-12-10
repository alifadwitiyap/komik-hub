#!/usr/bin/env python3
"""Lossy palette optimization for the static PNGs in public/.

Uses Pillow (already present in the build environment, zero new npm deps).
Preserves pixel dimensions and the RGB/RGBA channel layout required by the
PWA icon tests (apple-touch-icon must stay RGB; favicon keeps alpha).
The source SVGs remain the crisp vector source of truth for the icons.
"""

from io import BytesIO
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parent.parent / "public"

# (colors, dither) tuned per image: flat logos survive with 16-24 colors,
# the rasterized gradient icons need 64-96 to stay visually clean at 2x/3x.
CONFIG = {
    "favicon.png": (64, Image.Dither.NONE),
    "icons/icon-512.png": (64, Image.Dither.NONE),
    "icons/icon-maskable-512.png": (96, Image.Dither.NONE),
    "icons/icon-192.png": (64, Image.Dither.NONE),
    "icons/apple-touch-icon.png": (64, Image.Dither.NONE),
    # Retina logos: binary-alpha palette keeps the antialiased wordmark crisp
    # at 375x69 (rendered 113x23 → 3.3x headroom) while removing 70%+ weight.
    "logo-komik-hub.png": (16, Image.Dither.NONE, 128),
    "logo-komik-hub-light.png": (24, Image.Dither.NONE, 200),
}


def optimize(path: Path, config: tuple) -> tuple[int, int]:
    original = path.stat().st_size
    image = Image.open(path)
    mode = image.mode
    rgba = image.convert("RGBA")

    if len(config) == 3:
        threshold = config[2]
        alpha = rgba.getchannel("A").point(lambda v: 0 if v < threshold else 255)
        rgba.putalpha(alpha)

    colors, dither = config[:2]
    quantized = rgba.quantize(colors=colors, method=Image.Quantize.FASTOCTREE, dither=dither)

    # Keep the original color type: RGB icons must not gain an alpha channel.
    if mode == "RGB":
        quantized = quantized.convert("RGB")

    buffer = BytesIO()
    quantized.save(buffer, format="PNG", optimize=True, compress_level=9)
    data = buffer.getvalue()
    if len(data) < original:
        path.write_bytes(data)
    return original, path.stat().st_size


if __name__ == "__main__":
    for name, config in CONFIG.items():
        before, after = optimize(ROOT / name, config)
        print(f"{name}: {before} -> {after} bytes ({100 * (1 - after / before):.1f}% smaller)")
