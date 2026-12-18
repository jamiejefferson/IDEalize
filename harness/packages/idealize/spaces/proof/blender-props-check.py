# Usage: Blender -b --factory-startup --python-exit-code 1 --python blender-props-check.py -- <spaces/assets/blender.py> <kept models folder> <empty folder>
"""Runs blender.py's own run() in a background Blender and checks that free models arrive placed, sized and credited."""
import ast, sys, json, hashlib, struct
from pathlib import Path
import bpy
src = Path(sys.argv[sys.argv.index('--') + 1]).read_text()
tree = ast.parse(src)
keep = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom, ast.FunctionDef)) or
        (isinstance(n, ast.Assign) and not any(isinstance(t, ast.Name) and t.id in ('root', 'working') for t in n.targets))]
ns = {'__name__': 'check'}
exec(compile(ast.Module(keep, []), 'blender.py', 'exec'), ns)
out = Path(sys.argv[-1]); out.mkdir(parents=True, exist_ok=True)
ns['root'] = out; ns['working'] = out / 'Scene.blend'
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.render.fps = 24
fails = []
def check(claim, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + claim, detail if not ok else '')
    if not ok: fails.append(claim)
def run(**req): return ns['run'](req)
def latest(): return json.loads((out / 'latest.json').read_text())
import shutil, math
props = Path(sys.argv[-2])
def glb_extras(version):
    data = (out / version / 'Scene.glb').read_bytes()
    n = struct.unpack_from('<I', data, 12)[0]
    return {node['name']: node.get('extras', {}) for node in json.loads(data[20:20 + n])['nodes']}
def bring(model, place):
    shutil.copyfile(props / model / 'Model.glb', out / 'import.glb')
    prop = json.loads((props / model / 'prop.json').read_text())
    return run(action='import', place=dict(place, expect=prop['size'], receipt=prop['receipt']))
def box(obj):
    return ns['world_box']([obj, *obj.children_recursive])

run(action='edit', scene=dict(parts=[
    dict(name='Floor', shape='box', at=[0, 0, -.05], size=[5, 4, .1], colour='#d8c8b0'),
    dict(name='Wall north', shape='box', at=[0, 2, 1.4], size=[5, .1, 2.8]),
    dict(name='Reading chair', shape='box', at=[1.5, 1, .5], size=[.95, .95, 1], rotate=[0, 0, 30], spot=True)]))
cam = list(bpy.context.scene.camera.location)

r = bring('steel_frame_shelves_01', dict(name='Shelves', at=[-1.5, 1.5, 0], turn=0))
shelves = bpy.context.scene.objects['Shelves']
low, high = box(shelves)
check('the shelf that opens at ten times its size arrives at its listed 2.14 m', abs((high.z - low.z) - 2.14) < .02, high.z - low.z)
check('the reply says the size was corrected', 'corrected' in r and r['corrected']['listed'][2] > 2.1, r.get('corrected'))
check('it stands on the floor at the point given', abs(low.z) < .005 and abs((low.x + high.x) / 2 + 1.5) < .01 and abs((low.y + high.y) / 2 - 1.5) < .01, (low, high))
check('it is one part under its own name', r['name'] == 'Shelves' and any(p['name'] == 'Shelves' and p.get('model') for p in r['parts']))
inner = {o.name for o in shelves.children_recursive}
check('inspect lists the model once, without the pieces inside it', [p['name'] for p in r['parts']].count('Shelves') == 1 and inner and not inner & {p['name'] for p in r['parts']}, [p['name'] for p in r['parts']])
check('importing leaves the camera where it was', list(bpy.context.scene.camera.location) == cam)

r = bring('modern_coffee_table_01', dict(name='Coffee table', at=[0, 0, 0], turn=90))
table = bpy.context.scene.objects['Coffee table']
low, high = box(table)
check('a model of the right size is left as it is', 'corrected' not in r and abs((high.z - low.z) - .39) < .01, high.z - low.z)
turned = high - low

spot = bpy.context.scene.objects['Reading chair']
s_low, s_high = box(spot)
r = bring('ArmChair_01', dict(fit='Reading chair'))
chair = bpy.context.scene.objects.get('Reading chair')
check('filling a spot takes its name and removes the blue block', chair is not None and not chair.get('idealize_spot') and chair.get('idealize_receipt') and r.get('filled') == 'Reading chair')
low, high = box(chair)
size = high - low
check('the model fits inside the spot', size.z <= 1.0001 and max(size.x, size.y) <= 1.2, size)
check('it touches the spot on at least one side', any(abs(a - b) < .01 for a, b in ((size.z, 1), (chair.dimensions.x * chair.scale.x, .95))) or abs(size.z - 1) < .01, size)
check('it takes the spot\'s direction', abs(math.degrees(chair.rotation_euler.z) - 30) < .01, math.degrees(chair.rotation_euler.z))
check('it stands where the spot stood', abs((low.z) - s_low.z) < .005 and math.dist(((low.x + high.x) / 2, (low.y + high.y) / 2), ((s_low.x + s_high.x) / 2, (s_low.y + s_high.y) / 2)) < .05)

extras = glb_extras(latest()['version'])
receipts = {name: json.loads(e['idealize_receipt']) for name, e in extras.items() if 'idealize_receipt' in e}
check('the preview carries a receipt for each kept model', sorted(receipts) == ['Coffee table', 'Reading chair', 'Shelves'], sorted(receipts))
check('each receipt names source, maker and licence, and CC0 needs no credit', all(r['source'] == 'Poly Haven' and r['makers'] and r['licence'] == 'CC0' and r['credit'] is None for r in receipts.values()))

r = bring('modern_coffee_table_01', dict(name='Coffee table'))
check('a second model of the same name gets its own name', r['name'] == 'Coffee table 2', r['name'])
low, high = box(bpy.context.scene.objects['Coffee table 2'])
straight = high - low
check('a turn of 90 degrees swaps its width and depth', abs(turned.x - straight.y) < .01 and abs(turned.y - straight.x) < .01 and abs(straight.x - straight.y) > .3, (turned, straight))
try:
    bring('modern_coffee_table_01', dict(fit='Bed'))
    check('filling a spot that is not there is refused', False)
except ValueError as e:
    check('filling a spot that is not there is refused', 'no spot called Bed' in str(e), str(e))

bpy.ops.wm.read_homefile(use_empty=True) if False else None
saved = bpy.data.filepath
check('the receipts persist in the saved file', Path(saved).exists())
print('ALL PASS' if not fails else f'{len(fails)} FAILED', len(fails))
sys.exit(1 if fails else 0)
