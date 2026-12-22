// Build a static 2D rig from cropped PSD parts while preserving their image-space transforms.
(function () {
    var comp = app.project.activeItem;
    if (!(comp instanceof CompItem)) { alert("请先打开按「合成 - 保持图层大小」导入的角色 PSD。"); return; }

    var roles = {}, candidates = [], parts = {}, existingParents = {}, plan = [];
    function role(names, id, y, parents) {
        var values = names.split("|"), spec = {id: id, y: y, parents: parents};
        for (var i = 0; i < values.length; i++) roles[values[i]] = spec;
    }
    role("body|torso|身体|躯干", "body", 0.8, []);
    role("topwear|上衣", "top", 0.87, ["body"]);
    role("bottomwear|下装|裙子", "bottom", 0.1, ["body", "top"]);
    role("neck|脖子|颈部", "neck", 0.9, ["body", "top"]);
    role("head|头部", "head", 0.9, ["neck", "body", "top"]);
    role("face|脸|脸部", "face", 0.9, ["head", "neck", "body", "top"]);
    var head = ["face", "head"];
    role("hairf|front hair|前发|刘海", "frontHair", 0.12, head);
    role("hairb|back hair|后发", "backHair", 0.12, head);
    role("hair|头发", "hair", 0.12, head);
    role("headwear|头饰", "headwear", 0.8, head);
    role("eyewear|眼镜", "eyewear", 0.5, head);
    role("nose|鼻子", "nose", 0.5, head);
    role("mouth|嘴|嘴巴", "mouth", 0.5, head);
    role("neckwear|领饰", "neckwear", 0.12, ["neck", "top", "body"]);
    role("tail|尾巴", "tail", 0.12, ["bottom", "body", "top"]);
    role("wings|翅膀", "wings", 0.5, ["body", "top"]);
    function paired(suffix, side) {
        var letter = suffix.substr(1);
        role("eyes" + suffix + "|eye" + letter + "|" + side + "眼睛", "eyes" + suffix, 0.5, head);
        role("eyewhite" + suffix + "|" + side + "眼白", "whites" + suffix, 0.5, head);
        role("irides" + suffix + "|" + side + "虹膜", "irides" + suffix, 0.5, ["whites" + suffix, "face", "head"]);
        role("eyebrow" + suffix + "|brow" + letter + "|" + side + "眉毛", "brows" + suffix, 0.5, head);
        role("eyelash" + suffix + "|" + side + "睫毛", "lashes" + suffix, 0.5, head);
        role("ears" + suffix + "|ear" + letter + "|" + side + "耳朵", "ears" + suffix, 0.5, head);
        role("earwear" + suffix + "|" + side + "耳饰", "earwear" + suffix, 0.1, ["ears" + suffix, "face", "head"]);
        role("handwear" + suffix + "|" + side + "手套", "glove" + suffix, 0.12, ["forearm" + suffix, "upper" + suffix, "body", "top"]);
        role("legwear" + suffix + "|" + side + "腿饰", "legs" + suffix, 0.08, ["bottom", "body", "top"]);
        role("footwear" + suffix + "|" + side + "鞋", "feet" + suffix, 0.1, ["legs" + suffix, "bottom", "body", "top"]);
        if (side) {
            role("upper arm" + suffix + "|" + side + "上臂", "upper" + suffix, 0.1, ["body", "top"]);
            role("forearm" + suffix + "|" + side + "前臂", "forearm" + suffix, 0.1, ["upper" + suffix]);
            role("hand" + suffix + "|" + side + "手", "hand" + suffix, 0.1, ["forearm" + suffix]);
        }
    }
    paired("", "");
    paired("-l", "左");
    paired("-r", "右");

    function point(layer, x, y) {
        var p = layer.sourcePointToComp([x, y]);
        if (!isFinite(p[0]) || !isFinite(p[1])) throw Error(layer.name + " 无法获取画面坐标。");
        return [p[0], p[1]];
    }
    function corners(layer) {
        return [point(layer, 0, 0), point(layer, layer.width, 0), point(layer, 0, layer.height)];
    }
    function verify(entry) {
        var now = corners(entry.layer);
        for (var i = 0; i < now.length; i++) {
            if (Math.abs(now[i][0] - entry.before[i][0]) > 0.01 || Math.abs(now[i][1] - entry.before[i][1]) > 0.01)
                throw Error(entry.layer.name + " 的画面坐标发生偏移。");
        }
    }

    function inspect(layer) {
        var parent = layer.parent;
        if (parent) existingParents[parent.index] = true;
        var source = layer instanceof AVLayer && layer.source, file = source && source.file;
        if (!file || !/\.psd$/i.test(file.name)) return;
        var name = layer.name.toLowerCase().replace(/\x2f[^\x2f]+\.psd$/i, "").replace(/^\s+|\s+$/g, "");
        if (!Object.prototype.hasOwnProperty.call(roles, name)) return;
        var spec = roles[name], group = file.fsName.toLowerCase() + "\n", id = group + spec.id;
        // A disabled or duplicate part also blocks fallback to a more distant parent.
        var duplicate = id in parts;
        parts[id] = null;
        if (duplicate || layer.locked || layer.threeDLayer || parent || layer.nullLayer ||
                layer.adjustmentLayer || layer.isTrackMatte || layer.hasTrackMatte || !layer.enabled ||
                layer.autoOrient !== AutoOrientType.NO_AUTO_ORIENT ||
                (layer.width === comp.width && layer.height === comp.height)) return;
        var tr = layer.property("ADBE Transform Group");
        var props = [tr.property("ADBE Anchor Point"), tr.property("ADBE Position"),
            tr.property("ADBE Scale"), tr.property("ADBE Rotate Z")], saved = [];
        if (props[1].dimensionsSeparated) return;
        for (var k = 0; k < props.length; k++) {
            if (props[k].numKeys || props[k].expressionEnabled) return;
            saved.push(props[k].value);
        }
        if (!saved[2][0] || !saved[2][1]) return;
        parts[id] = {layer: layer, id: id, group: group, spec: spec, props: props, values: saved};
        candidates.push(parts[id]);
    }

    var i, j, layer, item, rows = [];
    for (i = 1; i <= comp.numLayers; i++) inspect(comp.layer(i));
    for (i = 0; i < candidates.length; i++) {
        item = candidates[i];
        if (!parts[item.id] || existingParents[item.layer.index]) continue;
        for (j = 0; j < item.spec.parents.length; j++) {
            var parentKey = item.group + item.spec.parents[j];
            if (!(parentKey in parts)) continue;
            var target = parts[parentKey];
            if (target && !existingParents[target.layer.index]) {
                item.parent = target.layer;
                target.hasChild = true;
            }
            break;
        }
    }
    for (i = 0; i < candidates.length; i++) {
        item = candidates[i];
        if (!item.parent && !item.hasChild) continue;
        layer = item.layer;
        item.anchor = [layer.width / 2, layer.height * item.spec.y];
        item.position = point(layer, item.anchor[0], item.anchor[1]);
        item.before = corners(layer);
        plan.push(item);
        rows.push("#" + layer.index + "  " + layer.name + "   ·   " + Math.round(item.anchor[0]) + ", " +
            Math.round(item.anchor[1]) + (item.parent ? "    →    #" + item.parent.index + "  " + item.parent.name : "    ·    根层"));
    }
    if (!plan.length) {
        alert("未找到可绑定的同一 PSD 部件。请按「合成 - 保持图层大小」导入，检查图层名称、锁定、动画和已有父级。");
        return;
    }
    var dialog = new Window("dialog", "映 · 角色锚点与父级");
    dialog.alignChildren = ["fill", "top"];
    dialog.add("statictext", undefined, comp.name + "  ·  " + plan.length + " 层    锚点 (px) → 父级");
    var list = dialog.add("edittext", undefined, rows.join("\n"), {readonly: true, multiline: true, scrolling: true});
    list.preferredSize = [510, Math.min(390, 28 + 21 * rows.length)];
    var buttons = dialog.add("group");
    buttons.alignment = "right";
    buttons.add("button", undefined, "取消", {name: "cancel"});
    buttons.add("button", undefined, "应用绑定", {name: "ok"});
    if (dialog.show() !== 1) return;

    app.beginUndoGroup("映 · 角色锚点与父级");
    var edited = 0;
    try {
        for (i = 0; i < plan.length; i++) {
            item = plan[i];
            edited++;
            item.props[0].setValue(item.anchor);
            item.props[1].setValue(item.position);
        }
        // Assigning parent makes AE compensate transforms. setParentWithJump would move the artwork.
        for (i = 0; i < plan.length; i++) if (plan[i].parent) plan[i].layer.parent = plan[i].parent;
        for (i = 0; i < plan.length; i++) verify(plan[i]);
    } catch (error) {
        var failures = [];
        for (i = edited - 1; i >= 0; i--) {
            item = plan[i];
            try {
                if (item.layer.parent) item.layer.parent = null;
                for (j = 0; j < item.props.length; j++) item.props[j].setValue(item.values[j]);
                verify(item);
            } catch (restoreError) {
                failures.push(item.layer.name + " · " + String(restoreError));
            }
        }
        alert(String(error) + (failures.length ? "\n回退不完整，请立即撤销。\n" + failures.join("\n") : "\n已恢复原图层。"));
    } finally { app.endUndoGroup(); }
})();
