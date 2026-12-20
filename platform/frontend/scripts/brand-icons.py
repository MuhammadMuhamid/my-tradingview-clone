"""Rasterise the Trading Scene mark (public/icon.svg) into app/favicon.ico and the
PNG install icons. The drawing is two straight-segment strokes on a rounded tile,
so it is re-drawn here with Pillow at 16x supersampling rather than needing an SVG
renderer. Keep the coordinates in step with public/icon.svg.
Run: python3 scripts/brand-icons.py  (from platform/frontend)."""
from PIL import Image, ImageDraw
S = 16  # supersample factor per SVG unit at 64 units -> 1024 px
def render(px: int) -> Image.Image:
    k = 1024 / 64
    im = Image.new("RGBA", (1024, 1024), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([1*k, 1*k, 63*k, 63*k], radius=14*k, fill="#151515", outline="#3a3a3a", width=round(2*k))
    w = round(7.5*k); h = w/2
    # T: bar M10 17 h20, stem M20 17 v34.5 (butt caps)
    d.rectangle([10*k, 17*k-h, 30*k, 17*k+h], fill="#ececea")
    d.rectangle([20*k-h, 17*k-h, 20*k+h, 51.5*k], fill="#ececea")
    # S: M54 17 H36.5 V32.5 H51.5 V48 H34 (miter joins)
    a = "#4f8ef5"
    d.rectangle([36.5*k-h, 17*k-h, 54*k, 17*k+h], fill=a)
    d.rectangle([36.5*k-h, 17*k-h, 36.5*k+h, 32.5*k+h], fill=a)
    d.rectangle([36.5*k-h, 32.5*k-h, 51.5*k+h, 32.5*k+h], fill=a)
    d.rectangle([51.5*k-h, 32.5*k-h, 51.5*k+h, 48*k+h], fill=a)
    d.rectangle([34*k, 48*k-h, 51.5*k+h, 48*k+h], fill=a)
    return im.resize((px, px), Image.LANCZOS)
if __name__ == "__main__":
    big = render(256)
    big.save("app/favicon.ico", sizes=[(16, 16), (32, 32), (48, 48), (64, 64)])
    render(180).save("public/apple-touch-icon.png")
    render(192).save("public/icon-192.png")
    render(512).save("public/icon-512.png")
