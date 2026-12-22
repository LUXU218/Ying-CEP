"""Local After Effects animation bridge for Blender."""

from array import array
import hashlib
import json
import math
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile
import time

import bpy
from bpy_extras.anim_utils import animdata_get_channelbag_for_assigned_slot
from mathutils import Euler, Matrix, Vector

bl_info = {
    "name": "映 · After Effects",
    "author": "AeLocalizer",
    "version": (1, 0, 0),
    "blender": (5, 3, 0),
    "location": "3D View > Sidebar > 映",
    "category": "Animation",
}

# AE X/Y/Z map to Blender X/-Z/Y. Camera-local Y points up and -Z looks forward.
BASIS = Matrix(((1, 0, 0), (0, 0, 1), (0, -1, 0)))
TO_AE = BASIS.transposed()
CAMERA_AXES = BASIS @ BASIS
CAMERA_FORWARD = TO_AE.to_quaternion()
CAMERA_PARENT = BASIS.to_quaternion()
LINEAR = bpy.types.Keyframe.bl_rna.properties["interpolation"].enum_items["LINEAR"].value
KEY = "ying_ae_id"
BOUND = "映 · AE"
_live = None


def folder(scene):
    if not scene.ying_path:
        raise ValueError("请先选择 AE 联动目录")
    path = Path(bpy.path.abspath(scene.ying_path)).resolve()
    if not path.is_dir():
        raise ValueError("联动目录不存在")
    return path


def read_packet(root):
    data = json.loads((root / "ying-scene.json").read_text(encoding="utf-8-sig"))
    if (data["version"] != 1 or not data["layers"] or not 1 <= data["first"] <= data["last"] <= 1048574
            or not 1 <= data["fps"] <= 999 or not 4 <= data["w"] <= 65536 or not 4 <= data["h"] <= 65536):
        raise ValueError("合成版本、帧率、画幅或工作区无效")
    layers = {item["id"]: item for item in data["layers"]}
    if len(layers) != len(data["layers"]):
        raise ValueError("图层标识重复")
    checked = {0}
    length = data["last"] - data["first"] + 1
    for item in layers.values():
        parent = item["parent"]
        visited = {item["id"]}
        while parent not in checked:
            if parent in visited or parent not in layers:
                raise ValueError("图层父级无效")
            visited.add(parent)
            parent = layers[parent]["parent"]
        checked.update(visited)
        if len(item["samples"]) not in (1, length):
            raise ValueError("工作区采样不完整")
        if "image" in item:
            path = Path(item["image"]["path"])
            if path.suffix.lower() not in {".png", ".jpg", ".jpeg", ".tif", ".tiff", ".exr"} or not path.is_file():
                raise ValueError(f"无法读取图片 {path}")
    return data


def scene_id(packet):
    return hashlib.sha256((packet["project"] + "\n" + str(packet["comp"])).encode()).hexdigest()[:24]


def ae_rotation(angles):
    return Euler(tuple(map(math.radians, angles)), "XYZ").to_quaternion()


def transform_channels(item, parent, center, unit):
    samples = item["samples"]
    camera_parent = parent and parent["camera"]
    axes = CAMERA_AXES if camera_parent else BASIS
    anchors = parent["samples"] if parent and not camera_parent else ()
    if anchors and len(samples) == 1 and all(s["a"] == anchors[0]["a"] for s in anchors):
        anchors = anchors[:1]
    origin = Vector() if parent else center
    positions, rotations, scales = [], [], []
    # A moving parent anchor affects a static child's position, never its local rotation or scale.
    for i in range(max(len(samples), len(anchors))):
        sample = samples[i % len(samples)]
        if anchors:
            origin = Vector(anchors[i % len(anchors)]["a"])
        positions.append(axes @ (Vector(sample["p"]) - origin) / unit)
    for sample in samples:
        q = ae_rotation((sample.get("rx", 0), sample.get("ry", 0), sample["rz"]))
        if any(sample.get("o", ())):
            q = ae_rotation(sample["o"]) @ q
        # A change of basis transforms the quaternion's vector part. Cameras use X/-Y/-Z locally.
        if item["camera"]:
            q.y, q.z = -q.y, -q.z
            aim = CAMERA_FORWARD
            if "poi" in sample:
                direction = BASIS @ (Vector(sample["poi"]) - Vector(sample["p"]))
                if direction.length < 1e-6:
                    raise ValueError("相机位置与目标点重合")
                aim = direction.to_track_quat("-Z", "Y")
            q = aim @ q
        else:
            q.y, q.z = q.z, -q.y
        if camera_parent:
            q = CAMERA_PARENT @ q
        q.normalize()
        if rotations and q.dot(rotations[-1]) < 0:
            q.negate()
        rotations.append(q)
        x, y, z = sample.get("s", (100, 100, 100))
        scales.append((x / 100, z / 100, y / 100))
    return {"location": positions, "rotation_quaternion": rotations, "scale": scales}


def animate(obj, channels, first, identity):
    """Only replace actions created for this exact bridge object."""
    old = obj.animation_data and obj.animation_data.action
    if old and old.get(KEY) != identity:
        raise ValueError(f"{obj.name} 已使用其他动画，请先保留副本并解除动画关联")
    action = bpy.data.actions.new("AE · " + obj.name)
    action[KEY] = identity
    obj.animation_data_create().action = action
    try:
        for path, values in channels.items():
            for index, start in enumerate(values[0]):
                curve = action.fcurve_ensure_for_datablock(obj, path, index=index)
                points = curve.keyframe_points
                series = values[:1] if all(v[index] == start for v in values) else values
                points.add(len(series))
                coords = array("f", (n for frame, v in enumerate(series, first) for n in (frame, v[index])))
                points.foreach_set("co", coords)
                points.foreach_set("interpolation", array("b", [LINEAR]) * len(series))
                curve.update()
    except (ValueError, TypeError, RuntimeError):
        obj.animation_data.action = old
        bpy.data.actions.remove(action)
        raise
    if old and old.users == 0:
        bpy.data.actions.remove(old)


def get_object(scene, lookup, key, name, kind, make):
    obj = lookup.get(key)
    if not obj:
        obj = bpy.data.objects.new("AE · " + name, make())
        obj[KEY] = key
        scene.collection.objects.link(obj)
    if obj.type != kind or not obj.is_editable or len(obj.users_scene) != 1:
        raise ValueError(f"{obj.name} 已修改类型、被链接或跨场景共享")
    if obj.data and obj.data.users > 1:
        raise ValueError(f"{obj.name} 已共享数据，请先独立化")
    return obj


def plane_data(name, image, unit):
    mesh = bpy.data.meshes.new(name)
    w, h = image["w"] / unit, image["h"] / unit
    mesh.from_pydata([(0, 0, 0), (0, 0, -h), (w, 0, -h), (w, 0, 0)], [], [(0, 1, 2, 3)])
    uv = mesh.uv_layers.new()
    for loop, point in zip(uv.data, [(0, 1), (0, 0), (1, 0), (1, 1)]):
        loop.uv = point
    mat = bpy.data.materials.new(name)
    mat.use_nodes = True
    nodes, links = mat.node_tree.nodes, mat.node_tree.links
    nodes.clear()
    texture = nodes.new("ShaderNodeTexImage")
    texture.image = bpy.data.images.load(image["path"], check_existing=True)
    emit = nodes.new("ShaderNodeEmission")
    alpha = nodes.new("ShaderNodeBsdfTransparent")
    mix = nodes.new("ShaderNodeMixShader")
    output = nodes.new("ShaderNodeOutputMaterial")
    links.new(texture.outputs["Color"], emit.inputs["Color"])
    links.new(texture.outputs["Alpha"], mix.inputs[0])
    links.new(alpha.outputs[0], mix.inputs[1])
    links.new(emit.outputs[0], mix.inputs[2])
    links.new(mix.outputs[0], output.inputs["Surface"])
    mesh.materials.append(mat)
    return mesh


def remove_artwork_child(scene, lookup, key):
    old = lookup.pop(key, None)
    if old is None:
        return
    if not old.is_editable or len(old.users_scene) > 1:
        # 对象跨场景共享或不可编辑时，只从当前场景解除链接，绝不从全局 bpy.data.objects 删除。
        scene_collections = {scene.collection, *scene.collection.children_recursive}
        for col in list(old.users_collection):
            if col in scene_collections:
                col.objects.unlink(old)
        return
    data = old.data
    kind = old.type
    bpy.data.objects.remove(old, do_unlink=True)
    if data is not None and not data.users:
        if kind == "CURVE":
            bpy.data.curves.remove(data)
        elif kind == "MESH":
            bpy.data.meshes.remove(data)


def artwork(scene, lookup, obj, item, first):
    unit = scene.ying_unit
    has_paths = bool(item.get("paths"))
    has_image = "image" in item
    paths_key = obj[KEY] + "/paths"
    image_key = obj[KEY] + "/image"
    if not has_paths:
        remove_artwork_child(scene, lookup, paths_key)
    if not has_image:
        remove_artwork_child(scene, lookup, image_key)
    if not has_paths and not has_image:
        return
    origin = [BASIS @ -Vector(sample["a"]) / unit for sample in item["samples"]]

    def attach(child):
        child.parent = obj
        animate(child, {"location": origin}, first, child[KEY])

    if has_paths:
        child = get_object(scene, lookup, paths_key, item["name"] + " · 路径", "CURVE",
                           lambda: bpy.data.curves.new(item["name"], "CURVE"))
        attach(child)
        child.rotation_euler = (math.pi / 2, 0, 0)
        curve = child.data
        curve.dimensions = "2D"
        curve.fill_mode = "BOTH"
        curve.extrude = scene.ying_depth / (2 * unit)
        curve.splines.clear()
        for path in item["paths"]:
            spline = curve.splines.new("BEZIER")
            spline.bezier_points.add(len(path["points"]) - 1)
            spline.use_cyclic_u = path["closed"]
            for point, handles in zip(spline.bezier_points, path["points"]):
                point.handle_left_type = point.handle_right_type = "FREE"
                point.co, point.handle_left, point.handle_right = [
                    (x / unit, -y / unit, 0) for x, y in handles]
    if has_image:
        image = item["image"]
        spec = json.dumps([image, unit], sort_keys=True)
        child = get_object(scene, lookup, image_key, item["name"] + " · 图片", "MESH",
                           lambda: plane_data(item["name"], image, unit))
        if child.get("ying_image", spec) != spec:
            previous = child.data
            child.data = plane_data(item["name"], image, unit)
            if not previous.users:
                bpy.data.meshes.remove(previous)
        child["ying_image"] = spec
        attach(child)


def match_size(render, data):
    render.resolution_x, render.resolution_y = data["w"], data["h"]
    render.resolution_percentage = 100
    render.pixel_aspect_x = render.pixel_aspect_y = 1


def sensor_width(samples, width):
    # Blender clamps focal length to 1 mm. Choose one sensor for the whole zoom curve before editing.
    limits = bpy.types.Camera.bl_rna.properties
    minimum = min(s["zoom"] for s in samples)
    if not minimum >= width / limits["sensor_width"].hard_max:
        raise ValueError("相机缩放过小，无法匹配视角")
    sensor = max(36.0, width / minimum)
    if max(s["zoom"] for s in samples) * sensor / width > limits["lens"].hard_max:
        raise ValueError("相机缩放过大，无法匹配视角")
    return sensor


def apply_packet(scene, data):
    prefix = scene_id(data) + "/"
    lookup = {}
    for obj in scene.objects:
        key = obj.get(KEY)
        if isinstance(key, str) and key.startswith(prefix):
            if key in lookup:
                raise ValueError(f"重复的联动对象 {obj.name}，请先将副本解除联动")
            lookup[key] = obj
    center = Vector((data["w"] / 2, data["h"] / 2, 0))
    targets = {}
    layers = {item["id"]: item for item in data["layers"]}
    sensors = {lid: sensor_width(item["samples"], data["w"]) for lid, item in layers.items() if item["camera"]}
    for lid, item in layers.items():
        camera = item["camera"]
        targets[lid] = get_object(scene, lookup, prefix + str(lid), item["name"], "CAMERA" if camera else "EMPTY",
                                  lambda: bpy.data.cameras.new(item["name"]) if camera else None)
    for lid, item in layers.items():
        obj = targets[lid]
        parent_id = item["parent"]
        obj.parent = targets.get(parent_id)
        obj.matrix_parent_inverse = Matrix.Identity(4)
        obj.rotation_mode = "QUATERNION"
        samples = item["samples"]
        channels = transform_channels(item, layers.get(parent_id), center, scene.ying_unit)
        for i, name in enumerate(item["controls"]):
            key = f"AE_{i + 1}"
            obj[key] = float(samples[0][f"v{i}"])
            obj.id_properties_ui(key).update(description=name)
            channels[f'["{key}"]'] = [(s[f"v{i}"],) for s in samples]
        animate(obj, channels, data["first"], obj[KEY])
        if item["camera"]:
            cam = obj.data
            cam.type = "PERSP"
            cam.shift_x = cam.shift_y = 0
            cam.sensor_fit = "HORIZONTAL"
            cam.sensor_width = sensors[lid]
            factor = cam.sensor_width / data["w"]
            lenses = [(s["zoom"] * factor,) for s in samples]
            animate(cam, {"lens": lenses}, data["first"], obj[KEY])
            if scene.ying_camera:
                scene.camera = obj
        else:
            artwork(scene, lookup, obj, item, data["first"])
    if scene.ying_timeline:
        render = scene.render
        render.fps = round(data["fps"])
        render.fps_base = render.fps / data["fps"]
        match_size(render, data)
        scene.frame_start, scene.frame_end = data["first"], data["last"]
    scene.frame_set(scene.frame_current, subframe=scene.frame_subframe)
    if scene.ying_target not in targets.values():
        scene.ying_target = next((o for o in targets.values() if o.type == "EMPTY"), next(iter(targets.values())))
    return len(targets)


def write_back(path, data, rows):
    with NamedTemporaryFile("w", dir=path.parent, encoding="utf-8", delete_on_close=False) as output:
        output.write(f"YING1\t{data['project']}\t{data['comp']}\t")
        for row in rows:
            output.write("\t".join(map(str, row)) + "\n")
        output.close()
        Path(output.name).replace(path)


def camera_zoom(cam, w, h):
    if cam.type != "PERSP" or cam.shift_x or cam.shift_y:
        raise ValueError("仅支持无偏移的透视相机")
    if cam.sensor_fit == "VERTICAL":
        return cam.lens * h / cam.sensor_height
    return cam.lens * (max(w, h) if cam.sensor_fit == "AUTO" else w) / cam.sensor_width


def send_motion(context):
    obj, scene = context.object, context.scene
    if obj is None:
        raise ValueError("请选中要回传的对象")
    root = folder(scene)
    data = read_packet(root)
    if abs(scene.render.fps / scene.render.fps_base - data["fps"]) > 0.001:
        raise ValueError("请先匹配 AE 帧率")
    del data["layers"]
    camera = obj.type == "CAMERA"
    world_to_ae = TO_AE.to_4x4()
    axes = (CAMERA_AXES if camera else BASIS).to_4x4()
    w, h = data["w"], data["h"]
    center = Vector((w / 2, h / 2, 0))
    graph = context.evaluated_depsgraph_get()
    unit = scene.ying_unit
    current, sub = scene.frame_current, scene.frame_subframe

    def rows():
        yield w, h, data["fps"], obj.type
        previous = None
        for frame in range(data["first"], data["last"] + 1):
            scene.frame_set(frame)
            evaluated = obj.evaluated_get(graph)
            position, rotation, size = (world_to_ae @ evaluated.matrix_world @ axes).decompose()
            p = position * unit + center
            previous = rotation.to_euler("XYZ", previous) if previous else rotation.to_euler("XYZ")
            zoom = camera_zoom(evaluated.data, w, h) if camera else 0
            yield frame, *p, *map(math.degrees, previous), size.x * 100, size.y * 100, size.z * 100, zoom

    try:
        write_back(root / "ying-motion.tsv", data, rows())
    finally:
        scene.frame_set(current, subframe=sub)


def render_frame(scene):
    root = folder(scene)
    data = read_packet(root)
    del data["layers"]
    if not scene.camera:
        raise ValueError("请先设置场景相机")
    if not data["first"] <= scene.frame_current <= data["last"]:
        raise ValueError("请先移动到 AE 工作区内")
    image = root / f"ying-{time.time_ns()}.png"
    # Render in a temporary scene so the user's film, format and output path stay intact.
    copy = scene.copy()
    try:
        render = copy.render
        render.filepath = str(image)
        match_size(render, data)
        render.film_transparent = True
        render.use_border = False
        render.use_compositing = render.use_sequencer = False
        render.image_settings.media_type = "IMAGE"
        render.image_settings.file_format = "PNG"
        render.image_settings.color_mode = "RGBA"
        if "FINISHED" not in bpy.ops.render.render(scene=copy.name, write_still=True) or not image.is_file():
            raise RuntimeError("渲染未完成")
    finally:
        bpy.data.scenes.remove(copy)
    write_back(root / "ying-render.tsv", data, [(image.name, scene.frame_current)])


def binding(obj):
    return next((c for c in obj.constraints if c.type == "COPY_TRANSFORMS" and c.name == BOUND
                 and c.target and c.target.get(KEY)), None)


def bind(scene, obj):
    target = scene.ying_target
    if not obj or not target or obj.get(KEY) or not target.get(KEY) or target.name not in scene.objects:
        raise ValueError("请选择控制对象和要绑定的原模型")
    constraint = binding(obj)
    if constraint and constraint.target != target:
        raise ValueError("请先解除原模型绑定")
    if not constraint:
        if obj.constraints.get(BOUND):
            raise ValueError("对象已有同名约束")
        constraint = obj.constraints.new("COPY_TRANSFORMS")
        constraint.name = BOUND
    constraint.target = target


def link_nodes(obj):
    constraint = obj and binding(obj)
    if not constraint:
        raise ValueError("请先绑定模型")
    target = constraint.target
    controls = {}
    # Removed sliders can leave custom properties in saved scenes. Only bind active curves.
    bag = animdata_get_channelbag_for_assigned_slot(target.animation_data)
    for curve in bag.fcurves if bag else ():
        if curve.data_path.startswith('["AE_') and curve.data_path[5:-2].isdigit():
            key = curve.data_path[2:-2]
            label = target.id_properties_ui(key).as_dict().get("description")
            if label in controls:
                raise ValueError("请为 AE 滑块设置不同名称")
            controls[label] = key
    links = []
    for modifier in obj.modifiers:
        if modifier.type != "NODES" or not modifier.node_group:
            continue
        for socket in modifier.node_group.interface.items_tree:
            if (socket.item_type == "SOCKET" and socket.in_out == "INPUT"
                    and socket.socket_type == "NodeSocketFloat" and socket.name in controls):
                path = getattr(modifier.properties.inputs, socket.identifier).path_from_id("value")
                if obj.animation_data and (obj.animation_data.drivers.find(path) or obj.animation_data.action
                                           or obj.animation_data.nla_tracks):
                    raise ValueError("模型已有驱动或动画，请保留原动画并手动关联滑块")
                links.append((path, controls[socket.name]))
    if not links:
        raise ValueError("没有找到与 AE 滑块同名的几何节点浮点输入")
    for path, key in links:
        driver = obj.driver_add(path).driver
        driver.type = "AVERAGE"
        var = driver.variables.new()
        var.name = "ying_ae"
        var.targets[0].id = target
        var.targets[0].data_path = f'["{key}"]'


def unbind(obj):
    constraint = obj and binding(obj)
    if not constraint:
        raise ValueError("所选对象未绑定")
    if obj.animation_data:
        for fcurve in list(obj.animation_data.drivers):
            variables = fcurve.driver.variables
            if (len(variables) == 1 and variables[0].name == "ying_ae"
                    and variables[0].targets[0].id == constraint.target and fcurve.data_path.startswith("modifiers[")):
                obj.driver_remove(fcurve.data_path)
    obj.constraints.remove(constraint)


def pause():
    global _live
    _live = None
    if bpy.app.timers.is_registered(poll):
        bpy.app.timers.unregister(poll)


def sync(state):
    scene = state["scene"]
    root = folder(scene)
    path = root / "ying-scene.json"
    if not path.is_file():
        scene.ying_status = "等待 AE 发送工作区"
        return
    stamp = (str(path), path.stat().st_mtime_ns, scene.ying_unit, scene.ying_depth,
             scene.ying_timeline, scene.ying_camera)
    if state.get("stamp") != stamp:
        packet = read_packet(root)
        count = apply_packet(scene, packet)
        state.update(stamp=stamp, source=[packet["project"], packet["comp"]],
                     snapshot=packet.get("snapshot"), cursor=None)
        scene.ying_status = f"已同步 {count} 层"
    frame = root / "ying-frame.json"
    if not scene.ying_follow:
        state["cursor"] = None
    elif frame.is_file():
        cursor = frame.stat().st_mtime_ns
        if cursor != state.get("cursor"):
            pos = json.loads(frame.read_text(encoding="utf-8-sig"))
            state["cursor"] = cursor
            if pos[:2] == state["source"] and (pos[3] if len(pos) > 3 else None) == state["snapshot"]:
                if scene.frame_current != pos[2] or scene.frame_subframe:
                    scene.frame_set(pos[2])


ERRORS = (ValueError, RuntimeError, TypeError, AttributeError, ReferenceError, KeyError, IndexError,
          OverflowError, OSError)


def poll():
    global _live
    if not _live:
        return None
    if bpy.app.is_job_running("RENDER") or bpy.context.mode != "OBJECT":
        return 0.3
    try:
        if bpy.context.scene != _live["scene"]:
            bpy.context.scene.ying_status = "场景切换，联动已暂停"
            _live = None
            return None
        sync(_live)
    except FileNotFoundError as exc:
        # AE replaces its snapshot in two filesystem operations.
        bpy.context.scene.ying_status = f"等待读取 {exc.filename}"
    except ERRORS as exc:
        bpy.context.scene.ying_status = f"已暂停 · {exc}"
        _live = None
        return None
    return 0.2


COMMANDS = {
    "BIND": ("绑定所选模型", "模型已绑定", lambda c: bind(c.scene, c.object)),
    "UNBIND": ("解除绑定", "已解除绑定", lambda c: unbind(c.object)),
    "NODES": ("关联同名几何节点输入", "已关联几何节点", lambda c: link_nodes(c.object)),
    "SEND": ("回传运动", "运动已回传", send_motion),
    "RENDER": ("渲染当前帧", "PNG 已回传", lambda c: render_frame(c.scene)),
}


class YING_OT_bridge(bpy.types.Operator):
    bl_idname = "ying.ae_bridge"
    bl_label = "映 · After Effects"
    bl_options = {"UNDO"}

    command: bpy.props.StringProperty()

    @classmethod
    def poll(cls, context):
        return context.mode == "OBJECT" and not bpy.app.is_job_running("RENDER")

    def execute(self, context):
        global _live
        scene = context.scene
        try:
            if self.command in ("LIVE", "READ", "PAUSE"):
                pause()
                if self.command == "PAUSE":
                    scene.ying_status = "已暂停"
                    return {"FINISHED"}
                state = {"scene": scene}
                sync(state)
                if self.command == "LIVE":
                    _live = state
                    bpy.app.timers.register(poll, first_interval=0.2)
                elif not state.get("stamp"):
                    raise ValueError("请先在 AE 发送图层")
                return {"FINISHED"}
            if self.command not in COMMANDS:
                raise ValueError("不支持的联动操作")
            _, message, run = COMMANDS[self.command]
            run(context)
            scene.ying_status = message
        except ERRORS as exc:
            scene.ying_status = str(exc)
            self.report({"ERROR"}, str(exc))
            return {"CANCELLED"}
        return {"FINISHED"}


class YING_PT_bridge(bpy.types.Panel):
    bl_idname = "YING_PT_bridge"
    bl_label = "After Effects"
    bl_category = "映"
    bl_space_type = "VIEW_3D"
    bl_region_type = "UI"

    def draw(self, context):
        scene = context.scene
        layout = self.layout
        for prop in ("ying_path", "ying_unit", "ying_depth", "ying_timeline"):
            layout.prop(scene, prop)
        row = layout.row()
        row.prop(scene, "ying_camera")
        row.prop(scene, "ying_follow")
        row = layout.row(align=True)
        if _live and bpy.app.timers.is_registered(poll):
            row.operator("ying.ae_bridge", text="暂停联动", icon="PAUSE").command = "PAUSE"
        else:
            row.operator("ying.ae_bridge", text="自动接收", icon="PLAY").command = "LIVE"
        row.operator("ying.ae_bridge", text="读取一次").command = "READ"
        layout.separator()
        layout.prop(scene, "ying_target")
        for group in (("BIND", "UNBIND"), ("NODES",), ("SEND", "RENDER")):
            row = layout.row(align=True)
            for key in group:
                row.operator("ying.ae_bridge", text=COMMANDS[key][0]).command = key
        if scene.ying_status:
            layout.label(text=scene.ying_status)


def is_target(scene, obj):
    return obj.type in {"EMPTY", "CAMERA"} and bool(obj.get(KEY)) and obj.name in scene.objects


def register():
    bpy.utils.register_class(YING_OT_bridge)
    bpy.utils.register_class(YING_PT_bridge)
    scene = bpy.types.Scene
    scene.ying_path = bpy.props.StringProperty(name="联动目录", subtype="DIR_PATH")
    scene.ying_unit = bpy.props.FloatProperty(name="像素 / 单位", default=100, min=0.01)
    scene.ying_depth = bpy.props.FloatProperty(name="路径厚度 (px)", default=10, min=0)
    scene.ying_timeline = bpy.props.BoolProperty(name="匹配 AE 帧率、工作区与画幅", default=True)
    scene.ying_camera = bpy.props.BoolProperty(name="使用 AE 相机", default=False)
    scene.ying_follow = bpy.props.BoolProperty(name="跟随时间", default=True)
    scene.ying_target = bpy.props.PointerProperty(name="控制对象", type=bpy.types.Object, poll=is_target)
    scene.ying_status = bpy.props.StringProperty(options={"SKIP_SAVE"})


def unregister():
    pause()
    for prop in ("path", "unit", "depth", "timeline", "camera", "follow", "target", "status"):
        delattr(bpy.types.Scene, "ying_" + prop)
    bpy.utils.unregister_class(YING_PT_bridge)
    bpy.utils.unregister_class(YING_OT_bridge)


def pair(directory, mode):
    scene = bpy.context.scene
    scene.ying_path = str(Path(directory).resolve())
    scene.ying_camera = True
    if "FINISHED" not in bpy.ops.ying.ae_bridge(command="LIVE"):
        raise RuntimeError(scene.ying_status or "请进入物体模式后点击自动接收")
    if mode == "demo" and scene.ying_target and scene.ying_target.type == "EMPTY":
        bind(scene, bpy.context.object)
        bpy.context.view_layer.update()
    if bpy.app.background:
        return
    for area in bpy.context.screen.areas:
        if area.type == "VIEW_3D":
            area.spaces.active.show_region_ui = True

    def show_panel():
        for area in bpy.context.screen.areas:
            if area.type == "VIEW_3D":
                region = next((r for r in area.regions if r.type == "UI"), None)
                if region:
                    try:
                        region.active_panel_category = "映"
                    except (RuntimeError, TypeError, AttributeError) as error:
                        print(f"请手动选择侧栏中的映面板：{error}")
        return None

    bpy.app.timers.register(show_panel, first_interval=0.5)


if __name__ == "__main__":
    register()
    if "--" in sys.argv:
        arguments = sys.argv[sys.argv.index("--") + 1:]
        if len(arguments) == 3 and arguments[0] == "--ying-pair":
            pair(arguments[1], arguments[2])
