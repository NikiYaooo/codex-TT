"""Generate the app/tray icon.

Run with the bundled Python (requires Pillow + numpy):
    python scripts/make-icon.py
"""

from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw


def main() -> None:
    size = 256
    margin = 10
    radius = 58

    yy, xx = np.mgrid[0:size, 0:size]
    progress = (xx + yy) / float(2 * (size - 1))
    c1 = np.array([139, 152, 255], dtype=np.float32)
    c2 = np.array([90, 209, 255], dtype=np.float32)
    rgb = (c1[None, None, :] * (1.0 - progress[..., None]) + c2[None, None, :] * progress[..., None])
    rgb = np.clip(rgb, 0, 255).astype(np.uint8)
    gradient = Image.fromarray(np.dstack([rgb, np.full((size, size), 255, dtype=np.uint8)]), "RGBA")

    mask = Image.new("L", (size, size), 0)
    mask_draw = ImageDraw.Draw(mask)
    mask_draw.rounded_rectangle((margin, margin, size - margin, size - margin), radius=radius, fill=255)

    image = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    image.paste(gradient, (0, 0), mask)

    draw = ImageDraw.Draw(image)
    draw.rounded_rectangle(
        (margin, margin, size - margin, size - margin),
        radius=radius,
        outline=(255, 255, 255, 58),
        width=2,
    )

    bolt = [
        (150, 28),
        (68, 140),
        (116, 140),
        (102, 228),
        (188, 112),
        (140, 112),
    ]
    draw.polygon(bolt, fill=(10, 14, 24, 255))

    out_dir = Path(__file__).resolve().parent.parent / "assets"
    out_dir.mkdir(parents=True, exist_ok=True)
    image.save(out_dir / "icon.png")
    image.save(out_dir / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print(f"Wrote {out_dir / 'icon.png'} and {out_dir / 'icon.ico'}")


if __name__ == "__main__":
    main()
