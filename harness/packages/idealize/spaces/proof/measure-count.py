"""Count, in Blender itself, what a saved version should draw: triangles of every
mesh after its modifiers, and one draw call per material a mesh uses, for the
scene the version was exported from. measure-check.mts compares this with the
count read from the version's GLB.

Usage: Blender -b <version>/Scene.blend --factory-startup --python-exit-code 1 --python measure-count.py -- <out.json>
"""
import json
import sys

import bpy

out = sys.argv[sys.argv.index('--') + 1]
scene = bpy.context.scene
graph = bpy.context.evaluated_depsgraph_get()
triangles = 0
draws = 0
pictures = set()
for obj in scene.objects:
    if obj.type != 'MESH':
        continue
    mesh = obj.evaluated_get(graph).to_mesh()
    mesh.calc_loop_triangles()
    triangles += len(mesh.loop_triangles)
    used = {poly.material_index for poly in mesh.polygons}
    draws += max(1, len(used)) if len(mesh.polygons) else 0
    for index in used:
        slot = obj.material_slots[index].material if index < len(obj.material_slots) else None
        for node in (slot.node_tree.nodes if slot and slot.node_tree else []):
            if node.type == 'TEX_IMAGE' and node.image:
                pictures.add((node.image.name, node.image.size[0], node.image.size[1]))
    obj.evaluated_get(graph).to_mesh_clear()
json.dump(dict(scene=scene.name, triangles=triangles, drawCalls=draws,
               pictures=sorted([list(p) for p in pictures])), open(out, 'w'))
