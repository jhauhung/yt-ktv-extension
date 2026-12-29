#!/usr/bin/env python3
"""Generate crisp rounded-square gradient KTV microphone icons (16, 48, 128)."""

from pathlib import Path
from PIL import Image, ImageDraw


SIZES = (16, 48, 128)
RENDER_SIZE = 512


def lerp(a: float, b: float, t: float) -> int:
    return int(round(a + (b - a) * t))


def create_gradient_background(size: int) -> Image.Image:
    """Create a diagonal magenta -> violet -> indigo gradient."""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    pixels = img.load()

    # Three-stop vibrant KTV gradient: rose-pink -> electric purple -> deep indigo
    c0 = (244, 63, 94)    # #F43F5E
    c1 = (168, 85, 247)   # #A855F7
    c2 = (59, 130, 246)   # #3B82F6

    denom = float(2 * (size - 1))
    for y in range(size):
        for x in range(size):
            t = (x + y) / denom
            if t < 0.5:
                u = t * 2.0
                r = lerp(c0[0], c1[0], u)
                g = lerp(c0[1], c1[1], u)
                b = lerp(c0[2], c1[2], u)
            else:
                u = (t - 0.5) * 2.0
                r = lerp(c1[0], c2[0], u)
                g = lerp(c1[1], c2[1], u)
                b = lerp(c1[2], c2[2], u)
            pixels[x, y] = (r, g, b, 255)

    # Rounded square mask
    mask = Image.new("L", (size, size), 0)
    mask_draw = ImageDraw.Draw(mask)
    radius = int(size * 0.22)
    margin = int(size * 0.03)
    mask_draw.rounded_rectangle(
        [margin, margin, size - 1 - margin, size - 1 - margin],
        radius=radius,
        fill=255,
    )

    rounded = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    rounded.paste(img, (0, 0), mask)
    return rounded


def draw_icon(size: int = RENDER_SIZE) -> Image.Image:
    canvas = create_gradient_background(size)
    overlay = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay)

    cx = size * 0.50

    # Subtle inner glow highlight at top-left
    glow_margin = int(size * 0.07)
    draw.rounded_rectangle(
        [glow_margin, glow_margin, size - glow_margin, size - glow_margin],
        radius=int(size * 0.19),
        outline=(255, 255, 255, 55),
        width=max(2, int(size * 0.015)),
    )

    # Soft sound wave arcs on left and right of mic capsule
    wave_color = (255, 255, 255, 165)
    wave_w = max(4, int(size * 0.034))
    mic_cy = size * 0.37

    for radius_factor in (0.24, 0.33):
        r = size * radius_factor
        bbox = [cx - r, mic_cy - r, cx + r, mic_cy + r]
        draw.arc(bbox, start=150, end=210, fill=wave_color, width=wave_w)
        draw.arc(bbox, start=-30, end=30, fill=wave_color, width=wave_w)

    # Microphone capsule (pill shape)
    cap_w = size * 0.25
    cap_h = size * 0.38
    cap_top = size * 0.17
    cap_box = [
        cx - cap_w / 2,
        cap_top,
        cx + cap_w / 2,
        cap_top + cap_h,
    ]
    draw.rounded_rectangle(cap_box, radius=cap_w / 2, fill=(255, 255, 255, 255))

    # Subtle grille lines on capsule (in gradient-tinted translucent stroke)
    grille_color = (147, 51, 234, 145)
    grille_h = max(3, int(size * 0.022))
    for frac in (0.27, 0.34, 0.41):
        y = size * frac
        gx = cap_w * 0.26
        draw.rounded_rectangle(
            [cx - gx, y - grille_h / 2, cx + gx, y + grille_h / 2],
            radius=grille_h / 2,
            fill=grille_color,
        )

    # U-shaped cradle around lower capsule
    stroke = max(6, int(size * 0.052))
    cradle_r = size * 0.205
    cradle_cy = size * 0.44
    cradle_box = [
        cx - cradle_r,
        cradle_cy - cradle_r,
        cx + cradle_r,
        cradle_cy + cradle_r,
    ]
    draw.arc(cradle_box, start=0, end=180, fill=(255, 255, 255, 255), width=stroke)

    # Rounded end caps on the cradle arc
    cap_r = stroke / 2
    for end_x in (cx - cradle_r + cap_r * 0.45, cx + cradle_r - cap_r * 0.45):
        draw.ellipse(
            [end_x - cap_r, cradle_cy - cap_r, end_x + cap_r, cradle_cy + cap_r],
            fill=(255, 255, 255, 255),
        )

    # Vertical stem
    stem_top = cradle_cy + cradle_r - stroke * 0.45
    stem_bottom = size * 0.785
    draw.rounded_rectangle(
        [cx - stroke / 2, stem_top, cx + stroke / 2, stem_bottom],
        radius=stroke / 2,
        fill=(255, 255, 255, 255),
    )

    # Base stand
    base_w = size * 0.32
    base_y = size * 0.785
    draw.rounded_rectangle(
        [cx - base_w / 2, base_y - stroke / 2, cx + base_w / 2, base_y + stroke / 2],
        radius=stroke / 2,
        fill=(255, 255, 255, 255),
    )

    return Image.alpha_composite(canvas, overlay)


def main() -> None:
    root_dir = Path(__file__).resolve().parent.parent
    icons_dir = root_dir / "extension" / "icons"
    icons_dir.mkdir(parents=True, exist_ok=True)

    master = draw_icon(RENDER_SIZE)

    for size in SIZES:
        resized = master.resize((size, size), Image.Resampling.LANCZOS)
        out_path = icons_dir / f"icon-{size}.png"
        resized.save(out_path, format="PNG", optimize=True)
        print(f"Generated {out_path.relative_to(root_dir)} ({size}x{size})")


if __name__ == "__main__":
    main()
