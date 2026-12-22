#target photoshop
(function () {
    function child(parent, name) { return new File(parent.fsName + "/" + name); }
    function folder(parent, name) {
        var item = new Folder(parent.fsName + "/" + name);
        if (!item.exists && !item.create()) throw Error("无法创建目录 " + item.fsName);
        return item;
    }
    function read(file) {
        file.encoding = "UTF-8";
        if (!file.open("r")) throw Error("无法读取 " + file.fsName);
        try { return file.read(); } finally { file.close(); }
    }
    function ready(dir, text) {
        var file = child(dir, "request.txt");
        file.encoding = "UTF-8";
        if (!file.open("w")) throw Error("无法创建拆图请求。");
        try { if (!file.write(text)) throw Error("无法写入拆图设置。"); } finally { file.close(); }
        if (!file.rename("ready.txt")) throw Error("无法提交拆图请求。");
    }
    function hasSelection() {
        var ref = new ActionReference();
        ref.putEnumerated(charIDToTypeID("Dcmn"), charIDToTypeID("Ordn"), charIDToTypeID("Trgt"));
        return executeActionGet(ref).hasKey(stringIDToTypeID("selection"));
    }
    function isolate(layer) {
        while (layer.typename !== "Document") {
            var parent = layer.parent;
            for (var i = 0; i < parent.layers.length; i++) {
                var item = parent.layers[i];
                if (item.id !== layer.id && item.visible) item.visible = false;
            }
            layer.visible = true;
            layer = parent;
        }
    }
    function savePNG(doc, file) {
        var png = new PNGSaveOptions();
        png.interlaced = false;
        doc.saveAs(file, png, true, Extension.LOWERCASE);
        if (!file.exists || !file.length) throw Error("Photoshop 未导出 PNG。");
    }
    function exportFiles(original, dir, oneLayer, useSelection) {
        var previous = app.displayDialogs, copy;
        try {
            app.displayDialogs = DialogModes.NO;
            copy = original.duplicate();
            app.activeDocument = copy;
            if (oneLayer) isolate(copy.activeLayer);
            if (copy.mode !== DocumentMode.RGB) copy.changeMode(ChangeMode.RGB);
            if (copy.bitsPerChannel !== BitsPerChannelType.EIGHT) copy.bitsPerChannel = BitsPerChannelType.EIGHT;
            copy.activeChannels = copy.componentChannels;
            if (useSelection && !hasSelection()) throw Error("未能在文档副本上保留选区，请使用 RGB 图片重试。");
            savePNG(copy, child(dir, "source.png"));
            if (useSelection) {
                // A white fill on a transparent layer carries the selection's feather in its alpha channel.
                var mask = copy.artLayers.add();
                if (mask.parent.typename !== "Document") mask.move(copy, ElementPlacement.PLACEATBEGINNING);
                isolate(mask);
                copy.activeLayer = mask;
                var white = new SolidColor();
                white.rgb.red = white.rgb.green = white.rgb.blue = 255;
                copy.selection.fill(white, ColorBlendMode.NORMAL, 100, false);
                savePNG(copy, child(dir, "mask.png"));
            }
        } finally {
            try { if (copy) copy.close(SaveOptions.DONOTSAVECHANGES); }
            finally { app.displayDialogs = previous; app.activeDocument = original; }
        }
    }
    function cleanup(dir) {
        var names = ["request.txt", "ready.txt", "working.txt", "status.txt", "source.png", "mask.png", "result.txt"];
        for (var i = 0; i < names.length; i++) {
            var file = child(dir, names[i]);
            if (file.exists && !file.remove()) throw Error("未能删除临时图片或回执 " + file.fsName);
        }
        if (!dir.remove()) throw Error("临时目录仍在使用 " + dir.fsName);
    }
    function processImage(helper, doc, mode, oneLayer, useSelection, margin, update) {
        var root = folder(folder(Folder.userData, "AeLocalizer-CEP"), "ps-requests");
        var name = "ps-" + new Date().getTime() + "-" + Math.floor(Math.random() * 1000000000);
        if (new Folder(root.fsName + "/" + name).exists) throw Error("拆图请求冲突，请重试。");
        var dir = folder(root, name), started = false, done = false;
        try {
            update("正在导出 Photoshop 画面…");
            exportFiles(doc, dir, oneLayer, useSelection);
            ready(dir, mode + " " + margin + " " + (useSelection ? "1" : "0"));
            update("正在启动本地拆图…");
            if (!helper.execute()) throw Error("无法启动映的 Photoshop 拆图程序。");
            started = true;
            var result = child(dir, "result.txt"), claim = child(dir, "working.txt");
            var progress = child(dir, "status.txt"), begin = new Date().getTime();
            while (!result.exists) {
                $.sleep(200);
                if (progress.exists) {
                    update(read(progress));
                    if (!progress.remove()) throw Error("无法更新拆图进度。");
                } else update();
                var elapsed = new Date().getTime() - begin;
                if (!claim.exists && elapsed > 30000) {
                    if (child(dir, "ready.txt").remove()) started = false;
                    if (!claim.exists) throw Error("拆图程序未接收请求，请检查映的安装目录。");
                }
                if (elapsed > (mode === "character" ? 14400000 : 900000)) {
                    throw Error("仍未收到处理结果。可在映的工作区查看 layers 目录。");
                }
            }
            var response = read(result).replace(/\r/g, "");
            done = true;
            if (response.indexOf("OK\n") !== 0) throw Error(response.replace(/^ERROR\n/, ""));
            var psd = new File(response.slice(3));
            if (!psd.exists || psd.name.toLowerCase() !== "layers.psd") throw Error("找不到拆图后的 PSD。");
            return psd;
        } finally {
            if (!started || done) cleanup(dir);
        }
    }

    function main() {
        if (!app.documents.length) throw Error("请打开图片或 PSD 文档。");
        var helper = child(new File($.fileName).parent, "YingPhotoshop.exe");
        if (!helper.exists) helper = child(Folder.userData, "Adobe/CEP/extensions/AeLocalizer-CEP/integrations/photoshop/YingPhotoshop.exe");
        if (!helper.exists) throw Error("未找到映的 Photoshop 拆图组件，请在扩展的 integrations/photoshop 目录运行脚本。");
        var original = app.activeDocument, selected = hasSelection();
        var dialog = new Window("dialog", "映 · Photoshop 拆图");
        dialog.orientation = "column";
        dialog.alignChildren = ["fill", "top"];
        dialog.margins = 18;
        var modes = ["split", "erase", "cutout", "character"];
        var mode = dialog.add("dropdownlist", undefined, ["主体分层并补全背景", "移除主体并补全背景", "仅抠出主体", "动漫角色部件分层"]);
        mode.selection = 0;
        var input = dialog.add("dropdownlist", undefined, ["合并可见画面", "当前图层或组"]);
        input.selection = 0;
        var useSelection = dialog.add("checkbox", undefined, "使用当前选区作为主体");
        useSelection.value = selected;
        useSelection.visible = selected;
        var expansion = dialog.add("group");
        expansion.add("statictext", undefined, "补图扩展（0–32 像素）");
        var margin = expansion.add("edittext", undefined, selected ? "4" : "12");
        margin.characters = 4;
        var status = dialog.add("statictext", undefined, "", { multiline: true });
        status.preferredSize = [320, 46];
        var buttons = dialog.add("group");
        buttons.alignment = "right";
        var cancel = buttons.add("button", undefined, "取消", { name: "cancel" });
        var run = buttons.add("button", undefined, "开始处理");
        var busy = false, result;
        dialog.onClose = function () { return !busy; };
        mode.onChange = function () {
            var character = mode.selection.index === 3;
            expansion.enabled = mode.selection.index < 2;
            useSelection.enabled = !character;
            status.text = character ? "首次使用需下载约 13.4 GB 模型，请预留 15 GB 空间。角色分层使用完整输入。" :
                selected ? "" : "未建立选区，将自动识别主体。";
        };
        mode.onChange();
        run.onClick = function () {
            var chosen = modes[mode.selection.index];
            if (expansion.enabled && (!/^\d{1,2}$/.test(margin.text) || Number(margin.text) > 32)) {
                alert("请输入 0 到 32 的整数。"); return;
            }
            busy = true;
            mode.enabled = input.enabled = expansion.enabled = useSelection.enabled = buttons.enabled = false;
            try {
                result = processImage(helper, original, chosen, input.selection.index === 1,
                    selected && useSelection.value && chosen !== "character", mode.selection.index < 2 ? Number(margin.text) : 0,
                    function (text) {
                        if (text) status.text = text.slice(-100);
                        dialog.update();
                    });
            } catch (error) {
                alert("拆图失败\n" + error.message);
            } finally { busy = false; dialog.close(); }
        };
        dialog.show();
        if (result) {
            try { app.open(result); }
            catch (error) { alert("已生成 PSD，Photoshop 打开失败。\n" + result.fsName + "\n" + error.message); }
        }
    }
    try { main(); } catch (error) { alert(error.message); }
}());
