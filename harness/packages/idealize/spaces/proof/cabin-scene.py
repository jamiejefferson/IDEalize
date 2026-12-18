# Usage: Blender -b --factory-startup --python-exit-code 1 --python cabin-scene.py -- <spaces/assets/blender.py> <empty folder>
# The folder then serves ui-gallery/proof/model-versions-proof.mts as SCENE.
"""Builds three cabin versions with blender.py's own run(), for the view proof."""
import ast, sys
from pathlib import Path
import bpy
src = Path(sys.argv[sys.argv.index('--') + 1]).read_text()
tree = ast.parse(src)
keep = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom, ast.FunctionDef)) or
        (isinstance(n, ast.Assign) and not any(isinstance(t, ast.Name) and t.id in ('root', 'working') for t in n.targets))]
ns = {'__name__': 'scene'}
exec(compile(ast.Module(keep, []), 'blender.py', 'exec'), ns)
out = Path(sys.argv[-1]); out.mkdir(parents=True, exist_ok=True)
ns['root'] = out; ns['working'] = out / 'Scene.blend'
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.render.fps = 24
def box(name, at, size, colour, **more): return dict(name=name, shape='box', at=at, size=size, colour=colour, **more)
W, D, H, T = 8, 5, 2.6, .15
def shell(roof):
    return [box('Plot', [0, -1, -.1], [14, 11, .2], '#8fae8b'),
            box('Lake', [0, -6, -.12], [14, 3, .2], '#8fb0c8'),
            box('Floor', [0, 0, .05], [W, D, .1], '#d8c6ab'),
            box('Wall north', [0, D/2 - T/2, H/2], [W, T, H], '#ece8e1'),
            box('Wall south', [0, -D/2 + T/2, H/2], [W, T, H], '#ece8e1'),
            box('Wall east', [W/2 - T/2, 0, H/2], [T, D, H], '#ece8e1'),
            box('Wall west', [-W/2 + T/2, 0, H/2], [T, D, H], '#ece8e1'),
            box('Window', [0, -D/2 - .01, 1.4], [3, .06, 1.4], '#9fc0d8'),
            box('Deck', [0, -D/2 - 1, .1], [W, 2, .2], '#c9b28f')] + roof
def trees(): return [dict(name=f'Tree {i}', shape='cone', at=[x, y, 1.6], size=[1.4, 1.4, 3.2], colour='#6f9a76') for i, (x, y) in enumerate([(-5.5, 2.5), (5.6, 3), (-5.8, -1)])]
long_roof = [dict(name='Roof', shape='mesh', points=[[-4.4, -2.9, 2.6], [4.4, -2.9, 2.6], [4.4, 2.9, 2.6], [-4.4, 2.9, 2.6], [-4.4, 0, 3.8], [4.4, 0, 3.8]],
             faces=[[0, 1, 5, 4], [3, 4, 5, 2], [0, 4, 3], [1, 2, 5]], colour='#b8b0a6'), box('Chimney', [2.4, 1, 3.6], [.5, .5, 1.2], '#a8a29a')]
frame_roof = [dict(name='Roof', shape='mesh', points=[[-4.2, -2.8, 0], [4.2, -2.8, 0], [4.2, 2.8, 0], [-4.2, 2.8, 0], [-4.2, 0, 6], [4.2, 0, 6]],
              faces=[[0, 1, 5, 4], [3, 4, 5, 2], [0, 4, 3], [1, 2, 5]], colour='#a39a8f')]
ns['run'](dict(action='edit', version='A-frame', scene=dict(parts=shell(frame_roof) + trees())))
ns['run'](dict(action='edit', version='On legs', scene=dict(parts=[dict(p, at=[a + b for a, b in zip(p.get('at', [0, 0, 0]), [0, 0, 1.2])]) if p['name'] not in ('Plot', 'Lake') else p for p in shell(long_roof)] + trees())))
ns['run'](dict(action='edit', version='Long and low', scene=dict(parts=shell(long_roof) + trees() + [
    box('Bed', [-2.6, 1.2, .35], [1.4, 2, .5], '#a9c4ea', spot=True),
    box('Stove', [2.9, 1.6, .7], [.7, .7, 1.2], '#a9c4ea', spot=True),
    box('Reading chair', [1.4, -1.3, .5], [.95, .95, 1], '#a9c4ea', spot=True),
    box('Table', [-.5, -.2, .38], [1, 1, .75], '#a9c4ea', spot=True)])))
print('done', [s.name for s in ns['versions']()])
