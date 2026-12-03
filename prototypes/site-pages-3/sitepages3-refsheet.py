"""A sheet of several references' pictures for looking. python -I sitepages3-refsheet.py <out.jpg> <file> ..."""
import sys
from PIL import Image
out, files = sys.argv[1], sys.argv[2:]
CW, CH, cols = 900, 620, 3
rows = (len(files) + cols - 1) // cols
sheet = Image.new("RGB", (cols * (CW + 10), rows * (CH + 10)), (238, 238, 238))
for i, f in enumerate(files):
    try:
        im = Image.open(f).convert("RGB")
    except Exception as e:
        print("skip", f, e); continue
    im.thumbnail((CW, CH), Image.LANCZOS)
    sheet.paste(im, ((i % cols) * (CW + 10) + (CW - im.width) // 2, (i // cols) * (CH + 10) + (CH - im.height) // 2))
sheet.save(out, quality=86)
