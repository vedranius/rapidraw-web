# RapidRAW Web studio: renders one light or text element for a photo in Blender, without a window.
# Run by apps.mjs as:  blender -b --factory-startup -P blender_scene.py -- job.json
# job.json: {"kind": "beams" | "embers" | "title", "width", "height", "output": "x.png", "params": {...}, "device": "auto" | "cpu"}
#   beams   stage spotlights in haze, on black (blend it with Screen)
#   embers  glowing sparks with depth of field, on black (Screen)
#   title   3D lettering (chrome, gold, neon, fire), transparent background
# Positions are fractions of the photo: x 0..1 from the left, y 0..1 from the top.
import json
import math
import random
import sys

import bpy
from mathutils import Vector

job = json.load(open(sys.argv[sys.argv.index("--") + 1], encoding="utf-8"))
P = job.get("params") or {}
W, H = int(job["width"]), int(job["height"])
ASPECT = H / W
rng = random.Random(P.get("seed", 1))

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.render.resolution_x, scene.render.resolution_y = W, H
scene.render.resolution_percentage = 100
scene.render.filepath = job["output"]
scene.render.image_settings.file_format = "PNG"
scene.render.image_settings.color_depth = "16"
scene.view_settings.view_transform = "Standard"
scene.cycles.use_denoising = True
scene.cycles.seed = P.get("seed", 1)


def use_gpu():
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        for kind in ("OPTIX", "CUDA", "HIP", "METAL", "ONEAPI"):
            try:
                prefs.compute_device_type = kind
            except TypeError:
                continue
            prefs.get_devices()
            devices = [d for d in prefs.devices if d.type == kind]
            if devices:
                for d in prefs.devices:
                    d.use = d.type == kind
                scene.cycles.device = "GPU"
                return kind
    except Exception as e:  # noqa: BLE001 - the CPU always works
        print("GPU not used:", e)
    return None


device = (use_gpu() if job.get("device") != "cpu" else None) or "CPU"


def srgb(hexcolor):
    h = hexcolor.lstrip("#")
    out = []
    for i in (0, 2, 4):
        c = int(h[i:i + 2], 16) / 255
        out.append(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4)
    return tuple(out)


def world(color, strength):
    w = bpy.data.worlds.new("World")
    scene.world = w
    w.use_nodes = True
    bg = w.node_tree.nodes.get("Background") or w.node_tree.nodes.new("ShaderNodeBackground")
    bg.inputs[0].default_value = (*color, 1)
    bg.inputs[1].default_value = strength
    return w


def emission(name, color, strength):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    n = m.node_tree.nodes
    n.clear()
    e = n.new("ShaderNodeEmission")
    e.inputs[0].default_value = (*color, 1)
    e.inputs[1].default_value = strength
    o = n.new("ShaderNodeOutputMaterial")
    m.node_tree.links.new(e.outputs[0], o.inputs[0])
    return m


# The frame is 10 units wide at y = 0; the camera looks along +Y from y = -20.
FRAME = 10.0
DIST = 20.0


def camera():
    cam = bpy.data.cameras.new("Cam")
    ob = bpy.data.objects.new("Cam", cam)
    scene.collection.objects.link(ob)
    ob.location = (0, -DIST, 0)
    ob.rotation_euler = (math.pi / 2, 0, 0)
    cam.sensor_fit = "HORIZONTAL"
    cam.sensor_width = 36
    cam.lens = 36 * DIST / FRAME
    cam.clip_end = 500
    scene.camera = ob
    return ob


def at(x, y, depth=0.0):
    """Point of the photo (fractions) at a depth behind the picture plane."""
    s = (DIST + depth) / DIST
    return Vector(((x - 0.5) * FRAME * s, depth, (0.5 - y) * FRAME * ASPECT * s))


def aim(ob, target):
    ob.rotation_euler = (target - ob.location).to_track_quat("-Z", "Y").to_euler()


def beams():
    world((0, 0, 0), 0)
    camera()
    colors = [srgb(c) for c in P.get("colors", ["#ffb066", "#38c6ff"])]
    n = int(P.get("count", 8))
    fx, fy = P.get("focus", [0.5, 0.45])
    spread = P.get("spread", 0.8)
    power = P.get("power", 1.0)
    # haze: thin smoke with slow clouds in it, so that the beams have body
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 3, 0))
    box = bpy.context.object
    box.scale = (FRAME * 2.2, 7, FRAME * ASPECT * 2.2)
    m = bpy.data.materials.new("Haze")
    m.use_nodes = True
    t = m.node_tree
    t.nodes.clear()
    vol = t.nodes.new("ShaderNodeVolumeScatter")
    vol.inputs["Anisotropy"].default_value = 0.35
    noise = t.nodes.new("ShaderNodeTexNoise")
    noise.inputs["Scale"].default_value = P.get("smokeScale", 2.2)
    noise.inputs["Detail"].default_value = 4
    noise.inputs["Distortion"].default_value = 0.6
    ramp = t.nodes.new("ShaderNodeMapRange")
    ramp.inputs["From Min"].default_value = 0.3
    ramp.inputs["From Max"].default_value = 0.75
    haze = P.get("haze", 1.0)
    ramp.inputs["To Min"].default_value = 0.02 * haze
    ramp.inputs["To Max"].default_value = 0.09 * haze
    coord = t.nodes.new("ShaderNodeTexCoord")
    shift = t.nodes.new("ShaderNodeVectorMath")
    shift.inputs[1].default_value = (rng.uniform(0, 50), rng.uniform(0, 50), rng.uniform(0, 50))
    out = t.nodes.new("ShaderNodeOutputMaterial")
    geo = t.nodes.new("ShaderNodeNewGeometry")
    scale = t.nodes.new("ShaderNodeVectorMath")
    scale.operation = "SCALE"
    scale.inputs["Scale"].default_value = 0.35
    t.links.new(geo.outputs["Position"], scale.inputs[0])
    t.links.new(scale.outputs[0], shift.inputs[0])
    t.links.new(shift.outputs[0], noise.inputs["Vector"])
    t.links.new(noise.outputs[0], ramp.inputs["Value"])
    t.links.new(ramp.outputs[0], vol.inputs["Density"])
    t.links.new(vol.outputs[0], out.inputs["Volume"])
    t.nodes.remove(coord)
    box.data.materials.append(m)
    for i in range(n):
        u = 0.5 if n == 1 else i / (n - 1)
        x = 0.5 + (u - 0.5) * spread * 1.25 + rng.uniform(-0.03, 0.03)
        light = bpy.data.lights.new(f"Beam{i}", "SPOT")
        light.color = colors[i % len(colors)]
        light.energy = 60000 * power * rng.uniform(0.75, 1.25)
        light.spot_size = math.radians(P.get("angle", 6) * rng.choice([0.55, 0.9, 1.5]))
        light.spot_blend = 0.35
        light.shadow_soft_size = 0.02
        ob = bpy.data.objects.new(f"Beam{i}", light)
        scene.collection.objects.link(ob)
        ob.location = at(x, -0.12, 3.5 + rng.uniform(-1, 1))
        # most beams open to the sides, every third one crosses the others
        side = 1 if i % 3 else -0.7
        tx = fx + (u - 0.5) * P.get("fan", 2.3) * side + rng.uniform(-0.08, 0.08)
        aim(ob, at(tx, max(0.95, fy + 0.6), 3.0 + rng.uniform(-1.2, 1.2)))
    scene.cycles.samples = P.get("samples", 48)
    scene.cycles.volume_bounces = 0
    scene.cycles.max_bounces = 1


def embers():
    world((0, 0, 0), 0)
    cam = camera()
    cam.data.dof.use_dof = True
    cam.data.dof.focus_distance = DIST
    cam.data.dof.aperture_fstop = P.get("fstop", 0.3)
    colors = [srgb(c) for c in P.get("colors", ["#ff7a1a", "#ffb347", "#ff4d0d"])]
    mats = [emission(f"Ember{i}", c, P.get("power", 1.0) * 14) for i, c in enumerate(colors)]
    meshes = []
    for m in mats:
        bpy.ops.mesh.primitive_ico_sphere_add(subdivisions=1, radius=1)
        source = bpy.context.object
        source.data.materials.append(m)
        meshes.append(source.data)
        bpy.data.objects.remove(source)
    count = int(P.get("count", 900))
    fx = P.get("focus", [0.5, 0.5])[0]
    for i in range(count):
        depth = rng.uniform(-7, 8)
        # denser at the bottom and the sides, where the pyro would stand
        y = rng.random() ** 0.6
        x = rng.random()
        if abs(x - fx) < 0.12 and y < 0.55 and rng.random() < 0.6:
            x = fx + math.copysign(rng.uniform(0.15, 0.5), x - fx)
        p = at(x, y, depth)
        r = 0.009 * rng.lognormvariate(0, 0.5) * P.get("size", 1.0)
        ob = bpy.data.objects.new("Ember", meshes[i % len(meshes)])
        scene.collection.objects.link(ob)
        ob.location = p
        streak = rng.choice([1, 2, 4, 7, 11]) * P.get("streak", 1.0)
        # a fast spark is a long, thin trail, not a thick stick
        thin = r / max(1.0, streak) ** 0.5
        ob.scale = (thin, thin, r * max(1.0, streak))
        ob.rotation_euler = (0, rng.gauss(P.get("wind", 0.35), 0.35), 0)
    scene.cycles.samples = P.get("samples", 64)
    scene.cycles.max_bounces = 0


def title():
    scene.render.film_transparent = True
    camera()
    style = P.get("style", "chrome")
    a, b = (P.get("colors", []) + ["#ff7a2a", "#27c7ff"])[:2]
    ca, cb = srgb(a), srgb(b)
    lines = [t for t in str(P.get("text", "LIVE")).split("\n") if t.strip()]
    font = None
    if P.get("font"):
        font = bpy.data.fonts.load(P["font"])
    m = bpy.data.materials.new("Title")
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get("Principled BSDF")
    neon = style == "neon"
    if style in ("chrome", "gold", "fire"):
        base = {"chrome": (0.85, 0.87, 0.9), "gold": (1.0, 0.62, 0.2), "fire": (1.0, 0.45, 0.2)}[style]
        bsdf.inputs["Base Color"].default_value = (*base, 1)
        bsdf.inputs["Metallic"].default_value = 1
        bsdf.inputs["Roughness"].default_value = 0.2
    if style == "fire":
        bsdf.inputs["Emission Color"].default_value = (*ca, 1)
        bsdf.inputs["Emission Strength"].default_value = 0.6
    if neon:
        m = emission("Neon", ca, 6)
    y = 0.0
    group = []
    for text in lines:
        curve = bpy.data.curves.new("Title", "FONT")
        curve.body = text
        curve.align_x = "CENTER"
        curve.align_y = "CENTER"
        curve.space_character = P.get("tracking", 1.08)
        if font:
            curve.font = font
        if neon:
            curve.fill_mode = "NONE"
            curve.bevel_depth = 0.012
        else:
            curve.extrude = 0.09
            curve.bevel_depth = 0.022
            curve.bevel_resolution = 3
            curve.offset = P.get("bold", 0.018)
        curve.materials.append(m)
        ob = bpy.data.objects.new("Title", curve)
        scene.collection.objects.link(ob)
        ob.rotation_euler = (math.pi / 2, 0, 0)
        bpy.context.view_layer.update()
        width = max(0.01, ob.dimensions.x)
        k = P.get("fit", 0.92) * FRAME / width
        k = min(k, P.get("maxHeight", 0.42) * FRAME * ASPECT / max(0.01, ob.dimensions.y) / len(lines))
        ob.scale = (k, k, k)
        h = ob.dimensions.y * k
        group.append((ob, h))
    bpy.context.view_layer.update()
    total = sum(h for _, h in group) * 1.12
    cx, cy = P.get("center", [0.5, 0.35])
    c = at(cx, cy)
    top = c.z + total / 2
    for ob, h in group:
        ob.location = (c.x, 0, top - h * 0.56)
        top -= h * 1.12
    tilt = math.radians(P.get("tilt", 0))
    for ob, _ in group:
        ob.rotation_euler = (math.pi / 2 - math.radians(P.get("lean", 4)), tilt, 0)
    world((0.05, 0.055, 0.075), 1)
    # two coloured strips and a soft top light: what chrome needs to look like chrome
    for loc, color, energy, size in (((-9, -9, 2), ca, 1400, 5), ((9, -9, 1), cb, 1400, 5), ((0, -12, 6), (1, 1, 1), 85, 6), ((0, -6, -8), ca, 350, 8)):
        l = bpy.data.lights.new("Strip", "AREA")
        l.color, l.energy, l.size = color, energy, size
        ob = bpy.data.objects.new("Strip", l)
        scene.collection.objects.link(ob)
        ob.location = (loc[0], loc[1], c.z + loc[2] - 2.4)  # the letters look the same at the top and at the bottom
        aim(ob, Vector((c.x, 0, c.z)))
    scene.cycles.samples = P.get("samples", 48)
    scene.cycles.max_bounces = 4


{"beams": beams, "embers": embers, "title": title}[job["kind"]]()
bpy.ops.render.render(write_still=True)
print("RR_STUDIO_DEVICE", device)
