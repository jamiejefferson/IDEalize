# Usage: Blender -b --factory-startup --python-exit-code 1 --python blender-sketch-check.py -- <spaces/assets/blender.py> <a sketched shape .glb> <empty folder>
"""Runs blender.py's own run() in a background Blender and checks that a sketched shape fills a spot, keeps a size asked for, and carries its price."""
import ast, sys, json, struct, shutil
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
shape = Path(sys.argv[-2])
bpy.ops.wm.read_factory_settings(use_empty=True)
fails = []
def check(claim, ok, detail=''):
    print(('PASS ' if ok else 'FAIL ') + claim, detail if not ok else '')
    if not ok: fails.append(claim)
def run(**req): return ns['run'](req)
def box(obj): return ns['world_box']([obj, *obj.children_recursive])
def receipt(number):
    return dict(library='sketch', id=f'a{number}', name=f'Shape {number}', source='Tripo H3.1 sketch', file=f'Models/a{number}.glb', price='$0.10')
run(action='edit', scene=dict(parts=[
    dict(name='Floor', shape='box', at=[0, 0, -.05], size=[5, 4, .1]),
    dict(name='Reading chair', shape='box', at=[1.5, 1, .5], size=[.95, .95, 1], rotate=[0, 0, 30], spot=True)]))
shutil.copyfile(shape, out / 'import.glb')
r = run(action='import', place=dict(fit='Reading chair', receipt=receipt(1)))
chair = bpy.context.scene.objects.get('Reading chair')
check('a shape kept in a spot fills it and takes its name', chair is not None and not chair.get('idealize_spot') and r.get('filled') == 'Reading chair', r.get('filled'))
low, high = box(chair)
check('it fits inside the spot', (high - low).z <= 1.0001, high - low)
model = next((p for p in r['parts'] if p['name'] == 'Reading chair'), {}).get('model', {})
check('the scene lists where it came from', model.get('source') == 'Tripo H3.1 sketch', model)
shutil.copyfile(shape, out / 'import.glb')
r = run(action='import', place=dict(name='Shape 2', at=[-1, 0, 0], turn=0, longest=0.9, receipt=receipt(2)))
low, high = box(bpy.context.scene.objects['Shape 2'])
size = high - low
check('a size asked for is kept exactly along the longest side', abs(max(size.x, size.y, size.z) - 0.9) < .005, size)
check('it stands on the floor', abs(low.z) < .005, low.z)
data = (out / json.loads((out / 'latest.json').read_text())['version'] / 'Scene.glb').read_bytes()
n = struct.unpack_from('<I', data, 12)[0]
extras = {node['name']: node.get('extras', {}) for node in json.loads(data[20:20 + n])['nodes']}
carried = json.loads(extras.get('Shape 2', {}).get('idealize_receipt', '{}'))
check('the preview carries the shape\'s receipt with its price', carried.get('library') == 'sketch' and carried.get('price') == '$0.10', carried)
print('ALL PASS' if not fails else f'{len(fails)} FAILED', len(fails))
sys.exit(1 if fails else 0)
