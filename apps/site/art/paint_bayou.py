"""Repaint the site's original pixel landscape: python3 art/paint_bayou.py (Pillow).
The browser only loads the exported, indexed-color PNGs. One sky, eight water cels.
"""
from math import cos, sin, pi, exp
from pathlib import Path
from random import Random
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parents[1] / 'src/assets'
OUT.mkdir(parents=True, exist_ok=True)
W, H, BANK, SUN = 544, 230, 143, 379
rng = Random(1913)
sky = Image.new('RGB', (W, BANK))
pen = ImageDraw.Draw(sky)


def blend(a, b, t):
    return tuple(round(i + (j-i)*t) for i, j in zip(a, b))


def color(hexcode):
    return bytes.fromhex(hexcode)


# A restricted dusk ramp, warm only near the clearing; subtle ordered grain.
for y in range(BANK):
    for x in range(W):
        v = y/BANK
        glow = exp(-((x-SUN)/155)**2) * (.30 + .70*v**.7)
        v = int((v + .006*((x % 2)*2 + y % 2))*32)/32
        base = blend(color('33224f'), color('ac5569'), v)
        warm = blend(color('814065'), color('ff9444'), v)
        sky.putpixel((x,y), blend(base, warm, glow))

for _ in range(53):
    x, y = rng.randrange(W), rng.randrange(68)
    pen.point((x,y), fill='#c398ae')
for x, y in [(282,26),(421,15),(187,43)]:
    pen.line((x-1,y,x+1,y), fill='#c89bae'); pen.line((x,y-1,x,y+1), fill='#e9c6b9')

# Render one terraced disc, with warmer low bands where it meets the mist.
for y in range(57,133):
    dx = int(max(0, 38**2 - (y-95)**2)**.5)
    pen.line((SUN-dx,y,SUN+dx,y), fill=blend(color('fff0a7'), color('ffab56'), int((y-57)/8)/10))

# Flat-bottomed, wind-sheared clouds built up from long connected pixel runs.
def cloud(x, y, w, h, dark, light):
    points = [(x,y)]
    for j in range(17):
        xx = x + int(w*j/16)
        yy = y - int((sin(pi*j/16)**.75)*(h+rng.randrange(-2,3)))
        points += [(xx,points[-1][1]), (xx,yy)]
    pen.polygon(points+[(x+w,y)], fill=dark)
    pen.line((x+w//4,y+1,x+3*w//4,y+1), fill=light)
    pen.line((x+w//2,y+3,x+w+4,y+3), fill=light)

for args in [(248,39,72,4,'#975c76','#c27a81'),(277,47,97,4,'#a16176','#db8d83'),
             (321,78,49,3,'#db8c78','#ffa36f'),(383,89,70,4,'#d99073','#ffb075'),
             (285,102,91,3,'#cf846f','#ed9d73'),(182,68,93,5,'#916079','#b77681'),
             (413,55,119,6,'#a4677b','#d18783'),(241,122,66,3,'#c08384','#d49180')]:
    cloud(*args)

# Receding cypress ridges, not a single flat horizon line.
for baseline, tint, scale in [(131,'#ad7787',.6),(135,'#905f78',.8),(140,'#694861',1),(145,'#43344f',1.2)]:
    for x in range(-5,W+5,2):
        height = (3+5*(1+sin(x*.038+baseline)) + rng.randrange(6))*scale
        height *= .3+.7*min(1,abs(x-SUN)/78)
        y = int(baseline-height)
        pen.rectangle((x,y+2,x+3,BANK),fill=tint)
        pen.line((x+2,y-1,x+2,y+2), fill=tint)

# Old cypress at the edge of the water: fluted knees, long limbs, draped moss.
def cypress(cx, ground, size, bark, leaf, moss):
    def pt(x,y): return (int(cx+x*size), int(ground+y*size))
    def poly(coords, shade): pen.polygon([pt(*p) for p in coords],fill=shade)
    poly([(-15,1),(-6,-5),(-3,-28),(-1,-62),(3,-80),(4,-50),(3,-19),(8,-3),(15,1)],bark)
    for side, lift, reach in [(-1,45,32),(1,54,32),(-1,65,23),(1,73,16),(1,36,24)]:
        poly([(0,-lift+12),(side*reach*.5,-lift+1),(side*reach,-lift-13),
              (side*reach*.52,-lift-4),(1,-lift+5)],bark)
        for k in range(17):
            xx = side*(k/17)*reach + rng.randrange(-5,5)
            yy = -lift-(k/17)*11+rng.randrange(-5,4)
            w,h = rng.randrange(4,11), rng.randrange(3,8)
            pen.ellipse([pt(xx-w,yy-h),pt(xx+w,yy+h)],fill=leaf)
            # Broken, sunset-facing rims keep each canopy legible in silhouette.
            if k in (3, 8, 13, 16) and cx > SUN:
                pen.line([pt(xx-w, yy-1), pt(xx-w+1, yy-h+2), pt(xx-w+4, yy-h+1)], fill=moss)
            if k%2 == 0:
                mx = xx+rng.randrange(-4,4)
                end = yy+h+rng.randrange(4,17)
                pen.line([pt(mx,yy+h-2),pt(mx,end-3),pt(mx-1,end)],fill=moss,width=max(1,int(size)))
    for k in [-13,-9,12,17]:
        poly([(k-2,0),(k,-rng.randrange(3,9)),(k+1,-2),(k+3,0)],bark)

for cx,gy,s in [(13,142,.72),(81,140,.62),(160,137,.33),(445,138,.40),(472,139,.55),(527,140,.7)]:
    cypress(cx,gy,s,'#48364f','#503b54','#5f465e')
cypress(44,146,1.34,'#30263b','#392c43','#4b3851')
cypress(500,146,1.38,'#302438','#34273b','#483447')
cypress(549,151,1.80,'#231d31','#2c2237','#392940')

# Two small herons crossing the clearing, wings in different phases.
for x,y in [(398,61),(407,57)]:
    pen.line([(x-3,y-1),(x-1,y),(x,y+1),(x+2,y-1),(x+4,y-1)],fill='#603e55')


def water(frame):
    r = Random(782)
    depth = H-BANK
    im = Image.new('RGB',(W,depth)); d = ImageDraw.Draw(im)
    phase = 2*pi*frame/8
    # Mirror the shore. Displace each scanline, so the sun path and the trees
    # actually break and reform in the water instead of sliding as a layer.
    for y in range(depth):
        t = y/depth
        src = max(0, BANK-1-int(y*1.4+1.8*sin(y*.64+phase)))
        offset = int((1+8*t)*sin(y*.83+phase)+(1+2*t)*cos(y*.31-phase))
        row = sky.crop((0,src,W,src+1))
        row = Image.blend(row, Image.new('RGB',row.size,'#352944'), .32+.41*t)
        im.paste(row,(offset,y)); im.paste(row,(offset-W if offset>0 else offset+W,y))
    for _ in range(370):
        y = r.randrange(depth); t = y/depth; x = r.randrange(W)
        dx = int(2*sin(phase+x+y)); length = r.randint(1,3+int(t*12))
        d.line((x+dx,y,x+dx+length,y),fill=r.choice(['#48354d','#634559','#795264']))
    for _ in range(175):
        y = r.randrange(depth); t=y/depth
        x = SUN + r.gauss(0,8+16*t) + 4*sin(y/9+phase)
        length = (1+t*9)*(.55+.45*cos(phase+y+x))
        d.line((int(x-length),y,int(x+length),y), fill=r.choice(['#e8a275','#c8806c','#ac6867','#f6bb79']) if y<64 else '#a56969')
    # Foreground shelf with rushes, lily pads and a nearly submerged gator.
    for side in [0,1]:
        for i in range(115):
            u = r.randrange(125); x = W-u if side else u
            y = int(depth-21*(1-u/125)**.75)+r.randrange(-2,7)
            d.line((x,y,x,depth),fill='#282135'); lean = r.randrange(-4,5)
            d.line((x,y+2,x+lean,y-r.randrange(2,11)),fill=r.choice(['#33283d','#3e2d44','#282135']))
    for x,y,w in [(271,71,9),(280,75,6),(431,60,7),(436,64,3),(317,40,3),(124,53,7)]:
        d.line((x-w,y,x+w,y),fill='#372a40',width=2); d.line((x-w+2,y-1,x+1,y-1),fill='#986476')
    x,y=429,46
    d.polygon([(x-22,y),(x-15,y-2),(x-6,y-2),(x-4,y-4),(x-2,y-4),(x,y-2),(x+10,y-2),(x+11,y-3),(x+14,y-2),(x+13,y),(x-4,y+1)],fill='#302638')
    d.point((x-3,y-3),fill='#edb275'); d.line((x+1,y-1,x+11,y-1),fill='#805768')
    return im

cels = [water(i) for i in range(8)]
poster = Image.new('RGB',(W,H)); poster.paste(sky); poster.paste(cels[0],(0,BANK))
poster = poster.quantize(colors=176,dither=Image.Dither.NONE)
poster.save(OUT/'bayou.png', optimize=True)
sheet = Image.new('RGB',(W*8,H-BANK))
for i,cel in enumerate(cels): sheet.paste(cel,(W*i,0))
sheet.quantize(palette=poster,dither=Image.Dither.NONE).save(OUT/'current.png', optimize=True)
