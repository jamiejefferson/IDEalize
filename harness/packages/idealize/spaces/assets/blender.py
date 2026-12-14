"""IDEalize runs this timer in a dedicated Blender window for one conversation."""
import bpy
import json
import math
import os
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


def edit(scene, spec):
    name = spec['name']
    obj = scene.objects.get(name)
    if spec.get('delete'):
        if not obj:
            raise ValueError('Missing part ' + name)
        bpy.data.objects.remove(obj, do_unlink=True)
        return
    if obj is None:
        obj = create(spec)
        obj.name = name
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
    if 'colour' in spec:
        mat = bpy.data.materials.new(name)
        rgb = bytes.fromhex(spec['colour'].lstrip('#'))
        mat.diffuse_color = (*(pow(v/255, 2.2) for v in rgb), 1)
        mat.metallic = spec.get('metal', 0)
        mat.roughness = spec.get('rough', .42)
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get('Principled BSDF')
        for key, value in [('Base Color', mat.diffuse_color), ('Metallic', mat.metallic), ('Roughness', mat.roughness)]:
            bsdf.inputs[key].default_value = value
        if obj.data.materials:
            if obj.data.users > 1:
                obj.data = obj.data.copy()
            obj.material_slots[0].link = 'DATA'
            obj.data.materials[0] = mat
        else:
            obj.data.materials.append(mat)
    if 'keys' in spec:
        obj.animation_data_clear()
        for key in spec['keys']:
            transform(obj, key)
    transform(obj, spec)


def frame(scene, camera):
    bpy.context.view_layer.update()
    points = [obj.matrix_world @ Vector(corner) for obj in scene.objects
              if obj.type in {'MESH', 'CURVE', 'FONT', 'SURFACE'} for corner in obj.bound_box]
    if not points:
        raise ValueError('Add geometry to the scene first.')
    centre = Vector([(min(a)+max(a))/2 for a in zip(*points)])
    radius = max(.01, max((p-centre).length for p in points))
    direction = Vector((1, -1.7, .7)).normalized()
    for area in bpy.context.screen.areas:
        if area.type == 'VIEW_3D':
            space = area.spaces.active
            space.shading.color_type = 'MATERIAL'
            space.shading.show_cavity = True
            view = space.region_3d
            view.view_location = centre
            view.view_distance = radius * 3
            area.tag_redraw()
    if not scene.camera:
        data = bpy.data.cameras.new("Studio camera")
        scene.camera = bpy.data.objects.new("Studio camera", data)
        scene.collection.objects.link(scene.camera)
        scene.camera['auto_frame'] = True
    cam = scene.camera
    last = cam.get('last_frame')
    if last and any(abs(a-b)>.0001 for a,b in zip(last,(*cam.location,*cam.rotation_euler,cam.data.lens))):
        cam['auto_frame'] = False
    if camera or cam.get('auto_frame'):
        cam.location = camera.get('at', centre + direction * radius * 4)
        cam.rotation_euler = (Vector(camera.get('target', centre)) - cam.location).to_track_quat('-Z', 'Y').to_euler()
        cam.data.lens = camera.get('lens', 45)
        cam['auto_frame'] = not camera
        cam['last_frame'] = [*cam.location, *cam.rotation_euler, cam.data.lens]
    if not any(o.type == 'LIGHT' for o in scene.objects):
        for i, rot in enumerate(((.45, -.6, -.5), (-.9, .8, .2))):
            light = bpy.data.lights.new('Studio', 'SUN')
            light.energy = (3, 1.5)[i]
            light.angle = .35
            obj = bpy.data.objects.new('Studio', light)
            scene.collection.objects.link(obj)
            obj.rotation_euler = rot
        scene.world.color = (.25, .25, .25)


def inspect(scene):
    return dict(parts=[dict(name=o.name, at=list(o.location), size=list(o.dimensions),
                            rotate=[math.degrees(v) for v in o.rotation_euler],
                            parent=o.parent.name if o.parent else None, selected=o.select_get())
                       for o in scene.objects][:500], end=scene.frame_end, fps=scene.render.fps)


def run(req):
    if bpy.data.filepath and Path(bpy.data.filepath) != working:
        raise ValueError('Return to Scene.blend in the linked window.')
    scene = bpy.context.scene
    if req['action'] == 'inspect':
        return inspect(scene)
    if bpy.context.mode != 'OBJECT':
        raise ValueError('Switch Blender to Object Mode and try again.')
    if req['action'] in ('still', 'movie'):
        return render(scene, req)
    spec = req.get('scene', {})
    bpy.ops.ed.undo_push(message="Before IDEalize edit")
    if req['action'] == 'import':
        if 'FINISHED' not in bpy.ops.import_scene.gltf(filepath=str(root / 'import.glb')):
            raise ValueError('Import failed')
    for part in spec.get('parts', []):
        edit(scene, part)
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
            export_apply=True, export_animation_mode='SCENE', export_frame_range=True, use_active_scene=True):
        raise ValueError('Could not export the preview.')
    if req['action'] != 'saved':
        if 'FINISHED' not in bpy.ops.wm.save_as_mainfile(filepath=str(working)):
            raise ValueError('Could not save Scene.blend.')
    import shutil
    shutil.copyfile(working, out/'Scene.blend')
    publish(root/'latest.json', dict(version=out.name))
    bpy.ops.ed.undo_push(message="IDEalize edit")
    return dict(inspect(scene), version=out.name)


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
        r.resolution_x, r.resolution_y = (960, 540) if movie else (1920, 1080)
        r.resolution_percentage = 100
        r.image_settings.file_format = 'PNG'
        r.use_file_extension = True
        r.filepath = str(out / ('frame' if movie else 'Still.png'))
        if 'FINISHED' not in bpy.ops.render.render(animation=movie, write_still=not movie):
            raise ValueError('Render cancelled.')
        return dict(version=out.name, fps=r.fps, start=scene.frame_start)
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
