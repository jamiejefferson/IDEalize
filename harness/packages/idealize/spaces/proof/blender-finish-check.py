# Usage: Blender -b --factory-startup --python-exit-code 1 --python blender-finish-check.py -- <sketch.glb> <finish put back at the sketch's size .glb> <out folder>
"""Checks that a finish keeps its sketch's outline: both are drawn as flat silhouettes
from the front, the side, the back and three-quarters above, with one camera, and the
two outlines must cover the same pixels (stage 5, done-when)."""
import sys, math
from pathlib import Path
import bpy
import numpy as np
from mathutils import Vector
sketch, finish, out = sys.argv[-3], sys.argv[-2], Path(sys.argv[-1])
out.mkdir(parents=True, exist_ok=True)
fails = []
def check(claim, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + claim, detail)
    if not ok: fails.append(claim)
def load(path):
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.gltf(filepath=path)
    meshes = [o for o in bpy.context.scene.objects if o.type == 'MESH']
    pts = [o.matrix_world @ Vector(c) for o in meshes for c in o.bound_box]
    return Vector([min(p[i] for p in pts) for i in range(3)]), Vector([max(p[i] for p in pts) for i in range(3)])
def silhouettes(path, tag, box=None):
    low, high = load(path)
    box = box or (low, high)
    centre = (box[0] + box[1]) / 2
    radius = (box[1] - box[0]).length / 2
    scene = bpy.context.scene
    scene.render.engine = 'BLENDER_WORKBENCH'
    scene.display.shading.light = 'FLAT'
    scene.display.shading.color_type = 'SINGLE'
    scene.display.shading.single_color = (1, 1, 1)
    scene.render.film_transparent = True
    scene.render.resolution_x = scene.render.resolution_y = 400
    cam = bpy.data.objects.new('cam', bpy.data.cameras.new('cam'))
    scene.collection.objects.link(cam)
    scene.camera = cam
    cam.data.type = 'ORTHO'
    cam.data.ortho_scale = radius * 2.2
    masks = []
    for name, (yaw, pitch) in {'front': (0, 0), 'side': (90, 0), 'back': (180, 0), 'above': (35, 30)}.items():
        direction = Vector((math.sin(math.radians(yaw)) * math.cos(math.radians(pitch)), -math.cos(math.radians(yaw)) * math.cos(math.radians(pitch)), math.sin(math.radians(pitch))))
        cam.location = centre + direction * radius * 4
        cam.rotation_euler = (centre - cam.location).to_track_quat('-Z', 'Y').to_euler()
        scene.render.filepath = str(out / f'{tag}-{name}.png')
        bpy.ops.render.render(write_still=True)
        image = bpy.data.images.load(scene.render.filepath)
        masks.append((name, np.array(image.pixels[:]).reshape(400, 400, 4)[:, :, 3] > 0.5))
    return masks, (low, high)
a, box = silhouettes(sketch, 'sketch')
b, finish_box = silhouettes(finish, 'finish', box)
check('the finish stands in the sketch\'s box', all(abs(x - y) < 0.005 for x, y in zip(list(box[0]) + list(box[1]), list(finish_box[0]) + list(finish_box[1]))), (tuple(box[0]), tuple(finish_box[0])))
for (name, one), (_, two) in zip(a, b):
    overlap = np.logical_and(one, two).sum() / max(1, np.logical_or(one, two).sum())
    check(f'the outline from the {name} matches', overlap > 0.98, round(float(overlap), 4))
print('ALL PASS' if not fails else f'{len(fails)} FAILED', len(fails))
sys.exit(1 if fails else 0)
