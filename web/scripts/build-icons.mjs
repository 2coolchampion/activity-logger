// node scripts/build-icons.mjs <glass-brain> <neuron> (requires Python 3 and Pillow)
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sources = process.argv.slice(2);
if (sources.length !== 2) throw Error('Expected paths to the app icon and favicon masters');
const script = String.raw`
import sys
from pathlib import Path
from PIL import Image, ImageDraw

app, neuron = [Image.open(path) for path in sys.argv[1:3]]
out = Path(sys.argv[3])
icons = out / "icons"
icons.mkdir(exist_ok=True)
assert app.size == neuron.size == (1024, 1024)
sample = Image.Resampling.LANCZOS

def save(master, name, size):
    path = icons / f"{name}-{size}.png"
    master.resize((size, size), sample).save(path, optimize=True)
    with Image.open(path) as image:
        assert image.size == (size, size)
        if name == "favicon":
            assert image.getchannel("A").getextrema() == (0, 255)
        else:
            assert image.mode == "RGB"
    Image.open(path).verify()

# Identify the exterior by flooding through transparent or near-white pixels.
# Keep enclosed specular highlights and unmix white at partially covered edges.
rgba = neuron.convert("RGBA")
exterior = Image.new("L", rgba.size)
exterior.putdata([255 if a < 20 or min(r,g,b) > 165 else 0 for r,g,b,a in rgba.getdata()])
ImageDraw.floodfill(exterior, (0,0), 100)
def clean(pixel, outside):
    r,g,b,a = pixel
    if a < 20:
        return (0,0,0,0)
    if outside != 100:
        return pixel
    coverage = max(0, min(1, (250 - min(r,g,b)) / 85))
    if not coverage:
        return (0,0,0,0)
    return tuple(max(0, round(255 - (255-v)/coverage)) for v in (r,g,b)) + (round(a*coverage),)

rgba.putdata([clean(p,m) for p,m in zip(rgba.getdata(), exterior.getdata())])
# Discard isolated encoding noise at the edges of the supplied transparent master.
connected = rgba.getchannel("A").point(lambda a: 255 if a else 0)
ImageDraw.floodfill(connected, (512,512), 100)
rgba.putalpha(Image.composite(rgba.getchannel("A"), Image.new("L", rgba.size),
                              connected.point(lambda v: 255 if v == 100 else 0)))
art = rgba.crop(rgba.getbbox())
side = round(max(art.size) / .88)
master = Image.new("RGBA", (side, side))
master.paste(art, ((side-art.width)//2, (side-art.height)//2))
sizes = [(n,n) for n in (16,32,48)]
for n,_ in sizes:
    save(master, "favicon", n)
master.save(out / "favicon.ico", sizes=sizes)
with Image.open(out / "favicon.ico") as ico:
    assert ico.ico.sizes() == set(sizes)
    for size in sizes:
        assert ico.ico.getimage(size).size == size

back = Image.new("RGB", app.size, (231,230,228))
back.paste(app.convert("RGB"), mask=app.convert("RGBA").getchannel("A"))
# The glass rim spans ~72% of the square. A 78% inset master keeps even
# the corners of that bounding square inside the 80% diameter safe circle.
maskable = Image.new("RGB", app.size, (231,230,228))
inset = back.resize((798,798), sample)
fade = Image.new("L", inset.size)
fade.putdata([min(255, 4*min(x,y,797-x,797-y)) for y in range(798) for x in range(798)])
maskable.paste(inset, (113,113), fade)
save(back, "apple-touch-icon", 180)
for size in (192,512):
    save(back, "app", size)
    save(maskable, "app-maskable", size)
`;
execFileSync('python3', ['-c', script, ...sources, fileURLToPath(new URL('../public/', import.meta.url))],
  { stdio: 'inherit' });
