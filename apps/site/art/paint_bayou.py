"""Repaint the site's original pixel landscape: python3 art/paint_bayou.py (Pillow).
The browser only loads the exported landscape, water atlas and wildlife sprites.
"""
from math import cos, sin, pi, exp
from pathlib import Path
from random import Random
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parents[1] / 'src/assets'
OUT.mkdir(parents=True, exist_ok=True)
W, H, BANK, SUN = 544, 230, 143, 379
# Two seconds of motion at 30 fps; six columns keep both atlas axes below 4096.
FRAMES, COLUMNS = 60, 6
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


def water(frame):
    r = Random(782)
    depth = H-BANK
    im = Image.new('RGB',(W,depth)); d = ImageDraw.Draw(im)
    phase = 2*pi*frame/FRAMES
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
    # Foreground shelf with rushes and lily pads.
    for side in [0,1]:
        for i in range(115):
            u = r.randrange(125); x = W-u if side else u
            y = int(depth-21*(1-u/125)**.75)+r.randrange(-2,7)
            d.line((x,y,x,depth),fill='#282135'); lean = r.randrange(-4,5)
            d.line((x,y+2,x+lean,y-r.randrange(2,11)),fill=r.choice(['#33283d','#3e2d44','#282135']))
    for x,y,w in [(271,71,9),(280,75,6),(431,60,7),(436,64,3),(317,40,3),(124,53,7)]:
        d.line((x-w,y,x+w,y),fill='#372a40',width=2); d.line((x-w+2,y-1,x+1,y-1),fill='#986476')
    return im

cels = [water(i) for i in range(FRAMES)]
poster = Image.new('RGB',(W,H)); poster.paste(sky); poster.paste(cels[0],(0,BANK))
poster = poster.quantize(colors=176,dither=Image.Dither.NONE)
poster.save(OUT/'bayou.png', optimize=True)
sheet = Image.new('RGB',(W*COLUMNS,(H-BANK)*(FRAMES//COLUMNS)))
for i,cel in enumerate(cels): sheet.paste(cel,(W*(i%COLUMNS),(H-BANK)*(i//COLUMNS)))
sheet.quantize(palette=poster,dither=Image.Dither.NONE).save(OUT/'current.png', optimize=True)

# A low silhouette, with scutes, an ochre eye, a broad snout and reflected jaw.
gator = Image.new('RGBA', (61, 14)); g = ImageDraw.Draw(gator)
g.line([(0,9),(8,9),(12,10),(23,10)], fill='#805568')
g.line([(44,10),(49,11),(59,11)], fill='#9c6970')
g.polygon([(4,7),(10,6),(16,7),(21,5),(26,5),(28,4),(30,5),(32,4),
           (34,5),(37,4),(38,2),(41,2),(43,5),(50,6),(53,5),(56,5),
           (57,7),(53,8),(42,9),(26,8),(19,9),(11,8)], fill='#30293a')
g.line([(7,7),(12,7),(16,8),(21,6),(25,6)], fill='#826066')
g.line([(38,3),(39,2),(41,2)], fill='#9e7666'); g.point((40,3),fill='#ffca82')
g.line([(45,6),(50,7),(55,6)],fill='#81635e'); g.point((55,5),fill='#ad866c')
g.line([(27,10),(37,11),(45,10)],fill='#4e394c')
gator.save(OUT/'swimmer.png', optimize=True)

# Side-on pelican flying left: folded neck, long bill with a pouch, dark
# primaries. Body registration is constant across the six wing poses.
poses = [(-7, -4), (-4, -3), (-1, -1), (3, 1), (5, 3), (2, 0)]
w, h = 26, 18
wings = Image.new('RGBA', (w*len(poses),h))
for frame, (tip, wrist) in enumerate(poses):
    bird = Image.new('RGBA',(w,h)); b = ImageDraw.Draw(bird)
    b.polygon([(13,9),(10,6),(9,5+wrist),(6,6+tip),(7,8+tip),(9,9+wrist),(11,11)],fill='#61475c')
    b.polygon([(5,8),(6,7),(8,7),(10,9),(13,9),(15,8),(19,9),(24,8),(21,11),(16,12),(10,12),(8,11),(6,10)],fill='#453447')
    b.polygon([(0,9),(5,8),(7,9),(5,10),(2,10)],fill='#9b7066')
    b.line((5,8,7,8), fill='#ae8e81')
    b.polygon([(12,10),(15,8),(18,8+wrist),(24,8+tip),(22,10+tip),(21,11+tip),(17,11+wrist),(15,11)],fill='#392d40')
    b.line([(14,9),(17,8+wrist),(20,8+round((wrist+tip)/2))],fill='#775a69')
    wings.paste(bird,(w*frame,0))
wings.save(OUT/'pelican.png', optimize=True)

# Egret: first cel at rest, toes on the last scanline. In flight the neck
# retracts and the legs trail. All poses face right; the flight wraps only outside the landscape.
w, h = 20, 18
egret = Image.new('RGBA', (5*w, h))
cream, white, gray, gold = '#f0dfc9', '#fff4de', '#ae9da8', '#e4ae71'
for i in range(5):
    bird = Image.new('RGBA',(w,h)); b = ImageDraw.Draw(bird)
    if i == 0:
        for x in (6,9):
            b.line([(x,12),(x,15),(x-1,17),(x+1,17)],fill=gold)
        b.polygon([(2,12),(5,8),(10,8),(12,9),(10,12),(7,13)],fill=cream)
        b.line([(3,11),(6,9),(9,9)],fill=white)
        b.line([(10,10),(12,8),(11,6),(12,4),(14,4)],fill=cream,width=2)
        b.line((14,4,18,5),fill=gold); b.point((13,3),fill='#51404a')
    else:
        b.line([(0,11),(4,11),(7,9)],fill=gold)
        b.polygon([(3,10),(7,7),(11,7),(13,6),(14,5),(15,6),(15,8),
                   (12,9),(10,11),(7,11)],fill=cream)
        tip, joint = [(1,4),(4,6),(8,8),(14,11)][i-1]
        b.polygon([(10,8),(7,joint),(2,tip),(3,tip+2),(6,joint+2),(9,10)],fill=gray)
        b.polygon([(10,8),(8,joint),(4,tip),(6,tip+1),(9,joint),(12,8)],fill=white)
        b.line((15,6,19,7),fill=gold); b.point((14,6),fill='#584950')
    egret.paste(bird,(i*w,0))
egret.save(OUT/'egret.png', optimize=True)
