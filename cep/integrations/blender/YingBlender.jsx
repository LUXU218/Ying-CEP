// ExtendScript ES3. The global handle keeps palette callbacks alive between CEP calls.
(function (host) {
    if ($.global.yingBlender && $.global.yingBlender.window.visible) {
        $.global.yingBlender.window.show();
        return;
    }

    function encode(value) {
        if (value === null) return "null";
        if (typeof value === "string") {
            return '"' + value.replace(/[\\"\x00-\x1f\u2028\u2029]/g, function (ch) {
                return "\\u" + ("0000" + ch.charCodeAt(0).toString(16)).slice(-4);
            }) + '"';
        }
        if (typeof value === "boolean" || typeof value === "number" && isFinite(value)) return String(value);
        if (value instanceof Samples) return "[" + value.rows.join(",") + "]";
        var parts = [], i, k;
        if (Object.prototype.toString.call(value) === "[object Array]") {
            for (i = 0; i < value.length; i++) parts.push(encode(value[i]));
            return "[" + parts.join(",") + "]";
        }
        if (value && typeof value === "object") {
            for (k in value) if (Object.prototype.hasOwnProperty.call(value, k))
                parts.push(encode(k) + ":" + encode(value[k]));
            return "{" + parts.join(",") + "}";
        }
        throw Error("图层属性包含无效数值。");
    }

    function publish(folder, name, body) {
        var temp = new File(folder.fsName + "/" + name + ".part");
        var target = new File(folder.fsName + "/" + name);
        temp.encoding = "UTF-8";
        if (!temp.open("w")) throw Error("无法写入联动目录，请检查脚本写入权限和目录权限。");
        var ok = temp.write(body);
        if (!temp.close() || !ok) throw Error("联动数据写入失败。");
        if (target.exists && !target.remove()) throw Error("无法更新 " + name);
        if (!temp.rename(name)) throw Error("无法发布 " + name);
    }

    function read(folder, name, comp) {
        var file = new File(folder.fsName + "/" + name);
        file.encoding = "UTF-8";
        if (!file.open("r")) throw Error("请先在 Blender 回传数据。");
        var body = file.read();
        if (!file.close()) throw Error("读取回传数据失败。");
        var rows = body.replace(/^\uFEFF/, "").replace(/[\r\n]+$/, "").split(/\r?\n/);
        var header = rows[0].split("\t");
        if (header[0] !== "YING1" || header[1] !== app.project.file.fsName || +header[2] !== comp.id)
            throw Error("回传需要对应的工程和合成。");
        rows[0] = header;
        return rows;
    }

    function composition() {
        var comp = app.project.activeItem;
        if (!(comp instanceof CompItem)) throw Error("请打开合成。");
        if (Math.abs(comp.pixelAspect - 1) > 0.00001) throw Error("请使用方形像素合成。");
        return comp;
    }

    // AE 17/18 have no persistent layer IDs. Keep object references for this palette's lifetime.
    var legacy = [], sequence = 0;
    var prefix = "session-" + new Date().getTime() + "-" + Math.floor(Math.random() * 1000000000) + "-";

    function identity(layer) {
        if (app.project.layerByID && typeof layer.id === "number") return layer.id;
        if (typeof isValid !== "function") throw Error("此版本无法验证图层引用，不能安全联动。");
        if (!isValid(layer)) throw Error("绑定图层已失效，请重新选层。");
        for (var i = legacy.length - 1; i >= 0; i--) {
            if (!isValid(legacy[i].layer)) legacy.splice(i, 1);
            else if (legacy[i].layer === layer) return legacy[i].key;
        }
        var key = prefix + (++sequence);
        legacy.push({layer: layer, key: key});
        return key;
    }

    function resolve(binding, comp) {
        var layer = typeof binding.key === "number" ? app.project.layerByID(binding.key) : binding.layer;
        if (!layer || (typeof isValid === "function" && !isValid(layer)) || layer.containingComp !== comp)
            throw Error("绑定的图层已移除，请重新选层。");
        return layer;
    }

    function sample(prop, t) {
        var value = prop.valueAtTime(t, false);
        var error = prop.expressionError;
        if (error) throw Error(prop.name + " 表达式错误：" + error);
        return value;
    }

    // A shape group's anchor, scale and rotation act before its ancestors' transforms.
    function pathsOf(layer, time) {
        var paths = [];
        function visit(group, transform) {
            if (!group) return;
            for (var i = 1; i <= group.numProperties; i++) {
                var entry = group.property(i);
                if (entry.canSetEnabled && !entry.enabled) continue;
                if (entry.matchName === "ADBE Vector Group") {
                    var tr = entry.property("ADBE Vector Transform Group");
                    var a = sample(tr.property("ADBE Vector Anchor"), time);
                    var p = sample(tr.property("ADBE Vector Position"), time);
                    var s = sample(tr.property("ADBE Vector Scale"), time);
                    var angle = sample(tr.property("ADBE Vector Rotation"), time) * Math.PI / 180;
                    var cos = Math.cos(angle), sin = Math.sin(angle);
                    if (sample(tr.property("ADBE Vector Skew"), time) !== 0) throw Error("请先移除形状组倾斜。");
                    visit(entry.property("ADBE Vectors Group"), function (v) {
                        var x = (v[0] - a[0]) * s[0] / 100, y = (v[1] - a[1]) * s[1] / 100;
                        return transform([p[0] + x * cos - y * sin, p[1] + x * sin + y * cos]);
                    });
                } else if (entry.matchName === "ADBE Vector Shape - Group" || entry.matchName === "ADBE Mask Atom") {
                    var shape = sample(entry.property(entry.matchName === "ADBE Mask Atom" ? "ADBE Mask Shape" : "ADBE Vector Shape"), time);
                    var points = [], vertices = shape.vertices, incoming = shape.inTangents, outgoing = shape.outTangents;
                    if (!incoming || !outgoing || !incoming.length || !outgoing.length) throw Error("请先将 RotoBezier 蒙版转换为贝塞尔路径。");
                    for (var j = 0; j < vertices.length; j++) {
                        var v = vertices[j], l = incoming[j], r = outgoing[j];
                        points.push([transform(v), transform([v[0] + l[0], v[1] + l[1]]),
                            transform([v[0] + r[0], v[1] + r[1]])]);
                    }
                    if (points.length > 1) paths.push({closed: shape.closed, points: points});
                }
            }
        }
        function identity(point) { return point; }
        visit(layer.property("ADBE Root Vectors Group"), identity);
        visit(layer.property("ADBE Mask Parade"), identity);
        return paths;
    }

    // Include easing and spatial tangents so editing only a Bezier handle triggers a new bake.
    function inspect(prop, signature) {
        var count = prop.numKeys, spatial = prop.isSpatial;
        signature.push(count);
        if (prop.expressionEnabled) signature.push(prop.expression);
        if (!count) signature.push(prop.valueAtTime(0, true));
        for (var i = 1; i <= count; i++) {
            signature.push(prop.keyTime(i), prop.keyValue(i),
                String(prop.keyInInterpolationType(i)), String(prop.keyOutInterpolationType(i)));
            if (spatial) signature.push(prop.keyInSpatialTangent(i), prop.keyOutSpatialTangent(i));
            var ease = prop.keyInTemporalEase(i).concat(prop.keyOutTemporalEase(i));
            for (var k = 0; k < ease.length; k++) signature.push(ease[k].speed, ease[k].influence);
        }
    }

    // Cache static JSON fragments and separated position followers for the entire work area.
    function Samples(fields, signature) {
        var parts = [], varying = [];
        function channel(prop, z) {
            if (prop.isSeparationLeader && prop.dimensionsSeparated) {
                var axes = prop.propertyValueType === PropertyValueType.ThreeD_SPATIAL ? 3 : 2;
                parts.push("[");
                for (var i = 0; i < axes; i++) {
                    if (i) parts.push(",");
                    channel(prop.getSeparationFollower(i));
                }
                parts.push(axes === 2 ? ",0]" : "]");
            } else if (prop.isTimeVarying || prop.expressionEnabled) {
                if (signature) inspect(prop, signature);
                varying.push({prop: prop, slot: parts.length, z: z});
                parts.push("");
            } else parts.push(textAt(prop, 0, z));
        }
        function textAt(prop, time, z) {
            var v = sample(prop, time);
            return encode(v.length === 2 ? [v[0], v[1], z] : v);
        }
        for (var k in fields) if (fields.hasOwnProperty(k)) {
            parts.push((parts.length ? ',"' : '{"') + k + '":');
            channel(fields[k], k === "s" ? 100 : 0);
        }
        parts.push("}");
        if (signature && varying.length) signature.push(parts.join(""));
        this.rows = [];
        this.capture = function (time) {
            for (var i = 0; i < varying.length; i++) {
                var ch = varying[i];
                parts[ch.slot] = textAt(ch.prop, time, ch.z);
            }
            this.rows.push(parts.join(""));
        };
        if (!varying.length) this.capture(0);
    }

    function describe(layer, id, parent, s, signature) {
        var camera = layer instanceof CameraLayer, tr = layer.property("ADBE Transform Group");
        if (layer instanceof LightLayer) throw Error("暂不支持灯光图层。");
        if (layer.autoOrient !== AutoOrientType.NO_AUTO_ORIENT &&
                !(camera && layer.autoOrient === AutoOrientType.CAMERA_OR_POINT_OF_INTEREST))
            throw Error(layer.name + " 使用了不支持的自动定向。");
        var fields = {p: tr.property("ADBE Position"), rz: tr.property("ADBE Rotate Z")};
        if (camera || layer.threeDLayer) {
            fields.rx = tr.property("ADBE Rotate X");
            fields.ry = tr.property("ADBE Rotate Y");
            fields.o = tr.property("ADBE Orientation");
        }
        if (camera) {
            fields.zoom = layer.property("ADBE Camera Options Group").property("ADBE Camera Zoom");
            if (layer.autoOrient === AutoOrientType.CAMERA_OR_POINT_OF_INTEREST)
                fields.poi = tr.property("ADBE Anchor Point");
        } else {
            fields.a = tr.property("ADBE Anchor Point");
            fields.s = tr.property("ADBE Scale");
        }
        var item = {id: id, name: layer.name, parent: parent, camera: camera, controls: []};
        var effects = layer.property("ADBE Effect Parade");
        for (var i = 1; effects && i <= effects.numProperties; i++) {
            var effect = effects.property(i);
            if (effect.matchName === "ADBE Slider Control") {
                fields["v" + item.controls.length] = effect.property(1);
                item.controls.push(effect.name);
            }
        }
        if (s.artwork[id] && !camera) {
            var source = layer.source, file = source && source.file;
            if (file && source.mainSource.isStill && /\.(png|jpe?g|tiff?|exr)$/i.test(file.name)) {
                item.image = {path: file.fsName, w: source.width, h: source.height};
            }
            item.paths = pathsOf(layer, s.comp.time);
        }
        item.samples = new Samples(fields, signature);
        return item;
    }

    function prepare(s) {
        var comp = s.comp, step = comp.frameDuration;
        var first = Math.max(0, Math.round(comp.workAreaStart / step));
        var last = Math.min(Math.round(comp.duration / step), Math.round((comp.workAreaStart + comp.workAreaDuration) / step));
        if (last <= first) throw Error("工作区内没有完整帧。");
        var data = {version: 1, project: app.project.file.fsName, comp: comp.id, w: comp.width, h: comp.height,
            fps: 1 / step, first: first + 1, last: last, layers: []};
        var entries = [], signature = s.live ? [] : null, seen = {};
        for (var i = 0; i < s.bindings.length; i++) {
            var layer = resolve(s.bindings[i], comp), key = s.bindings[i].key;
            while (layer && !seen[key]) {
                var parent = layer.parent, parentId = parent ? identity(parent) : 0;
                var item = describe(layer, key, parentId, s, signature);
                if (!item.samples.rows.length) entries.push(item.samples);
                data.layers.push(item);
                seen[key] = true;
                layer = parent;
                key = parentId;
            }
        }
        var mark = s.live ? encode([data, signature]) : null;
        if (!s.live || mark !== s.signature) return {data: data, entries: entries, step: step, next: first, signature: mark};
    }

    function advance(job, deadline) {
        if (!job.entries.length) return true;
        do {
            var time = job.next * job.step;
            for (var i = 0; i < job.entries.length; i++) job.entries[i].capture(time);
            job.next++;
        } while (job.next < job.data.last && new Date().getTime() < deadline);
        return job.next >= job.data.last;
    }

    function importMotion(folder, comp) {
        var rows = read(folder, "ying-motion.tsv", comp), header = rows[0];
        var step = comp.frameDuration, last = Math.round(comp.duration / step);
        if (!header[6] || +header[3] !== comp.width || +header[4] !== comp.height || !(Math.abs(+header[5] - 1 / step) <= 0.001))
            throw Error("回传需要对应的图层类型、尺寸和帧率。");
        var camera = header[6] === "CAMERA", times = [], pos = [], rot = [[], [], []], extra = [];
        if (rows.length < 2) throw Error("没有可导入的运动数据。");
        var previous = 0;
        for (var i = 1; i < rows.length; i++) {
            var values = rows[i].split("\t");
            rows[i] = null;
            if (values.length !== 11) throw Error("回传数据不完整。");
            for (var j = 0; j < values.length; j++) {
                var number = +values[j];
                if (!isFinite(number) || (number === 0 && !/\S/.test(values[j]))) throw Error("回传数值无效。");
                values[j] = number;
            }
            var frame = values[0];
            if (frame % 1 || frame <= previous || frame > last) throw Error("回传帧超出合成范围或顺序无效。");
            if (camera && values[10] <= 0) throw Error("相机缩放值无效。");
            previous = frame;
            times.push((frame - 1) * step);
            pos.push(values.slice(1, 4));
            for (j = 0; j < 3; j++) rot[j].push(values[j + 4]);
            extra.push(camera ? values[10] : values.slice(7, 10));
        }
        app.beginUndoGroup("映 · 导入 Blender 运动");
        try {
            var layer = camera ? comp.layers.addCamera("Blender Camera", [comp.width / 2, comp.height / 2]) : comp.layers.addNull(comp.duration);
            layer.startTime = 0;
            layer.inPoint = 0;
            layer.outPoint = comp.duration;
            if (camera) {
                layer.autoOrient = AutoOrientType.NO_AUTO_ORIENT;
                layer.property("ADBE Camera Options Group").property("ADBE Camera Zoom").setValuesAtTimes(times, extra);
            } else {
                layer.threeDLayer = true;
                layer.name = "Blender Transform";
            }
            var tr = layer.property("ADBE Transform Group");
            tr.property("ADBE Position").setValuesAtTimes(times, pos);
            tr.property("ADBE Orientation").setValue([0, 0, 0]);
            for (j = 0; j < 3; j++) tr.property("ADBE Rotate " + "XYZ".charAt(j)).setValuesAtTimes(times, rot[j]);
            if (!camera) {
                tr.property("ADBE Anchor Point").setValue([0, 0, 0]);
                tr.property("ADBE Scale").setValuesAtTimes(times, extra);
            }
        } finally { app.endUndoGroup(); }
    }

    function importFrame(folder, comp) {
        var row = read(folder, "ying-render.tsv", comp)[0];
        if (!/^ying-\d+\.png$/.test(row[3]) || !/^[1-9]\d*$/.test(row[4]) || +row[4] > Math.round(comp.duration / comp.frameDuration))
            throw Error("回传图片与当前合成不匹配。");
        var file = new File(folder.fsName + "/" + row[3]);
        if (!file.exists) throw Error("回传的 PNG 文件不存在。");
        app.beginUndoGroup("映 · 导入 Blender 单帧");
        try {
            var footage = app.project.importFile(new ImportOptions(file));
            var layer = comp.layers.add(footage);
            layer.startTime = (+row[4] - 1) * comp.frameDuration;
            layer.inPoint = layer.startTime;
            layer.outPoint = layer.startTime + comp.frameDuration;
            layer.property("ADBE Transform Group").property("ADBE Scale").setValue(
                [100 * comp.width / footage.width, 100 * comp.height / footage.height]);
        } finally { app.endUndoGroup(); }
    }

    var task = null, session = null, nextUpdate = 0;
    var scripts = $.fileName ? new File($.fileName).parent : null;
    var chosenBlender = "";

    function launchBlender(folder, project) {
        if (!scripts) throw Error("请从映面板或脚本文件打开联动。");
        var node = new File(scripts.fsName + "/../../runtime/node/node.exe");
        var helper = new File(scripts.fsName + "/launch.cjs");
        if (!node.exists || !helper.exists) throw Error("缺少随包启动组件，请手动安装 Blender 插件并选择联动目录。");
        function quoted(value) {
            if (/["\r\n%]/.test(value)) throw Error("路径包含无法传递的字符，请手动选择联动目录。");
            return '"' + value + '"';
        }
        var command = quoted(node.fsName) + " " + quoted(helper.fsName) + " " + quoted(folder.fsName) + " " + quoted(project);
        function run() {
            return system.callSystem(command + " " + quoted(chosenBlender)).replace(/^\s+|\s+$/g, "");
        }
        var answer = run();
        if (answer === "MISSING" || answer.indexOf("ERROR|") === 0 && decodeURIComponent(answer.slice(6)).indexOf("请选择 Blender") === 0) {
            var file = File.openDialog("请指定 Blender 5.3 的 blender.exe", "Blender:blender.exe");
            if (!file) throw Error("已取消启动。");
            chosenBlender = file.fsName;
            answer = run();
        }
        if (answer.indexOf("ERROR|") === 0) throw Error(decodeURIComponent(answer.slice(6)));
        if (answer !== "STARTED") throw Error("无法启动 Blender，请检查脚本权限和随包组件。" + answer);
        status.text = project ? "已请求打开副本，请在 Blender 的「映」中绑定模型。" : "已请求启动 Blender，正在联动所选层。";
    }
    function stop(message) {
        if (task !== null) app.cancelTask(task);
        task = null;
        session = null;
        pause.enabled = false;
        path.enabled = pick.enabled = art.enabled = true;
        status.text = message;
    }

    function getFolder() {
        if (!app.project.file) throw Error("请先保存 AE 工程。");
        if (!path.text) path.text = app.project.file.parent.fsName + "/YingBlender";
        var folder = new Folder(path.text);
        if (!folder.exists && !folder.create()) throw Error("请指定可写的联动目录。");
        return folder;
    }

    function guard(fn) {
        return function () {
            try { fn(); }
            catch (e) { stop("已停止 · " + String(e.message || e)); }
        };
    }

    function schedule(delay) {
        nextUpdate = new Date().getTime() + delay;
        task = app.scheduleTask("if ($.global.yingBlender) $.global.yingBlender.tick()", delay, false);
    }

    function tick() {
        task = null;
        var s = session;
        if (!s) return;
        if (!app.project.file || app.project.file.fsName !== s.project || app.project.activeItem !== s.comp)
            throw Error("工程或合成已切换，请重新选层联动。");
        if (!s.job) s.job = prepare(s);
        if (s.job) {
            if (!advance(s.job, new Date().getTime() + 35)) {
                status.text = "正在采样 · 第 " + s.job.next + " 帧";
                return schedule(20);
            }
            for (var i = 0; i < s.bindings.length; i++) resolve(s.bindings[i], s.comp);
            s.snapshot = s.job.data.snapshot = prefix + (++sequence);
            publish(s.folder, "ying-scene.json", encode(s.job.data));
            s.signature = s.job.signature;
            s.job = s.frame = null;
            status.text = "联动中" + s.note;
        }
        var frame = Math.round(s.comp.time / s.comp.frameDuration) + 1;
        if (clock.value && s.frame !== frame) {
            publish(s.folder, "ying-frame.json", encode([s.project, s.comp.id, frame, s.snapshot]));
            s.frame = frame;
        }
        if (s.launch !== undefined) {
            launchBlender(s.folder, s.launch);
            s.launch = undefined;
        }
        if (s.live) schedule(350);
        else stop("已烘焙工作区" + s.note);
    }

    // AE can defer scheduled script callbacks when its window is inactive.
    // Take the overdue sample on the next panel refresh and keep only one timer.
    function refresh() {
        if (!session || task === null || new Date().getTime() < nextUpdate) return;
        app.cancelTask(task);
        tick();
    }

    function start(continuous, launch) {
        stop("");
        var comp = composition(), selected = comp.selectedLayers, bindings = [], artwork = {};
        if (!selected.length) throw Error("请选择图层、空对象或相机。");
        for (var i = 0; i < selected.length; i++) {
            var key = identity(selected[i]);
            bindings.push({key: key, layer: selected[i]});
            if (art.value) artwork[key] = true;
        }
        session = {comp: comp, folder: getFolder(), project: app.project.file.fsName, bindings: bindings,
            live: continuous, artwork: artwork, launch: launch,
            note: " · " + bindings.length + " 层" + (typeof bindings[0].key === "string" ? " · 仅本次会话" : "")};
        pause.enabled = true;
        path.enabled = pick.enabled = art.enabled = false;
        tick();
    }

    function group() {
        var row = win.add("group");
        row.alignChildren = ["fill", "center"];
        return row;
    }
    function button(row, name, fn) {
        var control = row.add("button", undefined, name);
        control.onClick = guard(fn);
        return control;
    }
    function receive(fn, message) {
        stop("");
        fn(getFolder(), composition());
        status.text = message;
    }

    var win = host instanceof Panel ? host : new Window("palette", "映 · Blender", undefined, {resizeable: true});
    win.orientation = "column";
    win.alignChildren = ["fill", "top"];
    var pathRow = group();
    var path = pathRow.add("edittext", undefined, app.project.file ? app.project.file.parent.fsName + "/YingBlender" : "");
    path.characters = 32;
    var pick = button(pathRow, "目录…", function () {
        var selected = Folder.selectDialog("选择与 Blender 共用的独立目录");
        if (selected) path.text = selected.fsName;
    });
    var options = group();
    var art = options.add("checkbox", undefined, "图片与贝塞尔路径");
    var clock = options.add("checkbox", undefined, "跟随时间指针");
    clock.value = true;
    var launchRow = group();
    button(launchRow, "启动 Blender 联动", function () { start(true, ""); });
    button(launchRow, "打开 .blend 副本…", function () {
        var project = File.openDialog("选择 Blender 工程，将在原目录新建联动副本", "Blender:*.blend");
        if (project) start(true, project.fsName);
    });
    var send = group();
    button(send, "联动所选层", function () { start(true); });
    var pause = button(send, "暂停", function () { stop("已暂停"); });
    pause.enabled = false;
    button(send, "烘焙工作区", function () { start(false); });
    var back = group();
    button(back, "导入 Blender 运动", function () { receive(importMotion, "已导入运动"); });
    button(back, "导入渲染帧", function () { receive(importFrame, "已导入渲染帧"); });
    var status = win.add("statictext", undefined, "请在两端选择同一个联动目录。", {multiline: true});
    status.preferredSize = [390, 42];
    win.onClose = function () {
        stop("");
        $.global.yingBlender = null;
    };
    win.onResizing = win.onResize = function () { this.layout.resize(); };
    $.global.yingBlender = {window: win, tick: guard(tick), refresh: guard(refresh)};
    win.layout.layout(true);
    if (win instanceof Window) win.show();
})(this);
