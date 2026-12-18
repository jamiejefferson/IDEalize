# Usage: Blender -b --factory-startup --python-exit-code 1 --python detail-scene.py -- <spaces/assets/blender.py> <kept models folder> <library folder> <empty folder>
# The library folder is what spaces/src/detail.ts keeps: surfaces/<id>/ and lights/<id>/.
"""Builds the lake cabin of board 03 with blender.py's own run(): Simple, then Furnished with nine free models,
then Detailed with library surfaces on the ground, floor, deck, walls and roof and the Sunrise light,
for ui-gallery/proof/model-detail-proof.mts."""
import ast, sys, json, shutil
from pathlib import Path
import bpy
args = sys.argv[sys.argv.index('--') + 1:]
src = Path(args[0]).read_text()
tree = ast.parse(src)
keep = [n for n in tree.body if isinstance(n, (ast.Import, ast.ImportFrom, ast.FunctionDef)) or
        (isinstance(n, ast.Assign) and not any(isinstance(t, ast.Name) and t.id in ('root', 'working') for t in n.targets))]
ns = {'__name__': 'scene'}
exec(compile(ast.Module(keep, []), 'blender.py', 'exec'), ns)
props, library, out = Path(args[1]), Path(args[2]), Path(args[3])
out.mkdir(parents=True, exist_ok=True)
ns['root'] = out; ns['working'] = out / 'Scene.blend'
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.context.scene.render.fps = 24
def run(**req): return ns['run'](req)
def box(name, at, size, colour): return dict(name=name, shape='box', at=at, size=size, colour=colour)
W, D, H, T = 8, 5, 2.6, .15
roof = dict(name='Roof', shape='mesh', points=[[-4.4, -2.9, 2.6], [4.4, -2.9, 2.6], [4.4, 2.9, 2.6], [-4.4, 2.9, 2.6], [-4.4, 0, 3.8], [4.4, 0, 3.8]],
            faces=[[0, 1, 5, 4], [3, 4, 5, 2], [0, 4, 3], [1, 2, 5]], colour='#b8b0a6')
run(action='edit', version='Lake cabin', scene=dict(parts=[
    box('Ground', [0, -.75, -.3], [11, 8.5, .6], '#8fae8b'),
    box('Lake', [0, -6, -.32], [11, 2, .56], '#8fb0c8'),
    box('Floor', [0, 0, .05], [W, D, .1], '#d8c6ab'),
    box('Wall north', [0, D/2 - T/2, H/2], [W, T, H], '#ece8e1'),
    box('Wall south', [0, -D/2 + T/2, H/2], [W, T, H], '#ece8e1'),
    box('Wall east', [W/2 - T/2, 0, H/2], [T, D, H], '#ece8e1'),
    box('Wall west', [-W/2 + T/2, 0, H/2], [T, D, H], '#ece8e1'),
    box('Deck', [0, -D/2 - 1, .1], [W, 2, .2], '#c9b28f'),
    roof]))

# Furnished: free models from the library, each put in by the bridge's own import, as a kept model is.
FURNITURE = [('Stove', 'scandinavian_masonry_heater', [-3.1, 1.55, .1], 0), ('Sofa', 'sofa_02', [-3.35, -.6, .1], -90),
             ('Side table', 'side_table_01', [-3.5, -1.85, .1], 0), ('Table', 'round_wooden_table_02', [.6, -.5, .1], 0),
             ('Chair', 'painted_wooden_chair_01', [.6, .25, .1], 180), ('Chair 2', 'painted_wooden_chair_01', [.6, -1.25, .1], 0),
             ('Armchair', 'modern_arm_chair_01', [2.2, 1.4, .1], 200), ('Bookshelf', 'wooden_bookshelf_worn', [3.55, -.4, .1], 90),
             ('Plant', 'potted_plant_01', [3.45, 1.85, .1], 0)]
for name, id, at, turn in FURNITURE:
    shutil.copyfile(props / id / 'Model.glb', out / 'import.glb')
    prop = json.loads((props / id / 'prop.json').read_text())
    run(action='import', place=dict(name=name, at=at, turn=turn, expect=prop['size'], receipt=prop['receipt']))


def surface(id):
    folder = library / 'surfaces' / id
    kept = json.loads((folder / 'surface.json').read_text())
    return dict(id=id, name=kept['name'], size=kept['size'], files={k: str(folder / f'{k}.jpg') for k in ('colour', 'rough', 'normal')})


plaster = surface('painted_plaster_wall')
run(action='edit', scene=dict(parts=[dict(name='Floor', surface=surface('wood_floor_worn')), dict(name='Deck', surface=surface('oak_wood_planks')),
                                     dict(name='Ground', surface=surface('leafy_grass')), dict(name='Roof', surface=surface('grey_roof_tiles'))]
                              + [dict(name=f'Wall {side}', surface=plaster) for side in ('north', 'south', 'east', 'west')]))
run(action='edit', scene=dict(light=dict(id='spruit_sunrise', name='Sunrise', file=str(library / 'lights' / 'spruit_sunrise' / 'Light.hdr'))))
print('CABIN', json.loads((out / 'latest.json').read_text()))
