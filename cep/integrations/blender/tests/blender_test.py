"""Run from Blender factory startup with a snapshot made by bridge.test.cjs."""
import json
import math
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

import bpy
from mathutils import Vector

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ying_blender as y


def near(actual, expected):
    assert (Vector(actual) - Vector(expected)).length < 1e-5, (actual, expected)


y.register()
scene = bpy.context.scene
root = Path(sys.argv[-1]) / "YingBlender"
scene.ying_path = str(root)
scene.ying_camera = True
cube = bpy.context.object
cube.location = (4, 5, 6)
cube.keyframe_insert("location", frame=1)
original = cube.animation_data.action
assert bpy.ops.ying.ae_bridge(command="LIVE") == {"FINISHED"}
assert bpy.app.timers.is_registered(y.poll)
assert scene.frame_current == 2 and scene.frame_end == 3
assert abs(scene.render.fps / scene.render.fps_base - 24000 / 1001) < 1e-5
assert scene.render.resolution_x == 1920
control = scene.ying_target
camera = scene.camera
near(camera.location, (0, -10, 0))
near(camera.matrix_world.to_quaternion() @ Vector((0, 0, -1)), (0, 1, 0))
assert abs(camera.data.lens - 27) < 1e-5, camera.data.lens
near(control.location, (1, 1, -0.5))
near(control.scale, (1, 2, 1.5))
assert control["AE_1"] == 2, control["AE_1"]
assert bpy.ops.ying.ae_bridge(command="BIND") == {"FINISHED"}
count = len(bpy.data.objects), len(bpy.data.actions)
assert bpy.ops.ying.ae_bridge(command="READ") == {"FINISHED"}
assert not bpy.app.timers.is_registered(y.poll)
assert count == (len(bpy.data.objects), len(bpy.data.actions))
scene.frame_set(3)
near(cube.matrix_world.translation, (2, 2, -1))
near(cube.matrix_world.to_quaternion() @ Vector((1, 0, 0)), (0, 0, -1))
assert cube.animation_data.action == original
y.send_motion(bpy.context)
y.unbind(cube)
scene.frame_set(1)
near(cube.matrix_world.translation, (4, 5, 6))
print("PASS: live, FPS, frame, camera, model, animation, duplicate sync, motion return, unbind")

model = bpy.data.objects.new("Geometry", cube.data)
scene.collection.objects.link(model)
mod = model.modifiers.new("Geometry", "NODES")
group = bpy.data.node_groups.new("AE", "GeometryNodeTree")
mod.node_group = group
radius = group.interface.new_socket(name="Radius", in_out="INPUT", socket_type="NodeSocketFloat")
group.interface.new_socket(name="Geometry", in_out="OUTPUT", socket_type="NodeSocketGeometry")
output = group.nodes.new("NodeGroupOutput")
inputs = group.nodes.new("NodeGroupInput")
sphere = group.nodes.new("GeometryNodeMeshIcoSphere")
group.links.new(inputs.outputs["Radius"], sphere.inputs["Radius"])
group.links.new(sphere.outputs[0], output.inputs[0])
y.bind(scene, model)
# A previous snapshot may have had a second slider with the same name.
control["AE_2"] = 99.0
control.id_properties_ui("AE_2").update(description="Radius")
y.link_nodes(model)
scene.frame_set(3)
assert abs(getattr(model.evaluated_get(bpy.context.evaluated_depsgraph_get()).modifiers[0].properties.inputs, radius.identifier).value - 3) < 1e-5
evaluated = model.evaluated_get(bpy.context.evaluated_depsgraph_get())
assert abs(evaluated.data.vertices[0].co.length - 3) < 1e-5
y.unbind(model)
assert not model.animation_data.drivers
model.hide_render = True
print("PASS: geometry node input driven by AE slider and unlinked")

packet = y.read_packet(root)
test_image = bpy.data.images.new("Foreground", width=8, height=8)
test_image.filepath_raw = str(root / "foreground.png")
test_image.file_format = "PNG"
test_image.save()
item = packet["layers"][0]
item["image"] = {"path":test_image.filepath_raw, "w":8, "h":8}
item["paths"] = [{"closed":True, "points":[[point]*3 for point in [(0,0),(200,0),(0,200)]]}]
y.apply_packet(scene, packet)
amount = len(bpy.data.objects)
y.apply_packet(scene, packet)
assert amount == len(bpy.data.objects)
curve = next(o for o in scene.objects if o.get(y.KEY,"").endswith("/paths"))
plane = next(o for o in scene.objects if o.get(y.KEY,"").endswith("/image"))
assert abs(curve.data.extrude - .05) < 1e-5
assert len(curve.data.splines[0].bezier_points) == 3
assert len(plane.data.materials) == 1 and len(plane.data.vertices) == 4
print("PASS: extruded paths and textured planes")
scene.frame_set(2)
scene.render.engine = "CYCLES"
scene.cycles.samples = 1
scene.cycles.use_denoising = False
scene.cycles.device = "CPU"
old_path = scene.render.filepath
y.render_frame(scene)
assert old_path == scene.render.filepath
assert (root / "ying-render.tsv").is_file()
assert next(root.glob("ying-*.png")).read_bytes().startswith(b"\x89PNG")
print("PASS: transparent PNG return and scene restoration")
for version in (17, 18):
    source = root.parent / ("legacy" + str(version)) / "YingBlender"
    scene.ying_path = str(source)
    state = {"scene": scene}
    y.sync(state)
    current = y.read_packet(source)
    names = [y.scene_id(current) + "/" + layer["id"] for layer in current["layers"]]
    proxies = {o[y.KEY]: o for o in scene.objects if o.get(y.KEY)}
    child, parent, camera = [proxies[key] for key in names]
    assert child.parent == parent
    assert scene.frame_current == 2
    near(child.matrix_world.translation, (1, 1, -0.5))
    assert child["AE_1"] == 2
    assert camera == scene.camera and abs(camera.data.lens - 27) < 1e-5
    point = proxies[names[0] + "/paths"].data.splines[0].bezier_points[1]
    near(point.co, (2.02, -0.03, 0))
    n_objects = len(scene.objects)
    y.apply_packet(scene, current)
    assert len(scene.objects) == n_objects
    scene.frame_set(3)
    state.update(snapshot="another-snapshot", cursor=None)
    y.sync(state)
    assert scene.frame_current == 3
    print(f"PASS: AE {version} session IDs, parent, separated XYZ, slider, camera, path, stale cursor")

with TemporaryDirectory(dir=root) as directory:
    scene.ying_path = directory
    start = 11
    layers = []

    def layer(key, samples, parent=0):
        layers.append(dict(id=key, name=str(key), parent=parent, camera="zoom" in samples[0],
                           controls=[], samples=samples))

    layer(1, [dict(p=[960, 540, 0], a=[20 * i, 40 * i, 10 * i], s=[200, 100, 50], rz=90) for i in range(3)])
    layer(2, [dict(p=[100, 40, 20], a=[0, 0, 0], rz=0)], parent=1)
    layer(3, [dict(p=[960, 540, -1000], rx=10, ry=-15, rz=30, zoom=z) for z in (12, 75, 200)])
    layer(4, [dict(p=[100, 50, 200], a=[0, 0, 0], rz=0)], parent=3)
    layer(5, [dict(p=[1110, 600, 200], a=[0, 0, 0], s=[150, 80, 200], rx=10, ry=-15, rz=30)])
    packet = dict(version=1, project="回传.aep", comp=8, w=1920, h=1080, fps=30000 / 1001,
                  first=start, last=start + 2, layers=layers)
    output = Path(directory) / "ying-motion.tsv"
    (output.parent / "ying-scene.json").write_text(json.dumps(packet), encoding="utf-8")
    scene.frame_set(start, subframe=.5)
    y.apply_packet(scene, packet)
    assert (scene.frame_start, scene.frame_end, scene.frame_subframe) == (11, 13, .5)
    assert abs(scene.render.fps / scene.render.fps_base - packet["fps"]) < 1e-5
    prefix = y.scene_id(packet) + "/"
    objects = {o[y.KEY]: o for o in scene.objects if o.get(y.KEY)}
    near(objects[prefix + "2"].matrix_world.translation, (-.2, .075, -1.8))
    camera = objects[prefix + "3"]
    relative = camera.matrix_world.inverted() @ objects[prefix + "4"].matrix_world
    near(relative.translation, (1, -.5, -2))
    near(relative.to_quaternion() @ Vector((0, 1, 0)), (0, 0, -1))

    for key in (5, 3):
        bpy.context.view_layer.objects.active = objects[prefix + str(key)]
        y.send_motion(bpy.context)
        assert scene.frame_current == start and scene.frame_subframe == .5
        header, *rows = output.read_text(encoding="utf-8").splitlines()
        assert header.split("\t")[1] == packet["project"]
        assert len(rows) == 3
        for i, row in enumerate(rows):
            values = list(map(float, row.split("\t")))
            sample = layers[key - 1]["samples"][i if key == 3 else 0]
            assert values[0] == start + i
            assert math.dist(values[1:4], sample["p"]) < 1e-5
            assert math.dist(values[4:7], (10, -15, 30)) < 1e-5
            assert math.dist(values[7:10], sample.get("s", (100, 100, 100))) < 1e-5
            assert abs(values[10] - sample.get("zoom", 0)) < 1e-5
    parent_action = objects[prefix + "1"].animation_data.action
    for invalid in (0, 1e-36, 1e40):
        layers[2]["samples"][1]["zoom"] = invalid
        try:
            y.apply_packet(scene, packet)
        except ValueError as error:
            assert "相机缩放" in str(error)
            assert objects[prefix + "1"].animation_data.action == parent_action
        else:
            raise AssertionError("Unsupported zoom was silently clamped")
    print("PASS: moving anchors, camera children, subframes, XYZ/scale/zoom return at 30000/1001")
y.unregister()
