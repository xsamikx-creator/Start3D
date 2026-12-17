# Shop photo for shop-inbox/: cut the plain background (white, black, any one colour touching the edges, and big
# patches of it seen through holes), keep existing transparency, fit into 1200 px, save as WebP under 880 KB.
# Same idea as cutBg() in index.html, so photos look the same whether uploaded in the panel or through the inbox.
#   python3 tools/shop_photo.py in.jpg shop-inbox/nozzle-02.webp [--keep-bg]
import sys, io
import numpy as np
from PIL import Image
from scipy import ndimage

def cut(rgba):
    a = rgba[..., 3]
    if (a[0] < 200).any() or (a[-1] < 200).any() or (a[:, 0] < 200).any() or (a[:, -1] < 200).any():
        return rgba, 'already transparent'
    rgb = rgba[..., :3].astype(np.int16)
    cs = [rgb[:6, :6], rgb[:6, -6:], rgb[-6:, :6], rgb[-6:, -6:]]
    cs = [c.reshape(-1, 3).mean(0) for c in cs]
    bg = None
    for c in cs:
        same = [o for o in cs if np.abs(o - c).max() < 24]
        if len(same) >= 3: bg = np.mean(same, 0); break
    if bg is None: return rgba, 'no plain background'
    d = np.abs(rgb - bg).max(-1)
    T = 26
    lab, _ = ndimage.label(d < T)
    edge = set(np.unique(np.concatenate([lab[0], lab[-1], lab[:, 0], lab[:, -1]]))) - {0}
    gone = np.isin(lab, list(edge))
    lab2, n2 = ndimage.label((d < 10) & ~gone)
    if n2:
        sizes = ndimage.sum(np.ones_like(d), lab2, range(1, n2 + 1))
        big = [i + 1 for i, s in enumerate(sizes) if s > d.size * .004]
        gone |= np.isin(lab2, big)
    if gone.mean() < .03: return rgba, 'background too small, kept'
    out = rgba.copy().astype(np.float32)
    out[..., 3][gone] = 0
    near = ndimage.binary_dilation(gone) & ~gone
    al = np.clip((d - T * .5) / (T * 2), .15, 1)
    for c in range(3):
        ch = out[..., c]
        ch[near] = np.clip((ch[near] - bg[c] * (1 - al[near])) / al[near], 0, 255)
    out[..., 3][near] = al[near] * 255
    return out.round().astype(np.uint8), 'background removed'

def main():
    src, dst = sys.argv[1], sys.argv[2]
    im = Image.open(src); im.load()
    im = im.convert('RGBA')
    m = 1200
    while True:
        k = min(1, m / max(im.size))
        small = im.resize((round(im.width * k), round(im.height * k)), Image.LANCZOS) if k < 1 else im
        arr = np.array(small)
        note = 'kept as is'
        if '--keep-bg' not in sys.argv: arr, note = cut(arr)
        buf = io.BytesIO(); Image.fromarray(arr, 'RGBA').save(buf, 'WEBP', quality=90, method=4)
        if buf.tell() < 880000 or m < 600: break
        m = round(m * .8)
    open(dst, 'wb').write(buf.getvalue())
    print(f'{dst}: {small.width}x{small.height}, {buf.tell() // 1024} KB, {note}')

main()
