"""IDEalize runs this timer in a dedicated Blender window for one conversation."""
import bpy
import json
import math
import os
import re
import sys
import time
import traceback
import uuid
from pathlib import Path
from mathutils import Vector

root = Path(sys.argv[-1])
working = root / "Scene.blend"
bpy.context.preferences.view.show_splash = False
if not bpy.data.filepath:
    bpy.ops.object.select_all(action='SELECT')
    bpy.ops.object.delete()
    bpy.context.scene.render.fps = 24
    bpy.context.scene.frame_end = 96


def publish(path, data):
    temp = path.with_suffix(".tmp")
    temp.write_text(json.dumps(data))
    temp.replace(path)


def transform(obj, spec):
    for key, prop in [('at', 'location'), ('rotate', 'rotation_euler'), ('scale', 'scale')]:
        if key in spec:
            values = spec[key]
            setattr(obj, prop, [math.radians(n) for n in values] if key == 'rotate' else values)
            if 'frame' in spec:
                obj.keyframe_insert(data_path=prop, frame=spec['frame'])


def create(spec):
    kind = spec['shape']
    mesh = bpy.ops.mesh
    if kind == "box":
        mesh.primitive_cube_add(size=1)
    elif kind == "sphere":
        mesh.primitive_uv_sphere_add(segments=48, ring_count=32, radius=.5)
    elif kind == "cylinder":
        mesh.primitive_cylinder_add(vertices=64, radius=.5, depth=1)
    elif kind == "cone":
        mesh.primitive_cone_add(vertices=64, radius1=.5, radius2=spec.get('top', 0) / 2, depth=1)
    elif kind == "torus":
        mesh.primitive_torus_add(major_segments=64, minor_segments=24, major_radius=.4, minor_radius=.1)
    elif kind == "group":
        bpy.ops.object.empty_add()
    elif kind == 'tube':
        curve = bpy.data.curves.new(spec['name'], 'CURVE')
        curve.dimensions = '3D'
        curve.bevel_depth = spec.get('radius', .03)
        curve.bevel_resolution = 5
        curve.use_fill_caps = True
        spline = curve.splines.new('BEZIER')
        spline.bezier_points.add(len(spec['points']) - 1)
        for p, co in zip(spline.bezier_points, spec['points']):
            p.co = co
            p.handle_left_type = p.handle_right_type = 'AUTO'
        obj = bpy.data.objects.new(spec['name'], curve)
        bpy.context.scene.collection.objects.link(obj)
        return obj
    elif kind == 'mesh':
        data = bpy.data.meshes.new(spec['name'])
        data.from_pydata(spec['points'], [], spec['faces'])
        data.validate()
        data.update()
        obj = bpy.data.objects.new(spec['name'], data)
        bpy.context.scene.collection.objects.link(obj)
        return obj
    else:
        raise ValueError("Unknown shape " + kind)
    obj = bpy.context.object
    if kind in ('sphere', 'torus'):
        for p in obj.data.polygons:
            p.use_smooth = True
    return obj


def paint(obj, name, colour, metal, rough):
    mat = bpy.data.materials.new(name)
    rgb = bytes.fromhex(colour.lstrip('#'))
    mat.diffuse_color = (*(pow(v/255, 2.2) for v in rgb), 1)
    mat.metallic = metal
    mat.roughness = rough
    mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get('Principled BSDF')
    for key, value in [('Base Color', mat.diffuse_color), ('Metallic', mat.metallic), ('Roughness', mat.roughness)]:
        bsdf.inputs[key].default_value = value
    wear(obj, mat)
    if 'idealize_surface' in obj:
        del obj['idealize_surface']


def wear(obj, mat):
    """Give the part this material, leaving any other version or stage that shares its mesh as it was."""
    if obj.data.users > 1:
        obj.data = obj.data.copy()
    if obj.data.materials:
        obj.material_slots[0].link = 'DATA'
        obj.data.materials[0] = mat
    else:
        obj.data.materials.append(mat)


# ── Surfaces and light from the library (board 03) ─────────────────────────
def picture(path, colour):
    """A picture from the library, packed into the file so Scene.blend opens anywhere."""
    image = bpy.data.images.load(path, check_existing=True)
    if image.packed_file is None:
        image.pack()
    if colour is not None:
        image.colorspace_settings.name = 'sRGB' if colour else 'Non-Color'
    return image


def lay_out(obj, size):
    """Lay a surface by its real size: each face takes the picture square-on, so 2 m of planks cover 2 m of floor."""
    import bmesh
    if obj.data.users > 1:
        obj.data = obj.data.copy()
    scale = obj.scale
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    uv = bm.loops.layers.uv.verify()
    for face in bm.faces:
        axis = max(range(3), key=lambda i: abs(face.normal[i]))
        a, b = [i for i in range(3) if i != axis]
        for loop in face.loops:
            co = loop.vert.co
            loop[uv].uv = (co[a] * scale[a] / size[0], co[b] * scale[b] / size[1])
    bm.to_mesh(obj.data)
    bm.free()


def surface(obj, name, spec):
    """Put a library surface on one part, or with an empty spec take it back to the colour it had."""
    if obj.get('idealize_receipt'):
        raise ValueError(name + ' is a model and has its own surfaces.')
    if obj.get('idealize_spot'):
        raise ValueError(name + ' holds the place of an item. Fill the spot first.')
    if obj.type != 'MESH':
        raise ValueError(name + ' cannot take a surface. Only solid parts can.')
    if not spec:
        if 'idealize_surface' in obj:
            plain = bpy.data.materials.get(obj.get('idealize_plain', ''))
            if plain is not None:
                wear(obj, plain)
            del obj['idealize_surface']
        return
    if 'idealize_surface' not in obj and obj.data.materials and obj.data.materials[0] is not None:
        # The colour it had is kept, so taking the surface off gives it back.
        obj['idealize_plain'] = obj.data.materials[0].name
        obj.data.materials[0].use_fake_user = True
    lay_out(obj, spec['size'])
    mat = bpy.data.materials.new(name + ' surface')
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    bsdf = nodes.get('Principled BSDF')
    files = spec['files']
    colour, rough, bumps = (nodes.new('ShaderNodeTexImage') for _ in range(3))
    colour.image, rough.image, bumps.image = picture(files['colour'], True), picture(files['rough'], False), picture(files['normal'], False)
    normal = nodes.new('ShaderNodeNormalMap')
    links.new(colour.outputs['Color'], bsdf.inputs['Base Color'])
    links.new(rough.outputs['Color'], bsdf.inputs['Roughness'])
    links.new(bumps.outputs['Color'], normal.inputs['Color'])
    links.new(normal.outputs['Normal'], bsdf.inputs['Normal'])
    bsdf.inputs['Metallic'].default_value = 0
    wear(obj, mat)
    obj['idealize_surface'] = json.dumps(dict(id=spec['id'], name=spec['name']))


def studio_lights(scene):
    return [o for o in scene.objects if o.type == 'LIGHT' and o.data.name.startswith('Studio')]


def light(scene, spec):
    """Light the whole place with a library light setting, or with an empty spec go back to the plain studio light."""
    if not spec:
        plain = bpy.data.worlds.get(scene.get('idealize_plain_world', ''))
        if plain is not None:
            scene.world = plain
        for sun in studio_lights(scene):
            sun.hide_render = sun.hide_viewport = False
        if 'idealize_light' in scene:
            del scene['idealize_light']
        return
    if 'idealize_light' not in scene and scene.world is not None:
        scene['idealize_plain_world'] = scene.world.name
        scene.world.use_fake_user = True
    world = bpy.data.worlds.new('Light · ' + spec['name'])
    world.use_nodes = True
    nodes = world.node_tree.nodes
    sky = nodes.new('ShaderNodeTexEnvironment')
    sky.image = picture(spec['file'], None)
    world.node_tree.links.new(sky.outputs['Color'], nodes['Background'].inputs['Color'])
    scene.world = world
    # The light setting lights the place on its own, as it does in the 3D view.
    for sun in studio_lights(scene):
        sun.hide_render = sun.hide_viewport = True
    scene['idealize_light'] = json.dumps(dict(id=spec['id'], name=spec['name']))


# ── Stages: Simple, Furnished and Detailed, each kept as a scene ───────────
# Before a change takes a version up a stage, the version as it was is kept as a scene of its own, so the
# person can step back to it. Changes made on a kept stage stay there.
STAGES = ('simple', 'furnished', 'detailed')
STAGE_NAMES = dict(simple='Simple', furnished='Furnished', detailed='Detailed')


def line_of(scene):
    """The version a scene belongs to: itself, or the version a kept stage was taken from."""
    return bpy.data.scenes.get(scene.get('idealize_stage_of', '')) or scene


def stage_of(scene):
    if scene.get('idealize_stage'):
        return scene['idealize_stage']
    if scene.get('idealize_light') or any(o.get('idealize_surface') for o in scene.objects):
        return 'detailed'
    if any(o.get('idealize_receipt') for o in scene.objects):
        return 'furnished'
    return 'simple'


def stages(scene):
    """Each stage of the scene's version, in order, with the scene that holds it."""
    line = line_of(scene)
    found = {s['idealize_stage']: s for s in bpy.data.scenes if s.get('idealize_stage_of') == line.name}
    found[stage_of(line)] = line
    return [(stage, found[stage]) for stage in STAGES if stage in found]


def keep_stage(scene, rises_to):
    """Keep the version as it is before a change takes it up to the stage `rises_to`."""
    now = stage_of(scene)
    if scene.get('idealize_stage_of') or STAGES.index(rises_to) <= STAGES.index(now):
        return
    if any(s.get('idealize_stage_of') == scene.name and s.get('idealize_stage') == now for s in bpy.data.scenes):
        return
    kept = bpy.data.scenes.new(scene.name + ' · ' + STAGE_NAMES[now])
    kept['idealize_stage_of'] = scene.name
    kept['idealize_stage'] = now
    if scene.get('idealize_preview'):
        kept['idealize_preview'] = scene['idealize_preview']
    kept.render.fps = scene.render.fps
    kept.frame_end = scene.frame_end
    kept.world = scene.world
    # Each part is copied and shares its mesh until one side changes it (wear and lay_out copy it then).
    twins = {}
    for obj in scene.objects:
        obj['idealize_name'] = obj.name
        twin = obj.copy()
        kept.collection.objects.link(twin)
        twins[obj] = twin
    for obj, twin in twins.items():
        if obj.parent in twins:
            twin.parent = twins[obj.parent]
    if scene.camera in twins:
        kept.camera = twins[scene.camera]


# A spot holds the place of an item still to come: a plain block in this blue, with the item's name and size.
SPOT = '#a9c4ea'
# Objects that draw something; a scene with none of them is empty.
SOLID = {'MESH', 'CURVE', 'FONT', 'SURFACE'}
# Object names belong to the whole file, and every version is a scene in that file. The version being
# worked on holds its parts' own names; a version set aside keeps them in `idealize_name` and takes a tag.
ACTIVE = None


def rename(obj, name):
    holder = bpy.data.objects.get(name)
    if holder is not None and holder != obj:
        holder['idealize_name'] = name
        holder.name = name + '~'
    obj.name = name
    obj['idealize_name'] = name


def settle(scene):
    global ACTIVE
    if ACTIVE == scene.name:
        return
    previous = bpy.data.scenes.get(ACTIVE) if ACTIVE else None
    if previous is not None:
        for obj in previous.objects:
            obj['idealize_name'] = obj.name
    for obj in scene.objects:
        own = obj.get('idealize_name', obj.name)
        if obj.name != own:
            rename(obj, own)
    ACTIVE = scene.name


def versions():
    """The versions in the order they were started; Blender keeps scenes in alphabetical order."""
    return sorted((s for s in bpy.data.scenes if not s.get('idealize_stage_of')), key=lambda s: s.get('idealize_order', 0))


def activate(name):
    """Work on the version called name, starting it empty when it is new."""
    scene = bpy.data.scenes.get(name)
    if scene is None:
        current = bpy.context.scene
        if not any(o.type in SOLID for o in current.objects):
            current.name = name
            scene = current
        else:
            if current.name == 'Scene':
                current.name = 'Version 1'
            scene = bpy.data.scenes.new(name)
            scene['idealize_order'] = max(s.get('idealize_order', 0) for s in bpy.data.scenes) + 1
            scene.render.fps = current.render.fps
            scene.frame_end = 96
            scene.world = current.world
    bpy.context.window_manager.windows[0].scene = scene
    settle(scene)
    return scene


def edit(scene, spec):
    name = spec['name']
    obj = scene.objects.get(name)
    made = obj is None
    if spec.get('delete'):
        if not obj:
            raise ValueError('Missing part ' + name)
        bpy.data.objects.remove(obj, do_unlink=True)
        return
    if obj is None:
        obj = create(spec)
        rename(obj, name)
    if 'parent' in spec:
        obj.parent = scene.objects[spec['parent']] if spec['parent'] else None
    if 'size' in spec:
        obj.dimensions = spec['size']
        bpy.context.view_layer.update()
        if obj.type == 'MESH' and obj.data.users == 1:
            from mathutils import Matrix
            obj.data.transform(Matrix.Diagonal((*obj.scale, 1)))
            obj.scale = (1, 1, 1)
    if 'bevel' in spec:
        bevel = obj.modifiers.get('IDEalize bevel') or obj.modifiers.new('IDEalize bevel', 'BEVEL')
        bevel.width, bevel.segments = spec['bevel'], 6
        bevel.harden_normals = True
    if 'spot' in spec:
        if spec['spot']:
            obj['idealize_spot'] = True
        elif 'idealize_spot' in obj:
            del obj['idealize_spot']
    if 'colour' in spec:
        paint(obj, name, spec['colour'], spec.get('metal', 0), spec.get('rough', .42))
    elif made and spec.get('spot'):
        paint(obj, name, SPOT, 0, .6)
    if 'surface' in spec:
        surface(obj, name, spec['surface'])
    if 'keys' in spec:
        obj.animation_data_clear()
        for key in spec['keys']:
            transform(obj, key)
    transform(obj, spec)


# The set a model stands in, by the same rule as the 3D view (ui-gallery model-frame.ts):
# a part many times larger than the rest that is a sheet or stands round it, or one named as the set.
SET_NAME = re.compile(r'sweep|cyclorama|\bcyc\b|backdrop|floor|ground|horizon|skydome|\bstage\b', re.I)
NAMED_SCALE, UNNAMED_SCALE, SHEET = 1.5, 3, .05
# Room left round the subject in a framed still, as a multiple of the closest fit.
MARGIN = 1.12
STILL = (1920, 1080)
DIRECTION = Vector((1, -1.7, .7)).normalized()


def around(boxes):
    return ([min(b[1][i] for b in boxes) for i in range(3)], [max(b[2][i] for b in boxes) for i in range(3)])


def diagonal(low, high):
    return math.dist(low, high)


def is_set(box, rest):
    low, high = around(rest)
    scale = diagonal(box[1], box[2]) / max(diagonal(low, high), sys.float_info.epsilon)
    if SET_NAME.search(box[0].replace('_', ' ')):
        return scale >= NAMED_SCALE
    if scale < UNNAMED_SCALE:
        return False
    size = [b - a for a, b in zip(box[1], box[2])]
    sheet = min(size) < max(size) * SHEET
    encloses = all(box[1][i] < (low[i] + high[i]) / 2 < box[2][i] for i in range(3))
    return sheet or encloses


def set_pieces(boxes):
    """The positions in boxes (name, min, max) that are the set; empty when nothing would remain."""
    order = sorted(range(len(boxes)), key=lambda i: -diagonal(boxes[i][1], boxes[i][2]))
    aside = set()
    for index in order:
        rest = [b for i, b in enumerate(boxes) if i != index and i not in aside]
        if not rest or not is_set(boxes[index], rest):
            break
        aside.add(index)
    return aside


def subject(scene):
    """The box round everything but the set, in world space."""
    bpy.context.view_layer.update()
    boxes = []
    for obj in scene.objects:
        if obj.type in SOLID and obj.visible_get():
            points = [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]
            boxes.append((obj.name, [min(p[i] for p in points) for i in range(3)], [max(p[i] for p in points) for i in range(3)]))
    if not boxes:
        raise ValueError('Add geometry to the scene first.')
    aside = set_pieces(boxes)
    return around([b for i, b in enumerate(boxes) if i not in aside])


def fit(low, high, direction, lens, sensor, size=STILL):
    """How far from the box's centre a camera looking along -direction stands to show the whole box."""
    look = (-direction).to_track_quat('-Z', 'Y').inverted()
    wide = sensor / 2 / lens if size[0] >= size[1] else sensor / 2 / lens * size[0] / size[1]
    tall = wide * size[1] / size[0]
    centre = (Vector(low) + Vector(high)) / 2
    corners = [look @ (Vector([(high if (n >> i) & 1 else low)[i] for i in range(3)]) - centre) for n in range(8)]
    return MARGIN * max(c.z + max(abs(c.x) / wide, abs(c.y) / tall) for c in corners)


def aim(cam, at, target, lens):
    cam.location = at
    cam.rotation_euler = (Vector(target) - Vector(at)).to_track_quat('-Z', 'Y').to_euler()
    cam.data.lens = lens
    cam['target'] = list(target)
    cam['last_frame'] = [*cam.location, *cam.rotation_euler, cam.data.lens]


def moved(cam):
    last = cam.get('last_frame')
    return bool(last) and any(abs(a-b) > .0001 for a, b in zip(last, (*cam.location, *cam.rotation_euler, cam.data.lens)))


def report(scene, cam):
    """The camera a still was taken from: position, the point it looks at, and lens."""
    bpy.context.view_layer.update()
    target = cam.get('target')
    if target is None or moved(cam):
        forward = cam.matrix_world.to_quaternion() @ Vector((0, 0, -1))
        try:
            low, high = subject(scene)
            reach = max(.01, (((Vector(low) + Vector(high)) / 2) - cam.location).dot(forward))
        except ValueError:
            reach = 10
        target = cam.location + forward * reach
    return dict(at=list(cam.location), target=list(target), lens=cam.data.lens)


def frame(scene, camera):
    low, high = subject(scene)
    centre = (Vector(low) + Vector(high)) / 2
    radius = max(.01, diagonal(low, high) / 2)
    for area in (bpy.context.screen.areas if bpy.context.screen else []):
        if area.type == 'VIEW_3D':
            space = area.spaces.active
            space.shading.color_type = 'MATERIAL'
            space.shading.show_cavity = True
            view = space.region_3d
            view.view_location = centre
            view.view_distance = radius * 3
            area.tag_redraw()
    # A new place is always framed here. A chat's own camera for a first build went unchecked and could
    # stand inside a closed room or cut off a tall house (ten-prompt test, 18 Dec 2026), so a camera is
    # taken only on a later edit, when the person has asked for a particular view.
    fresh = not scene.camera
    if fresh:
        data = bpy.data.cameras.new("Studio camera")
        scene.camera = bpy.data.objects.new("Studio camera", data)
        scene.collection.objects.link(scene.camera)
        scene.camera['auto_frame'] = True
    cam = scene.camera
    if moved(cam):
        cam['auto_frame'] = False
    if camera and not fresh:
        aim(cam, camera['at'], camera['target'], camera.get('lens', 45))
        cam['auto_frame'] = False
    elif cam.get('auto_frame'):
        # The camera IDEalize placed moves only when the subject outgrows what it framed, so adding
        # things inside a room, or importing one, leaves it where it was.
        framed = cam.get('framed')
        inside = framed and all(framed[i] - 1e-4 <= low[i] and high[i] <= framed[i + 3] + 1e-4 for i in range(3))
        if not inside:
            lens = 45
            aim(cam, centre + DIRECTION * fit(low, high, DIRECTION, lens, cam.data.sensor_width), centre, lens)
            cam['framed'] = [*low, *high]
    if not any(o.type == 'LIGHT' for o in scene.objects):
        for i, rot in enumerate(((.45, -.6, -.5), (-.9, .8, .2))):
            light = bpy.data.lights.new('Studio', 'SUN')
            light.energy = (3, 1.5)[i]
            light.angle = .35
            obj = bpy.data.objects.new('Studio', light)
            scene.collection.objects.link(obj)
            obj.rotation_euler = rot
        if scene.world:
            scene.world.color = (.25, .25, .25)


def look(scene, view):
    """Stand the scene's camera where the 3D view stands, so a still shows what is on screen."""
    if not scene.camera:
        raise ValueError('Create the scene first.')
    cam = scene.camera
    half = math.tan(math.radians(view['fov']) / 2)
    wide = half * STILL[0] / STILL[1] if STILL[0] >= STILL[1] else half
    aim(cam, view['at'], view['target'], cam.data.sensor_width / 2 / wide)
    cam['auto_frame'] = False


def described(o):
    extra = {'spot': True} if o.get('idealize_spot') else {}
    if o.get('idealize_receipt'):
        receipt = json.loads(o['idealize_receipt'])
        extra['model'] = dict(source=receipt.get('source'), licence=receipt.get('licence'), credit=receipt.get('credit'))
    if o.get('idealize_surface'):
        extra['surface'] = json.loads(o['idealize_surface'])['name']
    return extra


def light_name(scene):
    return json.loads(scene['idealize_light'])['name'] if scene.get('idealize_light') else None


def inspect(scene):
    # The parts inside a kept model are left out: the model is one part, named by its group.
    inside = {c for o in scene.objects if o.get('idealize_receipt') for c in o.children_recursive}
    return dict(parts=[dict(name=o.name, at=list(o.location), size=list(o.dimensions),
                            rotate=[math.degrees(v) for v in o.rotation_euler],
                            parent=o.parent.name if o.parent else None, selected=o.select_get(), **described(o))
                       for o in scene.objects if o not in inside][:500], end=scene.frame_end, fps=scene.render.fps,
                working=line_of(scene).name, versions=[s.name for s in versions()], light=light_name(scene),
                stage=stage_of(scene), stages=[stage for stage, _ in stages(scene)])


def world_box(objects):
    bpy.context.view_layer.update()
    points = [o.matrix_world @ Vector(c) for o in objects if o.type in SOLID for c in o.bound_box]
    if not points:
        raise ValueError('The file holds no model.')
    return Vector([min(p[i] for p in points) for i in range(3)]), Vector([max(p[i] for p in points) for i in range(3)])


# A size this far from the library's listing is a mistake in the file, such as centimetres read as metres.
WRONG_SIZE = 1.5


def free_name(scene, name):
    taken = {o.name for o in scene.objects}
    if name not in taken:
        return name
    n = 2
    while f'{name} {n}' in taken:
        n += 1
    return f'{name} {n}'


def place(scene, objects, spec):
    """Gather an imported model under one named part, standing on the floor at its listed size."""
    from mathutils import Matrix
    group = bpy.data.objects.new('IDEalize model', None)
    scene.collection.objects.link(group)
    for obj in objects:
        if obj.parent is None or obj.parent not in objects:
            obj.parent = group
            obj.matrix_parent_inverse = Matrix.Identity(4)
    low, high = world_box(objects)
    found = high - low
    offset = Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, low.z))
    for obj in group.children:
        obj.matrix_world = Matrix.Translation(-offset) @ obj.matrix_world
    told = {}
    scale = 1
    expect = spec.get('expect')
    if expect and max(found) > 0:
        ratio = max(expect) / max(found)
        if ratio > WRONG_SIZE or ratio < 1 / WRONG_SIZE:
            scale = ratio
            told['corrected'] = dict(found=[round(v, 3) for v in found], listed=list(expect))
    # A size the person asked for is kept exactly: its longest side, in metres.
    if spec.get('longest') and max(found) > 0:
        scale = spec['longest'] / max(found)
    size = found * scale
    at, turn = Vector(spec.get('at', (0, 0, 0))), math.radians(spec.get('turn', 0))
    name = spec.get('name')
    if spec.get('fit'):
        spot = scene.objects.get(spec['fit'])
        if spot is None or not spot.get('idealize_spot'):
            raise ValueError('There is no spot called ' + spec['fit'] + '.')
        room = spot.dimensions
        scale *= min(room[i] / size[i] for i in range(3) if size[i] > 0)
        s_low, s_high = world_box([spot])
        at = Vector(((s_low.x + s_high.x) / 2, (s_low.y + s_high.y) / 2, s_low.z))
        turn = spot.matrix_world.to_euler().z
        name = name or spot.name
        bpy.data.objects.remove(spot, do_unlink=True)
        told['filled'] = spec['fit']
    group.scale = (scale, scale, scale)
    group.location = at
    group.rotation_euler = (0, 0, turn)
    group.name = free_name(scene, name or spec.get('receipt', {}).get('name') or 'Model')
    group['idealize_name'] = group.name
    if spec.get('receipt'):
        group['idealize_receipt'] = json.dumps(spec['receipt'])
    told['name'] = group.name
    return told


THUMB = (480, 270)


def thumbnail(scene, path):
    """A small quick picture of the version from its camera, for the row of versions."""
    if not scene.camera:
        return
    r = scene.render
    shading = scene.display.shading
    saved = (r.engine, r.filepath, r.resolution_x, r.resolution_y, r.resolution_percentage, r.image_settings.file_format,
             r.image_settings.color_mode, r.use_file_extension, r.film_transparent, shading.color_type, shading.light)
    try:
        r.engine = 'BLENDER_WORKBENCH'
        r.film_transparent = True
        r.resolution_x, r.resolution_y = THUMB
        r.resolution_percentage = 100
        r.image_settings.file_format = 'PNG'
        r.image_settings.color_mode = 'RGBA'
        r.use_file_extension = True
        shading.color_type = 'MATERIAL'
        shading.light = 'STUDIO'
        r.filepath = str(path)
        bpy.ops.render.render(write_still=True)
    finally:
        (r.engine, r.filepath, r.resolution_x, r.resolution_y, r.resolution_percentage, r.image_settings.file_format,
         r.image_settings.color_mode, r.use_file_extension, r.film_transparent, shading.color_type, shading.light) = saved


def run(req):
    if bpy.data.filepath and Path(bpy.data.filepath) != working:
        raise ValueError('Return to Scene.blend in the linked window.')
    scene = bpy.context.scene
    if req['action'] == 'inspect':
        return inspect(scene)
    if bpy.context.mode != 'OBJECT':
        raise ValueError('Switch Blender to Object Mode and try again.')
    if req['action'] == 'choose' and req.get('version') not in bpy.data.scenes:
        raise ValueError('There is no version called ' + str(req.get('version')) + '.')
    scene = activate(req['version']) if req.get('version') else scene
    settle(scene)
    if req['action'] == 'stage':
        target = dict(stages(scene)).get(req.get('stage'))
        if target is None:
            raise ValueError(line_of(scene).name + ' has no ' + STAGE_NAMES.get(req.get('stage'), 'such') + ' stage yet.')
        bpy.context.window_manager.windows[0].scene = target
        settle(target)
        scene = target
    if req['action'] in ('still', 'movie'):
        if req.get('view'):
            look(scene, req['view'])
        return render(scene, req)
    spec = req.get('scene', {})
    bpy.ops.ed.undo_push(message="Before IDEalize edit")
    told = {}
    if any(p.get('surface') for p in spec.get('parts', [])) or spec.get('light'):
        keep_stage(scene, 'detailed')
    elif req['action'] == 'import' and (req.get('place') or {}).get('receipt'):
        keep_stage(scene, 'furnished')
    if req['action'] == 'import':
        before = set(bpy.data.objects)
        if 'FINISHED' not in bpy.ops.import_scene.gltf(filepath=str(root / 'import.glb')):
            raise ValueError('Import failed')
        if req.get('place'):
            told = place(scene, [o for o in bpy.data.objects if o not in before], req['place'])
    for part in spec.get('parts', []):
        edit(scene, part)
    if 'light' in spec:
        light(scene, spec['light'])
    if 'end' in spec:
        scene.frame_end = spec['end']
    if 'fps' in spec:
        scene.render.fps = spec['fps']
    if req['action'] == 'edit':
        scene.frame_set(scene.frame_start)
    if req['action'] not in ('sync', 'saved') or not scene.camera:
        frame(scene, spec.get('camera', {}))
    out = root / uuid.uuid4().hex
    out.mkdir()
    if 'FINISHED' not in bpy.ops.export_scene.gltf(filepath=str(out/'Scene.glb'), export_format='GLB',
            export_apply=True, export_animation_mode='SCENE', export_frame_range=True, use_active_scene=True,
            export_extras=True):
        raise ValueError('Could not export the preview.')
    thumbnail(scene, out/'Thumb.png')
    scene['idealize_preview'] = out.name
    if req['action'] != 'saved':
        if 'FINISHED' not in bpy.ops.wm.save_as_mainfile(filepath=str(working)):
            raise ValueError('Could not save Scene.blend.')
    import shutil
    shutil.copyfile(working, out/'Scene.blend')
    publish(root/'latest.json', dict(version=out.name, working=line_of(scene).name, versions=[
        dict(name=s.name, version=s['idealize_preview']) for s in versions() if s.get('idealize_preview')],
        stage=stage_of(scene), stages=[dict(stage=stage, version=s.get('idealize_preview')) for stage, s in stages(scene)]))
    bpy.ops.ed.undo_push(message="IDEalize edit")
    return dict(inspect(scene), version=out.name, **told)


def render(scene, req):
    if not scene.camera:
        raise ValueError('Create the scene first.')
    movie = req['action'] == 'movie'
    out = root / uuid.uuid4().hex
    out.mkdir()
    r = scene.render
    saved = (r.engine, r.filepath, r.resolution_x, r.resolution_y, r.resolution_percentage,
             r.image_settings.file_format, scene.cycles.samples, scene.frame_current, r.use_file_extension)
    try:
        r.engine = 'CYCLES'
        scene.cycles.samples = 4 if movie else 32
        r.resolution_x, r.resolution_y = (960, 540) if movie else STILL
        r.resolution_percentage = 100
        r.image_settings.file_format = 'PNG'
        r.use_file_extension = True
        r.filepath = str(out / ('frame' if movie else 'Still.png'))
        if 'FINISHED' not in bpy.ops.render.render(animation=movie, write_still=not movie):
            raise ValueError('Render cancelled.')
        return dict(version=out.name, fps=r.fps, start=scene.frame_start, camera=report(scene, scene.camera))
    finally:
        (r.engine, r.filepath, r.resolution_x, r.resolution_y, r.resolution_percentage,
         r.image_settings.file_format, scene.cycles.samples, current, r.use_file_extension) = saved
        scene.frame_set(current)


pending_save = False
processing = False


def manual_save(*_):
    global pending_save
    if not processing and Path(bpy.data.filepath) == working:
        pending_save = True


bpy.app.handlers.save_post.append(manual_save)


def poll():
    global pending_save, processing
    if pending_save and bpy.context.mode == 'OBJECT':
        pending_save = False
        try:
            run({'action': 'saved'})
        except Exception:
            traceback.print_exc()
        return .3
    for file in root.glob('*.request'):
        try:
            req = json.loads(file.read_text())
            file.unlink()
            if time.time() > req['expires']:
                continue
            processing = True
            result = run(req)
        except Exception as exc:
            traceback.print_exc()
            result = dict(error=str(exc))
        finally:
            processing = False
        publish(file.with_suffix('.reply'), result)
        break
    return .3


publish(root/'pid.json', os.getpid())
bpy.app.timers.register(poll, first_interval=.5)
