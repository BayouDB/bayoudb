"""Paint the fishing skiff, from a resting float through one cast and back to rest.

Run with Python and Pillow. All poses share a waterline and a 104 × 55 pixel cel.
"""
from math import sin, pi
from pathlib import Path
from PIL import Image, ImageDraw

OUT = Path(__file__).resolve().parents[1] / 'src/assets'
OUT.mkdir(parents=True, exist_ok=True)
W, H, FRAMES = 104, 55, 32
INK, SHADE, WOOD, BRASS = '#302637', '#50394b', '#885756', '#d59b71'

# hand, bent rod midpoint, rod tip, float. Raise, draw back, snap forward,
# then let the float travel on while the hand settles back over the gunwale.
POSES = [
    (0,  (45,28), (55,20), (66,16), (94,44)),
    (6,  (43,25), (51,15), (58, 9), (72,32)),
    (11, (41,22), (38,10), (30, 5), (43, 9)),
    (14, (42,23), (34,12), (25, 8), (18,10)),
    (17, (48,26), (52,12), (46, 4), (28, 4)),
    (20, (49,28), (61,20), (71,18), (70, 6)),
    (25, (46,28), (57,20), (67,16), (89,24)),
    (28, (45,28), (55,20), (66,16), (94,44)),
    (31, (45,28), (55,20), (66,16), (94,44)),
]


# Every fourth cycle: a bite, a lift to the free hand, and the line going slack.
CATCH = [
    (0, *POSES[0][1:]),
    (3, (46,29),(58,24),(68,25),(91,44)),
    (7, (43,25),(48,14),(59,14),(70,32)),
    (12,(42,21),(45,10),(53,6),(48,22)),
    (18,(42,21),(45,10),(53,6),(48,22)),
    (23,(45,26),(53,14),(62,13),(62,34)),
    (27,(45,28),(55,20),(66,16),(81,43)),
    (31,*POSES[-1][1:]),
]


def pose(frame, keys):
    for a, b in zip(keys, keys[1:]):
        if frame <= b[0]:
            t = (frame-a[0]) / (b[0]-a[0])
            return [tuple(round(x+(y-x)*t) for x,y in zip(start,end))
                    for start,end in zip(a[1:],b[1:])]


def curve(start, middle, end):
    def sample(t):
        return tuple(round((1-t)**2*a+2*(1-t)*t*b+t*t*c)
                     for a,b,c in zip(start,middle,end))
    return [sample(i/20) for i in range(21)]


def paint(frame, catches=False):
    cel = Image.new('RGBA',(W,H)); d = ImageDraw.Draw(cel)
    hand, bend, tip, cork = pose(frame, CATCH if catches else POSES)
    happy = catches and 11 <= frame <= 21
    # Reflections sit underneath the hull; no rectangular shadow in the water.
    d.line([(0,44),(6,44),(10,45),(21,45)],fill='#bc8275')
    d.line([(12,48),(31,49),(47,48)],fill='#594256',width=2)
    d.line([(21,51),(37,51)],fill='#8c6070'); d.line([(50,46),(62,45),(65,45)],fill='#c58a72')
    # Draw the low far side first, so the radio and boots sit inside the boat.
    d.polygon([(3,36),(17,37),(45,37),(60,33),(52,41),(10,42)],fill=SHADE)
    d.line([(4,36),(21,38),(44,37),(59,33)],fill='#af7968')
    # A cassette radio: carry handle, aerial, two speaker cones and tape door.
    d.line((14,31,12,26),fill='#bb9a83'); d.rectangle((15,28,21,32),outline=INK)
    d.rectangle((12,30,24,37),fill=INK); d.line((13,30,23,30),fill=BRASS)
    d.rectangle((13,32,23,35),fill='#aa8276')
    for x in (14,21):
        d.rectangle((x,33,x+1,34),fill=INK)
    d.line((17,32,19,32),fill='#513a48'); d.point((18,34),fill=INK)
    # Seated, facing right. Lean a little into the backswing and follow-through.
    shift = round((hand[0]-45)*.32); x = 36+shift
    d.polygon([(31,32),(38,32),(43,31),(47,34),(47,37),(44,38),(41,35),(35,37),(29,36)],fill='#433444')
    d.line([(34,32),(42,32),(45,34)], fill='#8c7280')
    d.polygon([(x-3,23),(x+2,23),(x+4,27),(39,32),(35,34),(30,33),(x-5,27)],fill='#76505b')
    d.line([(x-3,24),(x-4,27),(31,31)],fill='#ab7462'); d.line([(x,25),(x-1,31)],fill=SHADE)
    d.polygon([(x-2,18),(x+2,17),(x+3,19),(x+4,20),(x+3,21),(x+2,23),(x,24),(x-2,22)],fill='#ca9275')
    d.line([(x-2,19),(x-2,22),(x,23)],fill='#654753')
    d.polygon([(x-5,18),(x-2,16),(x-2,14),(x+1,13),(x+3,15),(x+3,16),(x+6,17),(x+4,18)],fill='#c35054')
    d.line([(x-2,15),(x,14),(x+2,15)],fill='#ffb56b')
    d.line((x-3,17,x+3,16),fill='#6dd0bd'); d.line((x-5,18,x+5,17),fill='#ed8476')
    if happy:
        d.line([(x+1,20),(x+2,19),(x+3,20)],fill=INK)
        d.line([(x,21),(x+1,22),(x+3,21)],fill=INK)
        # His other hand comes up to show off the catch.
        d.line([(x-1,25),(x+4,28),(47,24)],fill='#cf9679',width=2)
        d.line((x+9,14,x+10,11),fill='#ffda93'); d.point((x+13,15),fill='#ffda93')
    elbow = (x+3, max(25,hand[1]+2))
    d.line([(x+1,25),elbow,hand],fill=INK,width=3); d.line([(x+1,25),elbow],fill='#ab7361',width=2)
    d.line([elbow,hand],fill='#cb9478')
    # Front planking with a little sun on the gunwale and a dark keel below.
    d.polygon([(3,37),(17,39),(43,38),(60,34),(56,40),(50,44),(17,45),(9,42)],fill=INK)
    d.polygon([(5,38),(20,40),(44,39),(57,36),(52,41),(19,43),(11,41)],fill=WOOD)
    d.line([(4,37),(18,39),(43,38),(59,34)],fill=BRASS)
    d.line([(16,42),(34,42),(49,40)],fill='#5c4050')
    # The line sags at rest, trails the rod overhead, then lands with a ring.
    slack = 7 if frame < 14 or frame > 20 else -4
    mid = ((tip[0]+cork[0])/2+3, (tip[1]+cork[1])/2+slack)
    d.line(curve(tip,mid,cork),fill='#e8c49caa'); d.line(curve(hand,bend,tip),fill='#493543')
    d.line([(hand[0]-2,hand[1]+2),hand], fill='#b98b6a',width=2)
    d.point((hand[0],hand[1]+2),fill=INK)
    if not catches and 28 <= frame <= 30:
        radius = 2+2*(frame-28)
        d.line((94-radius,45,92,45),fill='#e6b18b'); d.line((96,45,94+radius,45),fill='#e6b18b')
        if frame==28: d.point((96,42),fill='#f2c497')
    d.point(cork,fill='#ffc38c'); d.point((cork[0],cork[1]+1),fill='#a65248')
    if catches and 3 <= frame <= 26:
        # The sunfish comes up on the line, rests in his hand, then clears
        # the hook and arcs back to the water independently of the bobber.
        if frame <= 18:
            fx,fy = cork
        else:
            t = (frame-18)/8
            fx,fy = round(48+24*t), round(22+22*t-10*sin(pi*t))
        d.polygon([(fx+8,fy+2),(fx+14,fy),(fx+13,fy+3),(fx+14,fy+6),(fx+8,fy+4)],fill='#dc986c')
        d.polygon([(fx,fy+2),(fx+3,fy),(fx+5,fy-2),(fx+7,fy),(fx+10,fy+2),(fx+9,fy+4),(fx+5,fy+6),(fx+1,fy+4)],fill='#417675')
        d.line([(fx+2,fy+3),(fx+5,fy+4),(fx+8,fy+3)],fill='#a7cfab')
        d.point((fx+2,fy+1),fill='#ffe6b5'); d.point((fx+3,fy+2),fill=INK)
    if catches and 26 <= frame <= 30:
        r = 2*(frame-25)
        d.line((74-r,47,72,47),fill='#dbb099'); d.line((76,47,74+r,47),fill='#dbb099')
        if frame <= 27:
            d.point((70,42),fill='#ffdbab'); d.point((77,43),fill='#ffdbab')
    return cel


sheet = Image.new('RGBA',(W*FRAMES,H*2))
for row in range(2):
    for i in range(FRAMES): sheet.paste(paint(i, catches=bool(row)),(W*i,H*row))
sheet.save(OUT/'skiff.png',optimize=True)

# Hand-pixelled eighth notes, not a platform-dependent emoji or an audio player.
note = Image.new('RGBA',(9,8)); d = ImageDraw.Draw(note)
d.line([(2,6),(2,2),(7,1),(7,5)],fill='#ffd3a0'); d.line([(3,3),(7,2)],fill=BRASS)
d.rectangle((0,6,2,7),fill='#ffd3a0'); d.rectangle((5,5,7,6),fill=BRASS)
note.save(OUT/'music.png',optimize=True)
