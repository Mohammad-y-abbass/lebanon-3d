"""Facade kit: windows, balcony doors, roller shutters, sills, grilles, balcony railings, AC units,
awnings. docs/BLENDER.md "Facade kit".

Each piece is modelled once at real-world size and instanced by the viewer (src/kit.js). Source of truth is public/models/kit/kit.blend:

  pnpm kit            build kit.blend if it doesn't exist (or add the pieces it lacks), then export
                      (keeps your hand edits)
  pnpm kit --rebuild  regenerate kit.blend from this script (overwrites hand edits), then export
  pnpm kit --render   also render a contact sheet of every piece (public/models/kit/sheet/*.png)

Editing by hand: open kit.blend, edit an object (keep its name, origin and material slot names), save,
run `pnpm kit`. Module space: X along the wall (centred), Z up from the bottom of the opening, Y into
the wall (Y = 0 is the wall's outer face, so the front of the facade faces -Y, Blender's front view).
Material slot names decide how the viewer shades a face: see MATERIALS.
"""

import bpy
import bmesh
import json
import math
import os
import sys
import time

import numpy as np

OUT_DIR = os.path.join("public", "models", "kit")
BLEND = os.path.join(OUT_DIR, "kit.blend")

# Opening sizes the pieces are modelled for. The viewer scales X/Z a little to fit each opening.
WIN_W, WIN_H = 1.4, 1.35
DOOR_W, DOOR_H = 1.8, 2.2
REVEAL = 0.22  # depth of the wall opening (the wall opening the pieces were modelled for)

# Material slot name -> id in the export (the viewer's kit shader switches on it).
MATERIALS = {
    "frame": (0, (0.85, 0.85, 0.83)),    # aluminium profile (colour varies per building in the viewer)
    "glass": (1, (0.05, 0.06, 0.07)),
    "sill": (2, (0.78, 0.74, 0.66)),     # marble / stone
    "shutter": (3, (0.80, 0.78, 0.72)),  # aluminium roller shutter slats
    "metal": (4, (0.12, 0.12, 0.12)),    # painted steel: grilles, brackets
    "railing": (5, (0.85, 0.85, 0.83)),  # balcony railing (colour per building in the viewer)
    "plastic": (6, (0.86, 0.85, 0.80)),  # AC unit casing
    "dark": (7, (0.08, 0.08, 0.08)),     # fan opening, vents
    "fabric": (8, (0.70, 0.45, 0.30)),   # awnings (stripes and colours from the viewer)
    "paint": (9, (0.70, 0.70, 0.72)),    # car body (colour per car in the viewer)
    "lamp": (10, (0.85, 0.85, 0.80)),    # headlights
    "taillight": (11, (0.55, 0.05, 0.04)),
}
FORMAT_VERSION = 2


# ---------------------------------------------------------------- modelling helpers

def material(name):
    mat = bpy.data.materials.get(name)
    if mat is None:
        mat = bpy.data.materials.new(name)
        mat.diffuse_color = (*MATERIALS[name][1], 1.0)
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        bsdf.inputs["Base Color"].default_value = (*MATERIALS[name][1], 1.0)
        bsdf.inputs["Roughness"].default_value = {"glass": 0.05, "frame": 0.35, "metal": 0.5}.get(name, 0.7)
        if name in ("frame",):
            bsdf.inputs["Metallic"].default_value = 0.6
    return mat


class Piece:
    """Collects boxes into one bmesh with per-face material slots."""

    def __init__(self, name):
        self.name = name
        self.bm = bmesh.new()
        self.slots = []

    def slot(self, mat):
        if mat not in self.slots:
            self.slots.append(mat)
        return self.slots.index(mat)

    def box(self, x0, x1, y0, y1, z0, z1, mat, skip=()):
        """Axis-aligned box. skip: faces to leave out ('back' = +Y side against the wall, 'bottom', ...)."""
        bm = self.bm
        v = [bm.verts.new(p) for p in [
            (x0, y0, z0), (x1, y0, z0), (x1, y1, z0), (x0, y1, z0),
            (x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1)]]
        faces = {
            "bottom": (v[0], v[3], v[2], v[1]), "top": (v[4], v[5], v[6], v[7]),
            "front": (v[0], v[1], v[5], v[4]), "back": (v[2], v[3], v[7], v[6]),
            "left": (v[3], v[0], v[4], v[7]), "right": (v[1], v[2], v[6], v[5]),
        }
        idx = self.slot(mat)
        for k, f in faces.items():
            if k in skip:
                continue
            face = bm.faces.new(f)
            face.material_index = idx

    def frame(self, x0, x1, z0, z1, w, y0, y1, mat):
        """Rectangular frame of bars w wide, from depth y0 to y1."""
        self.box(x0, x1, y0, y1, z0, z0 + w, mat)
        self.box(x0, x1, y0, y1, z1 - w, z1, mat)
        self.box(x0, x0 + w, y0, y1, z0 + w, z1 - w, mat)
        self.box(x1 - w, x1, y0, y1, z0 + w, z1 - w, mat)

    def poly(self, pts, mat, both=False):
        """Any planar polygon (module space points, counter-clockwise seen from its front)."""
        bm = self.bm
        f = bm.faces.new([bm.verts.new(p) for p in pts])
        f.material_index = self.slot(mat)
        if both:
            g = bm.faces.new([bm.verts.new(p) for p in reversed(pts)])
            g.material_index = f.material_index

    def pane(self, x0, x1, z0, z1, y, mat):
        """Single quad facing -Y (outwards)."""
        bm = self.bm
        f = bm.faces.new([bm.verts.new(p) for p in [(x0, y, z0), (x1, y, z0), (x1, y, z1), (x0, y, z1)]])
        f.material_index = self.slot(mat)

    def finish(self, bevel=0.004):
        mesh = bpy.data.meshes.new(self.name)
        bmesh.ops.remove_doubles(self.bm, verts=self.bm.verts, dist=1e-5)
        self.bm.to_mesh(mesh)
        self.bm.free()
        for m in self.slots:
            mesh.materials.append(material(m))
        obj = bpy.data.objects.new(self.name, mesh)
        bpy.context.scene.collection.objects.link(obj)
        if bevel:
            mod = obj.modifiers.new("bevel", "BEVEL")
            mod.width = bevel
            mod.segments = 1  # one chamfer catches the light; more costs triangles x thousands of windows
            mod.limit_method = "ANGLE"
            mod.angle_limit = math.radians(40)
            mod.harden_normals = True
        return obj


# ---------------------------------------------------------------- the pieces

def sliding_unit(p, W, H, sill_depth=0.05, threshold=False):
    """Aluminium sliding window / door in a W x H opening: outer frame, two sashes on separate tracks,
    glass, shutter guide rails, and a stone sill (or a flat threshold for doors)."""
    fw = 0.05            # outer frame profile width
    y0, y1 = 0.08, 0.14  # outer frame depth range (set back from the wall face)
    p.frame(-W / 2, W / 2, 0.0, H, fw, y0, y1, "frame")
    # two sashes overlapping at the middle, on two tracks
    sw = 0.045
    x_in0, x_in1 = -W / 2 + fw, W / 2 - fw
    z_in0, z_in1 = fw, H - fw
    mid = 0.0
    p.frame(x_in0, mid + 0.03, z_in0, z_in1, sw, 0.088, 0.108, "frame")  # outer track
    p.frame(mid - 0.03, x_in1, z_in0, z_in1, sw, 0.112, 0.132, "frame")  # inner track
    p.pane(x_in0 + sw, mid + 0.03 - sw, z_in0 + sw, z_in1 - sw, 0.098, "glass")
    p.pane(mid - 0.03 + sw, x_in1 - sw, z_in0 + sw, z_in1 - sw, 0.122, "glass")
    # roller-shutter guide rails, just inside the wall face
    for sx in (-1, 1):
        x = sx * (W / 2 - 0.0175)
        p.box(x - 0.0175, x + 0.0175, 0.015, 0.055, 0.0, H, "frame", skip=("back",))
    if threshold:
        p.box(-W / 2, W / 2, -0.02, REVEAL, -0.02, 0.0, "sill", skip=("bottom",))
    else:
        # stone sill: sticks out past the wall face, a little wider than the opening
        p.box(-W / 2 - 0.05, W / 2 + 0.05, -sill_depth, REVEAL, -0.035, 0.0, "sill")


def shutter_panel(p, W, H, frac):
    """Lowered roller shutter covering the bottom `frac` of the opening (slats come from the shader)."""
    z0 = H * (1.0 - frac)
    p.pane(-W / 2 + 0.035, W / 2 - 0.035, max(z0, 0.0), H, 0.035, "shutter")
    # bottom bar of the shutter
    p.box(-W / 2 + 0.035, W / 2 - 0.035, 0.028, 0.045, z0, z0 + 0.03, "shutter", skip=("back",))


def grille(p, W, H):
    """Security bars in front of a window (common on low floors)."""
    y0, y1 = -0.05, -0.035
    n = max(3, int(W / 0.12))
    for i in range(n + 1):
        x = -W / 2 + 0.03 + (W - 0.06) * i / n
        p.box(x - 0.007, x + 0.007, y0, y1, 0.0, H, "metal")
    for z in (0.05, H / 2, H - 0.05):
        p.box(-W / 2, W / 2, y0 - 0.004, y1 + 0.004, z - 0.015, z + 0.015, "metal")
    # mounting tabs into the reveal
    for sx in (-1, 1):
        for z in (0.1, H - 0.1):
            p.box(sx * W / 2 - 0.02, sx * W / 2 + 0.02, y1, 0.03, z - 0.01, z + 0.01, "metal")


RAIL_W, RAIL_H = 1.0, 1.0      # one railing segment; the bake tiles them along balcony edges
AC_W, AC_H = 0.8, 0.6           # outdoor split unit incl. its wall brackets
AWN_W, AWN_H = 1.0, 0.9         # window awning (scaled to the window width)
BAWN_W, BAWN_H = 3.0, 1.6       # balcony drop awning (scaled to the balcony and drop)


def railing(p, W, H, n=9):
    """One segment of a steel balcony railing standing on a low curb; Y = 0 is the balcony's outer edge.
    Only the post at -X: segments are placed end to end, so the next one supplies the post at +X."""
    p.box(-W / 2, W / 2, 0.01, 0.06, H - 0.05, H, "railing")                    # handrail
    p.box(-W / 2, W / 2, 0.025, 0.045, 0.08, 0.11, "railing", skip=("bottom",))  # bottom rail
    for k in range(n):
        x = -W / 2 + (k + 0.5) * W / n
        p.box(x - 0.007, x + 0.007, 0.028, 0.042, 0.11, H - 0.05, "railing", skip=("top", "bottom"))
    p.box(-W / 2, -W / 2 + 0.04, 0.015, 0.055, 0.0, H - 0.05, "railing", skip=("top", "bottom"))


def ac_unit(p, W, H):
    """Outdoor split AC unit on two wall brackets. Origin: bottom centre on the wall face."""
    for x in (-0.28, 0.28):
        p.box(x - 0.015, x + 0.015, -0.38, 0.0, 0.0, 0.03, "metal")                  # bracket arm
        p.box(x - 0.015, x + 0.015, -0.03, 0.0, 0.03, 0.3, "metal", skip=("back",))  # bracket upright
    y0, y1 = -0.36, -0.07
    p.box(-W / 2, W / 2, y0, y1, 0.03, H - 0.02, "plastic")                       # casing
    # fan: dark disc with a cross guard and hub, on the left of the front face
    cx, cz, r = -0.09, 0.03 + (H - 0.05) / 2, 0.2
    yf = y0 - 0.004
    ring = [(cx + r * math.cos(a), yf, cz + r * math.sin(a)) for a in [i * math.tau / 16 for i in range(16)]]
    p.poly(ring[::-1], "dark")
    p.box(cx - r, cx + r, yf - 0.012, yf, cz - 0.008, cz + 0.008, "plastic", skip=("back",))
    p.box(cx - 0.008, cx + 0.008, yf - 0.012, yf, cz - r, cz + r, "plastic", skip=("back",))
    p.box(cx - 0.04, cx + 0.04, yf - 0.02, yf, cz - 0.04, cz + 0.04, "plastic", skip=("back",))
    # vents on the right of the front face
    for k in range(5):
        z = 0.12 + k * 0.08
        p.box(0.2, 0.36, yf - 0.006, yf, z, z + 0.025, "dark", skip=("back",))
    # refrigerant pipes into the wall
    p.box(0.3, 0.36, y1, 0.0, 0.12, 0.17, "plastic", skip=("back",))


def awning(p, W, H, out=0.7):
    """Fabric window awning: slope from the wall down and out, a valance, side triangles."""
    lo, val = 0.28, 0.14
    top = [(-W / 2, 0.0, H), (W / 2, 0.0, H), (W / 2, -out, lo), (-W / 2, -out, lo)]
    p.poly(top[::-1], "fabric", both=True)
    p.poly([(-W / 2, -out, lo - val), (W / 2, -out, lo - val), (W / 2, -out, lo), (-W / 2, -out, lo)], "fabric", both=True)
    for sx in (-1, 1):
        x = sx * W / 2
        tri = [(x, 0.0, H), (x, -out, lo), (x, 0.0, lo)]
        p.poly(tri if sx > 0 else tri[::-1], "fabric", both=True)
    p.box(-W / 2, W / 2, -0.04, 0.0, H - 0.04, H + 0.01, "metal", skip=("back",))  # wall rail


def balcony_awning(p, W, H):
    """Roller drop awning at a balcony front, pulled down and pushed out at the bottom.
    Origin: bottom centre; Y = 0 is the balcony's outer edge."""
    p.box(-W / 2, W / 2, -0.12, -0.02, H - 0.1, H, "fabric")                      # roller box
    p.poly([(-W / 2, -0.07, H - 0.1), (W / 2, -0.07, H - 0.1), (W / 2, -0.38, 0.04), (-W / 2, -0.38, 0.04)][::-1],
           "fabric", both=True)
    p.box(-W / 2, W / 2, -0.41, -0.35, 0.0, 0.05, "metal")                        # bottom bar
    for sx in (-1, 1):  # side arms
        x = sx * (W / 2 - 0.03)
        p.box(x - 0.012, x + 0.012, -0.38, 0.0, 0.01, 0.035, "metal")


def prism(p, profile, y0, y1, mat, side_mat=None, top_inset=0.0, top_z=None, mats=None):
    """Extrude a side profile (x, z points, counter-clockwise seen from -Y) across y0..y1.
    top_inset pulls points above top_z inward on both sides (a cabin narrower at the roof).
    mats: optional material per profile edge (edge i = point i -> i+1) for the connecting faces."""
    bm = p.bm

    def yy(z, y):
        if top_z is not None and z > top_z + 1e-6:
            return y - top_inset if y > 0 else y + top_inset
        return y
    front = [bm.verts.new((x, yy(z, y0), z)) for x, z in profile]
    back = [bm.verts.new((x, yy(z, y1), z)) for x, z in profile]
    sm = p.slot(side_mat or mat)
    f = bm.faces.new(front)            # -Y side
    f.material_index = sm
    g = bm.faces.new(list(reversed(back)))
    g.material_index = sm
    n = len(profile)
    for i in range(n):
        j = (i + 1) % n
        q = bm.faces.new([front[j], front[i], back[i], back[j]])
        q.material_index = p.slot(mats[i] if mats else mat)


def wheel(p, x, y, r=0.31, w=0.2, outer=1):
    """Tyre as a 12-sided cylinder along Y, with a hub cap on the outer side."""
    bm = p.bm
    seg = 12
    ring = lambda yv, rr: [bm.verts.new((x + rr * math.cos(a), yv, r + rr * math.sin(a))) for a in [i * math.tau / seg for i in range(seg)]]
    yo, yi = y + outer * w / 2, y - outer * w / 2
    a_, b_ = ring(yo, r), ring(yi, r)
    tyre = p.slot("dark")
    for i in range(seg):
        j = (i + 1) % seg
        q = bm.faces.new([a_[i], a_[j], b_[j], b_[i]] if outer > 0 else [a_[j], a_[i], b_[i], b_[j]])
        q.material_index = tyre
    cap = bm.faces.new(a_ if outer < 0 else list(reversed(a_)))
    cap.material_index = tyre
    hub = ring(yo + outer * 0.003, r * 0.55)
    h = bm.faces.new(hub if outer < 0 else list(reversed(hub)))
    h.material_index = p.slot("metal")


CARS = {
    # name: length, width, (lower body profile), (cabin profile), beltline z, wheelbase
    "car_sedan": (4.6, 1.78,
                  [(-2.3, 0.3), (2.3, 0.3), (2.3, 0.62), (2.15, 0.78), (0.95, 0.88), (-1.75, 0.9), (-2.25, 0.86), (-2.3, 0.62)],
                  [(-1.75, 0.9), (0.95, 0.88), (0.15, 1.42), (-1.05, 1.42)], 0.88, 2.75),
    "car_hatch": (4.0, 1.72,
                  [(-2.0, 0.32), (2.0, 0.32), (2.0, 0.64), (1.85, 0.8), (0.85, 0.9), (-1.95, 0.92), (-2.0, 0.7)],
                  [(-1.95, 0.92), (0.85, 0.9), (0.1, 1.46), (-1.75, 1.46)], 0.9, 2.5),
    "car_van": (4.8, 1.9,
                [(-2.4, 0.34), (2.4, 0.34), (2.4, 0.7), (2.25, 0.92), (1.55, 1.05), (-2.4, 1.05)],
                [(-2.4, 1.05), (1.55, 1.05), (0.95, 1.8), (-2.35, 1.8)], 1.05, 2.9),
}


def car(p, name):
    """Parked car. Module space: X along the car (front +X), Y across, Z up; origin on the ground."""
    L, W, low, cab, belt, wb = CARS[name]
    prism(p, low, -W / 2, W / 2, "paint")
    # cabin: glass all round, painted roof (the edge between the two roof points)
    roof_edge = [i for i in range(len(cab)) if abs(cab[i][1] - cab[(i + 1) % len(cab)][1]) < 1e-6 and cab[i][1] > belt + 0.2][0]
    mats = ["glass"] * len(cab)
    mats[roof_edge] = "paint"
    mats[0] = "paint"  # bottom edge (hidden)
    prism(p, cab, -W / 2 + 0.06, W / 2 - 0.06, "glass", side_mat="glass", top_inset=0.12, top_z=belt + 0.05, mats=mats)
    # roof skin over the glass sides, so the roof reads as painted from the side
    rz = max(z for _, z in cab)
    rx = sorted(x for x, z in cab if abs(z - rz) < 1e-6)
    p.box(rx[0] - 0.02, rx[1] + 0.02, -W / 2 + 0.17, W / 2 - 0.17, rz - 0.06, rz + 0.01, "paint", skip=("bottom",))
    for sx in (-1, 1):
        for sy in (-1, 1):
            wheel(p, sx * wb / 2, sy * (W / 2 - 0.12), outer=sy)
    # lights and bumpers
    fx, bx = low[1][0], low[0][0]
    for sy in (-1, 1):
        p.poly([(fx + 0.003, sy * 0.45, 0.52), (fx + 0.003, sy * 0.78, 0.52), (fx + 0.003, sy * 0.78, 0.62), (fx + 0.003, sy * 0.45, 0.62)][:: (1 if sy < 0 else -1)], "lamp", both=True)
        p.poly([(bx - 0.003, sy * 0.5, 0.6), (bx - 0.003, sy * 0.8, 0.6), (bx - 0.003, sy * 0.8, 0.72), (bx - 0.003, sy * 0.5, 0.72)][:: (1 if sy > 0 else -1)], "taillight", both=True)
    p.box(fx - 0.05, fx + 0.04, -W / 2 + 0.05, W / 2 - 0.05, 0.3, 0.44, "dark")
    p.box(bx - 0.04, bx + 0.05, -W / 2 + 0.05, W / 2 - 0.05, 0.3, 0.44, "dark")


def street_lamp(p):
    """Steel street lamp: pole, arm reaching over the road (-Y), lamp head. Origin: pole foot."""
    p.box(-0.09, 0.09, -0.09, 0.09, 0.0, 0.6, "metal", skip=("bottom",))      # base sleeve
    p.box(-0.06, 0.06, -0.06, 0.06, 0.6, 7.0, "metal", skip=("bottom",))      # pole
    p.box(-0.04, 0.04, -1.6, 0.0, 6.85, 6.95, "metal")                         # arm
    p.box(-0.04, 0.04, -0.6, -0.04, 6.6, 6.85, "metal", skip=("top",))         # brace
    p.box(-0.16, 0.16, -2.0, -1.45, 6.8, 6.98, "metal")                        # lamp housing
    p.poly([(-0.13, -1.97, 6.795), (0.13, -1.97, 6.795), (0.13, -1.48, 6.795), (-0.13, -1.48, 6.795)], "lamp", both=True)  # diffuser


# name: (builder, nominal width, nominal height)
PIECES = {
    "window": (lambda p: sliding_unit(p, WIN_W, WIN_H), WIN_W, WIN_H),
    "window_shutter_closed": (lambda p: shutter_panel(p, WIN_W, WIN_H, 1.0), WIN_W, WIN_H),
    "window_shutter_half": (lambda p: shutter_panel(p, WIN_W, WIN_H, 0.55), WIN_W, WIN_H),
    "window_grille": (lambda p: grille(p, WIN_W, WIN_H), WIN_W, WIN_H),
    "door": (lambda p: sliding_unit(p, DOOR_W, DOOR_H, threshold=True), DOOR_W, DOOR_H),
    "door_shutter_closed": (lambda p: shutter_panel(p, DOOR_W, DOOR_H, 1.0), DOOR_W, DOOR_H),
    "door_shutter_half": (lambda p: shutter_panel(p, DOOR_W, DOOR_H, 0.6), DOOR_W, DOOR_H),
    "railing": (lambda p: railing(p, RAIL_W, RAIL_H), RAIL_W, RAIL_H),
    # "<piece>.lo": hand-simplified "lo" LOD used instead of "<piece>" with modifiers off
    "railing.lo": (lambda p: railing(p, RAIL_W, RAIL_H, n=4), RAIL_W, RAIL_H),
    "ac_unit": (lambda p: ac_unit(p, AC_W, AC_H), AC_W, AC_H),
    "awning": (lambda p: awning(p, AWN_W, AWN_H), AWN_W, AWN_H),
    "balcony_awning": (lambda p: balcony_awning(p, BAWN_W, BAWN_H), BAWN_W, BAWN_H),
    # street props (placed by the viewer along roads, src/street.js), nominal = 1: no scaling
    "car_sedan": (lambda p: car(p, "car_sedan"), 1.0, 1.0),
    "car_hatch": (lambda p: car(p, "car_hatch"), 1.0, 1.0),
    "car_van": (lambda p: car(p, "car_van"), 1.0, 1.0),
    "street_lamp": (street_lamp, 1.0, 1.0),
}
# AO-bake surroundings per piece: "opening" (wall with the opening), "wall" (plain wall behind),
# "balcony" (slab under it, wall 1.25 m behind), "balcony_top" (also the slab above).
CONTEXT = {"railing": "balcony", "ac_unit": "wall", "awning": "wall", "balcony_awning": "balcony_top",
           "car_sedan": "ground", "car_hatch": "ground", "car_van": "ground", "street_lamp": "ground"}
NO_BEVEL = ("grille", "shutter", "railing", "awning")


def opening_context(W, H, kind="opening"):
    """Surroundings for the AO bake (so frames darken inside the recess, railings near the slab...)."""
    p = Piece("_context")
    m, D = 1.5, REVEAL
    if kind == "ground":
        p.box(-4, 4, -3, 3, -0.2, 0.0, "sill")
        return p.finish(bevel=0)
    if kind == "wall":
        p.box(-W / 2 - m, W / 2 + m, 0.0, 0.3, -m, H + m, "sill")
        return p.finish(bevel=0)
    if kind in ("balcony", "balcony_top"):
        back = 1.25
        p.box(-W / 2 - m, W / 2 + m, -0.12, back, -0.18, 0.0, "sill")             # slab
        p.box(-W / 2 - m, W / 2 + m, back, back + 0.3, -0.2, H + 1.2, "sill")     # wall behind
        if kind == "balcony_top":
            p.box(-W / 2 - m, W / 2 + m, -0.12, back, H, H + 0.18, "sill")        # slab above
        return p.finish(bevel=0)
    p.box(-W / 2 - m, -W / 2, 0.0, 0.3, -m, H + m, "sill")
    p.box(W / 2, W / 2 + m, 0.0, 0.3, -m, H + m, "sill")
    p.box(-W / 2, W / 2, 0.0, 0.3, -m, 0.0, "sill")
    p.box(-W / 2, W / 2, 0.0, 0.3, H, H + m, "sill")
    p.pane(-W / 2, W / 2, 0.0, H, D, "sill")  # dark back of the recess
    return p.finish(bevel=0)


# ---------------------------------------------------------------- build / load / export

def build_kit(rebuild):
    """Create kit.blend, or add the pieces it lacks (existing objects, with any hand edits, are kept)."""
    if rebuild or not os.path.exists(BLEND):
        bpy.ops.wm.read_factory_settings(use_empty=True)
    else:
        bpy.ops.wm.open_mainfile(filepath=os.path.abspath(BLEND))
    added = []
    for name, (fn, w, h) in PIECES.items():
        if name in bpy.data.objects:
            continue
        p = Piece(name)
        fn(p)
        obj = p.finish(bevel=0 if any(k in name for k in NO_BEVEL) else 0.004)
        obj["nominal"] = [w, h]
        added.append(name)
    if added:
        os.makedirs(OUT_DIR, exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=os.path.abspath(BLEND))
        print(f"[kit] added {len(added)} pieces ({', '.join(added)}) -> {BLEND}")


def bake_ao(obj, w, h, context="opening", samples=64):
    """Per-corner AO of one piece, in front of a wall with its opening."""
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.device = "CPU"
    sc.cycles.samples = samples
    sc.render.bake.target = "VERTEX_COLORS"
    if not sc.world:
        sc.world = bpy.data.worlds.new("world")
    sc.world.light_settings.distance = 0.5
    ctx = opening_context(w, h, context)
    hidden = [o for o in sc.objects if o.type == "MESH" and o not in (obj, ctx) and not o.hide_render]
    for o in hidden:  # every piece sits at the origin: keep the others out of this one's bake
        o.hide_render = True
    mesh = obj.data
    attr = mesh.color_attributes.new(name="ao", type="FLOAT_COLOR", domain="CORNER")
    mesh.color_attributes.active_color = attr
    for o in sc.objects:
        o.select_set(False)
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.bake(type="AO")
    col = np.zeros(len(mesh.loops) * 4, dtype=np.float32)
    attr.data.foreach_get("color", col)
    bpy.data.objects.remove(ctx, do_unlink=True)
    for o in hidden:
        o.hide_render = False
    return col[0::4]


def export_piece(obj, deps):
    """Evaluated mesh of one piece (current modifier state) -> AO bake -> export bytes."""
    w, h = obj.get("nominal", [WIN_W, WIN_H])
    # apply modifiers (bevel), triangulate keeping the bevel's hardened normals
    tri = obj.modifiers.new("_tri", "TRIANGULATE")
    tri.keep_custom_normals = True
    deps.update()
    mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(deps))
    obj.modifiers.remove(tri)
    tmp = bpy.data.objects.new("_bake_" + obj.name, mesh)
    bpy.context.scene.collection.objects.link(tmp)
    tmp.matrix_world = obj.matrix_world
    ao = bake_ao(tmp, w, h, CONTEXT.get(obj.name.split(".")[0], "opening"))

    n_loops = len(mesh.loops)
    loop_vi = np.zeros(n_loops, dtype=np.int32)
    mesh.loops.foreach_get("vertex_index", loop_vi)
    co = np.zeros(len(mesh.vertices) * 3, dtype=np.float32)
    mesh.vertices.foreach_get("co", co)
    co = co.reshape(-1, 3)[loop_vi]
    nrm = np.zeros(n_loops * 3, dtype=np.float32)
    mesh.corner_normals.foreach_get("vector", nrm)
    nrm = nrm.reshape(-1, 3)
    poly_mat = np.zeros(len(mesh.polygons), dtype=np.int32)
    mesh.polygons.foreach_get("material_index", poly_mat)
    loop_poly = np.repeat(np.arange(len(mesh.polygons)), 3)  # all triangles after triangulate
    slot_ids = np.array([MATERIALS[m.name.split(".")[0]][0] for m in mesh.materials], dtype=np.uint8)
    mat = slot_ids[poly_mat[loop_poly]]

    # module space (X along, Y into wall, Z up) -> viewer local (x along, y up, z out of the wall)
    pos = np.stack([co[:, 0], co[:, 2], -co[:, 1]], axis=1).astype(np.float32)
    nv = np.stack([nrm[:, 0], nrm[:, 2], -nrm[:, 1]], axis=1)
    n8 = np.zeros((n_loops, 4), dtype=np.int8)
    n8[:, :3] = np.clip(np.round(nv * 127), -127, 127)
    uv = np.stack([co[:, 0], co[:, 2]], axis=1).astype(np.float32)  # metres in the opening
    attrs = np.zeros((n_loops, 4), dtype=np.uint8)
    attrs[:, 0] = np.clip(np.round(ao * 255), 0, 255)
    attrs[:, 1] = mat
    raw = b"".join(np.ascontiguousarray(a).tobytes() for a in (pos, n8, uv, attrs))
    bpy.data.objects.remove(tmp, do_unlink=True)
    bpy.data.meshes.remove(mesh)
    return raw, {"vertices": n_loops, "triangles": n_loops // 3}


def export(render=False):
    bpy.ops.wm.open_mainfile(filepath=os.path.abspath(BLEND))
    deps = bpy.context.evaluated_depsgraph_get()
    manifest = {"version": FORMAT_VERSION, "reveal": REVEAL, "materials": {k: v[0] for k, v in MATERIALS.items()}, "pieces": {}}
    chunks, offset = [], 0
    for obj in [o for o in bpy.data.objects if o.type == "MESH" and not o.name.startswith("_") and not o.name.endswith(".lo")]:
        manifest["pieces"][obj.name] = {"nominal": list(obj.get("nominal", [WIN_W, WIN_H]))}
        # two LODs: "hi" as modelled (bevels), "lo" with modifiers off (for 30-80 m), or the
        # object "<name>.lo" if there is one
        lo_obj = bpy.data.objects.get(obj.name + ".lo")
        for lod in ("hi", "lo"):
            src = lo_obj if (lod == "lo" and lo_obj) else obj
            for mod in src.modifiers:
                mod.show_viewport = lod == "hi"
            raw, info = export_piece(src, deps)
            chunks.append(raw)
            manifest["pieces"][obj.name][lod] = {"offset": offset, **info}
            offset += len(raw)
            print(f"[kit] {obj.name} {lod}: {info['triangles']} triangles")
        for mod in obj.modifiers:
            mod.show_viewport = True

    with open(os.path.join(OUT_DIR, "kit.bin"), "wb") as f:
        f.write(b"".join(chunks))
    manifest["generatedAt"] = time.strftime("%Y-%m-%dT%H:%M:%S")
    with open(os.path.join(OUT_DIR, "kit.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    print(f"[kit] exported {len(manifest['pieces'])} pieces, {offset / 1e3:.0f} kB -> {OUT_DIR}/kit.bin")
    if render:
        render_sheet(list(manifest["pieces"]))


def render_sheet(names):
    """One Cycles render per piece in a wall with its opening, 3/4 view from outside."""
    sheet = os.path.join(OUT_DIR, "sheet")
    os.makedirs(sheet, exist_ok=True)
    sc = bpy.context.scene
    sc.render.engine = "CYCLES"
    sc.cycles.samples = 48
    sc.render.resolution_x, sc.render.resolution_y = 480, 480
    sc.render.film_transparent = False
    sc.view_settings.view_transform = "AgX"
    w = sc.world or bpy.data.worlds.new("world")
    sc.world = w
    w.use_nodes = True
    w.node_tree.nodes["Background"].inputs["Color"].default_value = (0.55, 0.62, 0.72, 1)
    sun_data = bpy.data.lights.new("sun", "SUN")
    sun_data.energy = 3.0
    sun = bpy.data.objects.new("sun", sun_data)
    sc.collection.objects.link(sun)
    sun.rotation_euler = (math.radians(50), 0, math.radians(-35))
    cam_data = bpy.data.cameras.new("cam")
    cam = bpy.data.objects.new("cam", cam_data)
    sc.collection.objects.link(cam)
    sc.camera = cam
    wall_mat = bpy.data.materials.new("wall")
    wall_mat.diffuse_color = (0.75, 0.68, 0.58, 1)
    wall_mat.use_nodes = True
    wall_mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.62, 0.52, 0.40, 1)
    for o in bpy.data.objects:
        if o.type == "MESH":
            o.hide_render = True
    for name in names:
        obj = bpy.data.objects[name]
        w_, h_ = obj.get("nominal", [WIN_W, WIN_H])
        ctx = opening_context(w_, h_, CONTEXT.get(name, "opening"))
        ctx.data.materials.clear()
        ctx.data.materials.append(wall_mat)
        shown = [obj]
        if name.endswith("shutter_closed") or name.endswith("shutter_half") or name.endswith("grille"):
            base = bpy.data.objects["door" if name.startswith("door") else "window"]
            shown.append(base)
        for o in shown:
            o.hide_render = False
        cam.location = (1.1 + w_ * 0.4, -2.6 - h_ * 0.6, h_ * 0.75)
        target = (0.0, 0.1, h_ * 0.5)
        if name.startswith("car_"):
            cam.location, target = (4.2, -5.2, 2.4), (0.0, 0.0, 0.7)
        if name == "street_lamp":
            cam.location, target = (6.0, -9.0, 4.0), (0.0, -0.8, 3.5)
        d = [target[i] - cam.location[i] for i in range(3)]
        cam.rotation_euler = (math.atan2(math.hypot(d[0], d[1]), -d[2]), 0, math.atan2(d[1], d[0]) - math.pi / 2)
        sc.render.filepath = os.path.abspath(os.path.join(sheet, f"{name}.png"))
        bpy.ops.render.render(write_still=True)
        for o in shown:
            o.hide_render = True
        bpy.data.objects.remove(ctx, do_unlink=True)
        print(f"[kit] rendered {name}")


def main():
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    build_kit("--rebuild" in argv)
    export(render="--render" in argv)


if __name__ == "__main__":
    main()
