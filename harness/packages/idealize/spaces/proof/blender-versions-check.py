# Usage: Blender -b --factory-startup --python-exit-code 1 --python blender-versions-check.py -- <spaces/assets/blender.py> <empty folder>
"""Runs blender.py's own run() in a background Blender and checks the stage 2 versions and spots."""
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
def shape(scene):
    """Every solid part of a version, by its own name, with its world vertices."""
    bpy.context.view_layer.update()
    h = {}
    for o in scene.objects:
        if o.type == 'MESH':
            h[o.get('idealize_name', o.name)] = hashlib.sha1(repr([tuple(round(c, 5) for c in (o.matrix_world @ v.co)) for v in o.data.vertices]).encode()).hexdigest()
    return h
def glb_nodes(version):
    data = (out / version / 'Scene.glb').read_bytes()
    n = struct.unpack_from('<I', data, 12)[0]
    return json.loads(data[20:20 + n])['nodes']
def cabin(roof_colour, roof_at, roof_size):
    return [dict(name='Plot', shape='box', at=[0, 0, -.1], size=[14, 10, .2], colour='#8fae8b'),
            dict(name='Walls', shape='box', at=[0, 0, 1.4], size=[8, 5, 2.8], colour='#e9e4dc'),
            dict(name='Roof', shape='cone', at=roof_at, size=roof_size, colour=roof_colour)]

r = run(action='edit', version='Long and low', scene=dict(parts=cabin('#b8b0a6', [0, 0, 3.4], [9, 6, 1.2])))
check('the first version takes the empty scene', [s.name for s in bpy.data.scenes] == ['Long and low'], [s.name for s in bpy.data.scenes])
run(action='edit', version='A-frame', scene=dict(parts=cabin('#a39a8f', [0, 0, 4], [6, 6, 5])))
run(action='edit', version='On legs', scene=dict(parts=cabin('#c9c3ba', [0, 0, 5], [9, 6, 1]) + [dict(name=f'Leg {i}', shape='cylinder', at=[x, y, .7], size=[.3, .3, 1.4]) for i, (x, y) in enumerate([(3, 2), (-3, 2), (3, -2), (-3, -2)])]))
scenes = {s.name: s for s in ns['versions']()}
check('three versions sit side by side', list(scenes) == ['Long and low', 'A-frame', 'On legs'], list(scenes))
check('the version being worked on holds the plain names', scenes['On legs'].objects.get('Roof') is not None)
check('a version set aside keeps its own names', sorted(o.get('idealize_name') for o in scenes['A-frame'].objects if o.type == 'MESH') == ['Plot', 'Roof', 'Walls'])
before = {name: shape(s) for name, s in scenes.items()}
l = latest()
check('latest lists all three with the newest working', l['working'] == 'On legs' and [v['name'] for v in l['versions']] == ['Long and low', 'A-frame', 'On legs'], l)
check('each version has a thumbnail', all((out / v['version'] / 'Thumb.png').stat().st_size > 1000 for v in l['versions']))

run(action='choose', version='Long and low')
check('choosing makes it the scene in the window', bpy.context.scene.name == 'Long and low')
check('choosing changes no version', {name: shape(s) for name, s in scenes.items()} == before)
check('the chosen version takes back its names', scenes['Long and low'].objects.get('Roof') is not None and scenes['On legs'].objects.get('Roof') is None)
check('latest names the chosen version', latest()['working'] == 'Long and low')
check('its preview carries plain names', sorted(n['name'] for n in glb_nodes(latest()['version']) if 'mesh' in n) == ['Plot', 'Roof', 'Walls'])

run(action='edit', scene=dict(parts=[dict(name='Chimney', shape='box', at=[2, 1, 4], size=[.5, .5, 1.2])]))
after = {name: shape(s) for name, s in scenes.items()}
check('an edit changes only the chosen version', after['A-frame'] == before['A-frame'] and after['On legs'] == before['On legs'] and 'Chimney' in after['Long and low'])

r = run(action='edit', scene=dict(parts=[dict(name='Reading chair', shape='box', spot=True, at=[2, 0, .5], size=[.95, .95, 1])]))
chair = bpy.context.scene.objects['Reading chair']
check('a spot is marked', bool(chair.get('idealize_spot')))
check('a spot without a colour is blue', [round(c, 3) for c in chair.data.materials[0].diffuse_color[:3]] == [round(pow(v / 255, 2.2), 3) for v in bytes.fromhex('a9c4ea')])
check('inspect reports the spot', any(p['name'] == 'Reading chair' and p.get('spot') for p in r['parts']))
check('inspect reports the versions', r['working'] == 'Long and low' and r['versions'] == ['Long and low', 'A-frame', 'On legs'], (r['working'], r['versions']))
node = next(n for n in glb_nodes(r['version']) if n['name'] == 'Reading chair')
check('the preview tells the view it is a spot', node.get('extras', {}).get('idealize_spot') in (True, 1), node)
run(action='edit', scene=dict(parts=[dict(name='Reading chair', spot=False)]))
check('a spot can be filled in to an ordinary part', 'idealize_spot' not in chair)

# A chat's camera on a first build is set aside and the place framed, so a camera inside a closed room
# cannot black out the still; on a later edit it is the view the person asked for, and is kept.
inside_room = dict(at=[0, 0, 1.4], target=[2, 0, 1.4], lens=22)
run(action='edit', version='Closed room', scene=dict(camera=inside_room, parts=[
    dict(name='Plot', shape='box', at=[0, 0, -.1], size=[12, 10, .2], colour='#8fae8b'),
    dict(name='Room', shape='box', at=[0, 0, 1.5], size=[5, 4, 3], colour='#e9e4dc')]))
cam = bpy.context.scene.camera
low, high = ns['subject'](bpy.context.scene)
outside = any(cam.location[i] < low[i] or cam.location[i] > high[i] for i in range(3))
check('a first build frames the place itself and sets the chat\'s camera aside', outside and cam.get('auto_frame'), (tuple(cam.location), low, high))
run(action='edit', scene=dict(camera=dict(at=[9, -9, 5], target=[0, 0, 1], lens=35)))
cam = bpy.context.scene.camera
check('a later edit keeps the view the person asked for', [round(v, 3) for v in cam.location] == [9, -9, 5] and abs(cam.data.lens - 35) < 1e-6
      and not cam.get('auto_frame'), (tuple(cam.location), cam.data.lens))
run(action='choose', version='On legs')

try:
    run(action='choose', version='Nowhere'); check('an unknown version is refused', False)
except ValueError as error:
    check('an unknown version is refused', 'Nowhere' in str(error))
bpy.ops.wm.open_mainfile(filepath=str(out / 'Scene.blend'))
check('the versions are saved in the file, in order', [s.name for s in ns['versions']()] == ['Long and low', 'A-frame', 'On legs', 'Closed room'])
print('FAILED' if fails else 'ALL PASS', len(fails))
sys.exit(1 if fails else 0)
