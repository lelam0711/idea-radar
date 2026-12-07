"""Produce a small review preview on stdout; never overwrite the original PNG."""
import io
import sys
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = 40_000_000
data = sys.stdin.buffer.read(30 * 1024 * 1024 + 1)
if len(data) > 30 * 1024 * 1024:
    raise ValueError("Image exceeds preview size limit")
with Image.open(io.BytesIO(data)) as source:
    image = ImageOps.exif_transpose(source)
    image.thumbnail((400, 480), Image.Resampling.LANCZOS)
    image.convert("RGBA").save(sys.stdout.buffer, format="PNG", optimize=False)
