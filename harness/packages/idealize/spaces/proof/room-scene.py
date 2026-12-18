# Usage: Blender -b --factory-startup --python-exit-code 1 --python room-scene.py -- <spaces/assets/blender.py> <kept models folder> <empty folder>
"""Builds a listening room with two spots and one kept free model, by blender.py's own run(), for model-props-proof.mts."""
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
import shutil
props = Path(sys.argv[-2])
def run(**req): return ns['run'](req)
run(action='edit', scene=dict(parts=[
    dict(name='Floor', shape='box', at=[0, 0, -.05], size=[5, 4, .1], colour='#d8c8b0'),
    dict(name='Rug', shape='box', at=[.2, -.2, .005], size=[2.4, 1.7, .01], colour='#ece7df'),
    dict(name='Wall north', shape='box', at=[0, 2.05, 1.3], size=[5.1, .1, 2.6], colour='#c9d3cb'),
    dict(name='Wall west', shape='box', at=[-2.55, 0, 1.3], size=[.1, 4.2, 2.6], colour='#e9e4dc'),
    dict(name='Wall south', shape='box', at=[0, -2.05, 1.3], size=[5.1, .1, 2.6], colour='#e9e4dc'),
    dict(name='Wall east', shape='box', at=[2.55, 0, 1.3], size=[.1, 4.2, 2.6], colour='#e9e4dc'),
    dict(name='Reading chair', shape='box', at=[1.4, .9, .5], size=[.95, .95, 1], rotate=[0, 0, -30], spot=True),
    dict(name='Coffee table', shape='box', at=[.2, -.3, .2], size=[1.2, .6, .4], spot=True)]))
shutil.copyfile(props / 'steel_frame_shelves_01' / 'Model.glb', out / 'import.glb')
prop = json.loads((props / 'steel_frame_shelves_01' / 'prop.json').read_text())
run(action='import', place=dict(name='Shelves', at=[-1.9, 1.6, 0], turn=0, expect=prop['size'], receipt=prop['receipt']))
print('ROOM', json.loads((out / 'latest.json').read_text()))
