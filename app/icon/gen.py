#!/usr/bin/env python3
"""Generate the Pinwheel icon SVGs from one geometry source.

  python3 gen.py            -> pinwheel.svg, pinwheel-mark.svg, pinwheel-macos.svg
"""
import math, os
OUT = os.path.dirname(os.path.abspath(__file__))

BG = "#181819"
HUB = "#F4F2EF"
# (id, face colour, fold/curl-interior colour)  -- clockwise from top
BLADES = [
    ("claude-code", "#D97757", "#A9523A"),
    ("opencode",    "#E8E6E3", "#BAB6B0"),
    ("antigravity", "#4285F4", "#2859B8"),
]
OUTLINE = {"opencode": "#7D7974"}   # used only on the transparent mark

def P(r, deg):
    """Polar -> xy, deg clockwise from 'up', SVG y-down."""
    a = math.radians(deg)
    return (r * math.sin(a), -r * math.cos(a))

def f(p): return f"{p[0]:.1f},{p[1]:.1f}"

R = 192
O = (0.0, 0.0)
T  = P(R, 0)            # blade tip; C->T is the straight cut edge
W  = P(0.72*R, -112)    # where the curled flap tucks back toward the centre
c1 = P(0.80*R, -24)     # outer edge T->W (pulled in first => pointed tip)
c2 = P(1.00*R, -86)
K1 = P(0.60*R, -138)    # curl interior edge W->C, leaning toward previous blade
K2 = P(0.26*R, -146)

# Silhouette: straight cut edge C->T, swept outer edge T->W, trailing edge W->C.
BLADE = f"M{f(O)}L{f(T)}C{f(c1)} {f(c2)} {f(W)}C{f(K1)} {f(K2)} {f(O)}Z"
# Fold: the paper curls toward the viewer, so a crescent of the darker inside
# shows along the straight leading edge, pinched at the tip and at the pin.
S1 = P(0.40*R, -30)
S2 = P(0.78*R, -14)
FOLD = f"M{f(O)}L{f(T)}C{f(S2)} {f(S1)} {f(O)}Z"

def bez(p0, p1, p2, p3, n=200):
    for i in range(n + 1):
        t = i / n; u = 1 - t
        yield tuple(u**3*a + 3*u*u*t*b + 3*u*t*t*c + t**3*d
                    for a, b, c, d in zip(p0, p1, p2, p3))

def max_radius():
    pts = list(bez(T, c1, c2, W)) + list(bez(W, K1, K2, O)) + [T]
    return max(math.hypot(*p) for p in pts)

ROT = 44      # rotate whole wheel so blade 1's mass sits at the top
HUB_R = 13

def wedge(a0, a1, r=400, steps=8):
    pts = [O] + [P(r, a0 + (a1 - a0) * k / steps) for k in range(steps + 1)]
    return "M" + "L".join(f(p) for p in pts) + "Z"

def wheel(outline=False, uid="w", shadow=True, hub_r=HUB_R):
    out = []
    for i, (name, face, fold) in enumerate(BLADES):
        rot = ROT + 120 * i
        stroke = ""
        if outline and name in OUTLINE:
            stroke = f' stroke="{OUTLINE[name]}" stroke-width="3" stroke-linejoin="round"'
        flt = f' filter="url(#{uid}-sh)"' if shadow else ""
        out.append(f'<g id="{uid}-{name}" transform="rotate({rot})"{flt}>'
                   f'<path d="{BLADE}" fill="{face}"{stroke}/>'
                   f'<path d="{FOLD}" fill="{fold}"{stroke}/></g>')
    # Each blade's trailing curl lies over the next blade's leading edge.
    # Painter's order gets that right for 2 of 3 seams; repaint blade 1's
    # trailing half on top so the last seam matches (keeps 3-fold symmetry).
    clip = (f'<clipPath id="{uid}-trail"><path transform="rotate({ROT})" '
            f'd="{wedge(-70, -200)}"/></clipPath>')
    out.append(f'<use href="#{uid}-{BLADES[0][0]}" clip-path="url(#{uid}-trail)"/>')
    hub = (f'<circle r="{HUB_R + 5}" fill="{BG}"/>'
           f'<circle r="{HUB_R}" fill="{HUB}"/>')
    sh = (f'<filter id="{uid}-sh" x="-30%" y="-30%" width="160%" height="160%">'
          f'<feDropShadow dx="0" dy="0" stdDeviation="5" flood-color="#000" flood-opacity="0.45"/>'
          f'</filter>') if shadow else ""
    return f"<defs>{clip}{sh}</defs>" + "".join(out) + hub

def full_svg():
    return ('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">\n'
            '<title>Pinwheel</title>\n'
            '<defs><radialGradient id="bg" cx="50%" cy="45%" r="72%">'
            '<stop offset="0" stop-color="#1E1E20"/><stop offset="1" stop-color="#181819"/>'
            '</radialGradient></defs>\n'
            '<rect width="512" height="512" fill="url(#bg)"/>\n'
            f'<g transform="translate(256 256)">{wheel(uid="pw")}</g>\n</svg>\n')

def mark_svg():
    h = math.ceil(max_radius()) + 6          # square frame centred on the hub
    return (f'<svg xmlns="http://www.w3.org/2000/svg" width="{2*h}" height="{2*h}" '
            f'viewBox="{-h} {-h} {2*h} {2*h}">\n<title>Pinwheel</title>\n'
            f'{wheel(outline=True, shadow=False, uid="pwmark")}\n</svg>\n')

def macos_svg():
    # Apple grid: 1024 canvas, 824 rounded square inset 100, radius ~185
    s = 824 / 512 * 0.86
    return ('<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">\n'
            '<title>Pinwheel</title>\n'
            '<defs><radialGradient id="bg" cx="50%" cy="40%" r="75%">'
            '<stop offset="0" stop-color="#1F1F21"/><stop offset="1" stop-color="#151516"/>'
            '</radialGradient>'
            '<filter id="sh" x="-20%" y="-20%" width="140%" height="150%">'
            '<feDropShadow dx="0" dy="10" stdDeviation="12" flood-color="#000" flood-opacity="0.35"/>'
            '</filter></defs>\n'
            '<rect x="100" y="100" width="824" height="824" rx="185" fill="url(#bg)" filter="url(#sh)"/>\n'
            '<rect x="100.5" y="100.5" width="823" height="823" rx="184.5" fill="none" '
            'stroke="#ffffff" stroke-opacity="0.07"/>\n'
            f'<g transform="translate(512 512) scale({s:.4f})">{wheel(uid="pwmac")}</g>\n</svg>\n')

def favicon_svg():
    # small-size variant: rounded dark tile, wheel enlarged, bolder pin
    return ('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">\n'
            '<title>Pinwheel</title>\n'
            f'<rect width="512" height="512" rx="104" fill="{BG}"/>\n'
            f'<g transform="translate(256 256) scale(1.22)">{wheel(shadow=False, hub_r=20, uid="pwfav")}</g>\n</svg>\n')

if __name__ == "__main__":
    for name, fn in [("pinwheel.svg", full_svg), ("pinwheel-mark.svg", mark_svg),
                     ("pinwheel-macos.svg", macos_svg),
                     ("pinwheel-favicon.svg", favicon_svg)]:
        open(os.path.join(OUT, name), "w").write(fn())
    print(f"max blade radius: {max_radius():.1f}px of 512 (maskable safe radius 204.8)")
