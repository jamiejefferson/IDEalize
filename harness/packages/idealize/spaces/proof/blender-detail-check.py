# Usage: Blender -b --factory-startup --python-exit-code 1 --python blender-detail-check.py -- <spaces/assets/blender.py> <surface folder> <light.hdr> <empty folder>
"""Runs blender.py's own run() in a background Blender and checks stage 6: surfaces, light and stages.
The surface folder holds a Poly Haven surface at 1K as colour.jpg, rough.jpg and normal.jpg."""
import ast, sys, json, hashlib, struct
from pathlib import Path
import bpy
args = sys.argv[sys.argv.index('--') + 1:]
src = Path(args[0]).read_text()
tree = ast.parse(src)
keep = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom, ast.FunctionDef)) or
        (isinstance(n, ast.Assign) and not any(isinstance(t, ast.Name) and t.id in ('root', 'working') for t in n.targets))]
ns = {'__name__': 'check'}
exec(compile(ast.Module(keep, []), 'blender.py', 'exec'), ns)
folder, hdr, out = Path(args[1]), Path(args[2]), Path(args[3])
out.mkdir(parents=True, exist_ok=True)
ns['root'] = out
ns['working'] = out / 'Scene.blend'
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.render.fps = 24
fails = []


def check(claim, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + claim, detail if not ok else '')
    if not ok:
        fails.append(claim)


def run(**req): return ns['run'](req)
def latest(): return json.loads((out / 'latest.json').read_text())


def state(scene):
    """Every solid part by its own name: its world vertices and what it is made of."""
    bpy.context.view_layer.update()
    h = {}
    for o in scene.objects:
        if o.type != 'MESH':
            continue
        mat = o.data.materials[0] if o.data.materials else None
        images = sorted(n.image.name for n in mat.node_tree.nodes if n.type == 'TEX_IMAGE' and n.image) if mat and mat.use_nodes else []
        colour = tuple(round(v, 4) for v in mat.diffuse_color) if mat else None
        h[o.get('idealize_name', o.name)] = (hashlib.sha1(repr([tuple(round(c, 5) for c in (o.matrix_world @ v.co)) for v in o.data.vertices]).encode()).hexdigest(),
                                             colour if not images else None, tuple(images), o.get('idealize_surface'))
    return h, scene.get('idealize_light')


def glb(version):
    data = (out / version / 'Scene.glb').read_bytes()
    n = struct.unpack_from('<I', data, 12)[0]
    return json.loads(data[20:20 + n])


def textured(doc):
    """The parts in a preview whose surface is a picture."""
    names = set()
    for node in doc.get('nodes', []):
        if 'mesh' not in node:
            continue
        for prim in doc['meshes'][node['mesh']]['primitives']:
            mat = doc['materials'][prim['material']] if 'material' in prim else {}
            if 'baseColorTexture' in mat.get('pbrMetallicRoughness', {}):
                names.add(node['name'])
    return names


wood = dict(id='wood_floor_worn', name='Wood Floor Worn', size=[2, 2],
            files=dict(colour=str(folder / 'colour.jpg'), rough=str(folder / 'rough.jpg'), normal=str(folder / 'normal.jpg')))
sky = dict(id='spruit_sunrise', name='Sunrise', file=str(hdr))
cabin = [dict(name='Plot', shape='box', at=[0, 0, -.1], size=[14, 10, .2], colour='#8fae8b'),
         dict(name='Floor', shape='box', at=[0, 0, .05], size=[8, 5, .1], colour='#d9cfc2'),
         dict(name='Walls', shape='box', at=[0, 0, 1.4], size=[8, 5, 2.8], colour='#e9e4dc'),
         dict(name='Roof', shape='cone', at=[0, 0, 3.4], size=[9, 6, 1.2], colour='#b8b0a6')]

run(action='edit', version='Lake cabin', scene=dict(parts=cabin))
simple = state(bpy.context.scene)
check('a new place starts Simple, with one stage', latest()['stage'] == 'simple' and [s['stage'] for s in latest()['stages']] == ['simple'], latest())

# ── A surface on one part ─────────────────────────────────────────────
run(action='edit', scene=dict(parts=[dict(name='Floor', surface=wood)]))
scene = bpy.context.scene
now, _ = state(scene)
check('the floor takes the surface', now['Floor'][2] != () and json.loads(now['Floor'][3])['id'] == 'wood_floor_worn', now['Floor'])
check('changing the floor leaves every other part as it was', all(now[n] == simple[0][n] for n in ('Plot', 'Walls', 'Roof')),
      {n: (now[n], simple[0][n]) for n in ('Plot', 'Walls', 'Roof')})
check('the floor keeps its shape', now['Floor'][0] == simple[0]['Floor'][0])
l = latest()
check('the place is now Detailed, with Simple kept', l['stage'] == 'detailed' and [s['stage'] for s in l['stages']] == ['simple', 'detailed'], l)
check('Simple keeps its own picture in the row', l['stages'][0]['version'] is not None and (out / l['stages'][0]['version'] / 'Thumb.png').exists())
check('a kept stage is not a version', [s.name for s in ns['versions']()] == ['Lake cabin'], [s.name for s in ns['versions']()])
doc = glb(l['version'])
check('the preview carries the surface on the floor alone', textured(doc) == {'Floor'}, textured(doc))
floor_prim = next(doc['meshes'][n['mesh']]['primitives'][0] for n in doc['nodes'] if n.get('name') == 'Floor')
check('the floor carries its picture coordinates', 'TEXCOORD_0' in floor_prim['attributes'])
uvs = [loop.uv[:] for loop in scene.objects['Floor'].data.uv_layers.active.data]
span = max(u for u, _ in uvs) - min(u for u, _ in uvs)
check('an 8 m floor holds four 2 m pictures across', abs(span - 4) < .01, span)

# ── Light for the whole place ─────────────────────────────────────────
run(action='edit', scene=dict(light=sky))
l = latest()
check('light keeps no second Simple', [s['stage'] for s in l['stages']] == ['simple', 'detailed'], l)
extras = glb(l['version'])['scenes'][0].get('extras', {})
check('the preview names the light, so the view lights the same way', json.loads(extras.get('idealize_light', '{}')).get('id') == 'spruit_sunrise', extras)
check('Blender lights the place with that light alone',
      bpy.context.scene.world.node_tree.nodes.get('Environment Texture') is not None
      and all(o.hide_render for o in bpy.context.scene.objects if o.type == 'LIGHT'))
detailed = state(bpy.context.scene)
check('inspect says the light, the stage and the surface', (lambda i: i['light'] == 'Sunrise' and i['stage'] == 'detailed'
      and i['stages'] == ['simple', 'detailed'] and next(p for p in i['parts'] if p['name'] == 'Floor')['surface'] == 'Wood Floor Worn')(run(action='inspect')))

# ── Step back and forward ─────────────────────────────────────────────
run(action='stage', stage='simple')
check('Simple is the place before any detail', state(bpy.context.scene) == simple, (state(bpy.context.scene), simple))
l = latest()
check('Simple shows under the same version, with its stage named', l['working'] == 'Lake cabin' and l['stage'] == 'simple', l)
doc = glb(l['version'])
check('Simple\'s preview has no surfaces and no light', textured(doc) == set() and 'idealize_light' not in doc['scenes'][0].get('extras', {}))
check('Simple\'s parts carry their own names', sorted(n['name'] for n in doc['nodes'] if 'mesh' in n) == ['Floor', 'Plot', 'Roof', 'Walls'])
run(action='stage', stage='detailed')
check('stepping back and forward loses nothing', state(bpy.context.scene) == detailed)
check('the light comes back with the stage', latest()['stage'] == 'detailed' and 'idealize_light' in glb(latest()['version'])['scenes'][0].get('extras', {}))

# ── A change on a kept stage stays there ──────────────────────────────
run(action='stage', stage='simple')
run(action='edit', scene=dict(parts=[dict(name='Chimney', shape='box', at=[2, 1, 4], size=[.5, .5, 1.2])]))
check('a change on Simple stays on Simple', bpy.context.scene.objects.get('Chimney') is not None and latest()['stage'] == 'simple')
run(action='stage', stage='detailed')
check('Detailed is untouched by it', 'Chimney' not in state(bpy.context.scene)[0] and state(bpy.context.scene) == detailed)

# ── Taking detail off ─────────────────────────────────────────────────
run(action='edit', scene=dict(parts=[dict(name='Floor', surface='')]))
check('taking the surface off gives back its colour', state(bpy.context.scene)[0]['Floor'][1:] == simple[0]['Floor'][1:], state(bpy.context.scene)[0]['Floor'])
run(action='edit', scene=dict(light=''))
check('taking the light off gives back the studio light', 'idealize_light' not in bpy.context.scene
      and not any(o.hide_render for o in bpy.context.scene.objects if o.type == 'LIGHT'))

# ── Furnished: a model kept, then detail ──────────────────────────────
bpy.ops.wm.read_factory_settings(use_empty=True)
ns['ACTIVE'] = None
chair = out / 'chair.glb'
bpy.ops.mesh.primitive_cube_add(size=1)
bpy.ops.export_scene.gltf(filepath=str(chair), export_format='GLB')
bpy.ops.wm.read_factory_settings(use_empty=True)
for name in list((out).iterdir()):
    if name.name in ('Scene.blend', 'latest.json'):
        name.unlink()
run(action='edit', version='Room', scene=dict(parts=cabin[:3] + [dict(name='Reading chair', shape='box', at=[1, 1, .5], size=[.8, .8, 1], spot=True)]))
(out / 'import.glb').write_bytes(chair.read_bytes())
receipt = dict(library='polyhaven', id='armchair', name='Armchair', source='Poly Haven', url='https://polyhaven.com/a/armchair',
               makers=['x'], licence='CC0', credit=None)
run(action='import', place=dict(fit='Reading chair', receipt=receipt))
l = latest()
check('keeping a model makes the place Furnished, with Simple kept', l['stage'] == 'furnished' and [s['stage'] for s in l['stages']] == ['simple', 'furnished'], l)
run(action='edit', scene=dict(parts=[dict(name='Walls', surface=wood)]))
l = latest()
check('detail on a furnished place keeps Furnished too', [s['stage'] for s in l['stages']] == ['simple', 'furnished', 'detailed'], l)
try:
    run(action='edit', scene=dict(parts=[dict(name='Reading chair', surface=wood)]))
    check('a model refuses a surface', False)
except ValueError as e:
    check('a model refuses a surface, saying why', 'own surfaces' in str(e), str(e))
run(action='stage', stage='furnished')
check('Furnished holds the model and no surfaces', bpy.context.scene.objects.get('Reading chair') is not None
      and not any(o.get('idealize_surface') for o in bpy.context.scene.objects))

# ── Saved and opened again ────────────────────────────────────────────
saved = out / 'Scene.blend'
bpy.ops.wm.open_mainfile(filepath=str(saved))
check('the file keeps every stage', sorted(s.name for s in bpy.data.scenes) == ['Room', 'Room · Furnished', 'Room · Simple'], [s.name for s in bpy.data.scenes])
check('the surface pictures travel inside the file', all(i.packed_file is not None for i in bpy.data.images if i.source == 'FILE'))

print('ALL PASS' if not fails else f'{len(fails)} FAILED')
sys.exit(1 if fails else 0)
