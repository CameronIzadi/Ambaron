"""Cut the painted dawn grounds for the sign-up and sign-in pictures.

    python -I prototypes/tools/cut_grounds.py <folder of paintings> [out folder]

The paintings are the generated originals (paint-06.png to paint-12.png), which are not in the
repository: they are made from the prompts kept in app/site/prompts/ (prompt-paint-2.txt for 06 to
09, prompt-paint-3.txt for 10 to 13), through the Codex CLI as CLAUDE.md describes. This script is
the whole of how a painting becomes the files the site serves, so the cut files can be made again
from the originals and compared byte for byte.

For each panel it writes three files into app/site/img/ (or the out folder):

    dawn-<name>.avif     the cut at 720 wide, what a panel shows on an ordinary screen
    dawn-<name>-l.avif   the cut at the painting's own 1024 pixels, for dense screens and wide windows
    dawn-<name>.jpg      the 720 cut again, for a browser that reads no AVIF

and for the ground behind a notice, which is out of focus under a veil, one size in the two formats.

The stylesheet chooses between them (image-set() in site/css/signin.css); no script does.

The cut is close to square because the panel it covers runs from 0.78 to 1.31 wide for its height
across desktop windows: a square-ish picture loses least to `cover` at both ends. Which part of
each painting is kept is in CUTS below, and what stands where on each panel is in the stylesheet.

AVIF is written by ffmpeg's libaom (Pillow 11 writes none), tuned for structure and with the
encoder's smoothing held down: with its defaults the encoder takes the canvas weave off the calm
sky, which is most of what these pictures are. The qualities were settled by looking at each
candidate beside the painting at twice its size (3 December 2026); see the build's report.

Needs Pillow and an ffmpeg with libaom-av1 on the path.
"""

from __future__ import annotations

import subprocess
import sys
import tempfile
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve()
DEFAULT_OUT = HERE.parents[2] / "app" / "site" / "img"

# name: (painting, mirrored, box in the painting's pixels (left, top, right, bottom))
CUTS: dict[str, tuple[str, bool, tuple[int, int, int, int]]] = {
    # Sign-up: a bank of cumulus up the right edge, peach bars along the foot.
    "up": ("paint-06.png", False, (0, 398, 1024, 1536)),
    # Sign-in: a raft of cloud across the top, plain sky under it.
    "in": ("paint-07.png", False, (0, 0, 1024, 1138)),
    # The emailed code: a calm band of sky through the middle, where the letter stands.
    "code": ("paint-10.png", False, (0, 199, 1024, 1337)),
    # Check your texts: a mackerel sky.
    "asked": ("paint-09.png", False, (0, 199, 1024, 1337)),
    # One step left: long streaks, turned to run the other way from the painting.
    "step": ("paint-08.png", True, (0, 398, 1024, 1536)),
}

# The ground behind a notice: a landscape painting, cut to 16 by 9.
NOTICE = ("paint-12.png", (0, 80, 1536, 944), (1280, 720))

SMALL = 720
AVIF = {"small": 22, "large": 24, "notice": 30}
JPEG = {"small": 72, "notice": 64}


def avif(image: Image.Image, target: Path, crf: int) -> None:
    with tempfile.TemporaryDirectory() as folder:
        source = Path(folder) / "in.png"
        image.save(source)
        subprocess.run(
            [
                "ffmpeg", "-v", "error", "-y", "-i", str(source),
                "-frames:v", "1", "-c:v", "libaom-av1", "-still-picture", "1",
                "-crf", str(crf), "-cpu-used", "3", "-pix_fmt", "yuv420p",
                "-aom-params", "tune=ssim:sharpness=3:aq-mode=0:deltaq-mode=0",
                str(target),
            ],
            check=True,
        )


def jpeg(image: Image.Image, target: Path, quality: int) -> None:
    image.save(target, "JPEG", quality=quality, optimize=True, progressive=True)


def main() -> None:
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    paintings = Path(sys.argv[1])
    out = Path(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT_OUT
    out.mkdir(parents=True, exist_ok=True)
    written: list[Path] = []

    for name, (painting, mirrored, box) in CUTS.items():
        image = Image.open(paintings / painting).convert("RGB")
        if mirrored:
            image = image.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
        large = image.crop(box)
        height = round(SMALL * large.height / large.width)
        small = large.resize((SMALL, height), Image.Resampling.LANCZOS)
        avif(small, out / f"dawn-{name}.avif", AVIF["small"])
        avif(large, out / f"dawn-{name}-l.avif", AVIF["large"])
        jpeg(small, out / f"dawn-{name}.jpg", JPEG["small"])
        written += [out / f"dawn-{name}.avif", out / f"dawn-{name}-l.avif", out / f"dawn-{name}.jpg"]

    painting, box, size = NOTICE
    image = Image.open(paintings / painting).convert("RGB").crop(box)
    image = image.resize(size, Image.Resampling.LANCZOS)
    avif(image, out / "dawn-notice.avif", AVIF["notice"])
    jpeg(image, out / "dawn-notice.jpg", JPEG["notice"])
    written += [out / "dawn-notice.avif", out / "dawn-notice.jpg"]

    for path in written:
        print(f"{path.name:22} {path.stat().st_size / 1024:6.1f} KB")


if __name__ == "__main__":
    main()
