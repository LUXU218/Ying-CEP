// 旧版 Premiere 可能没有 JSON，使用制表符分隔的清单读取素材与序列信息。
(function () {
    function readSequence(row) {
        var match = /^(\d{3,}-matte)\x2fframe-00000001\.png$/.exec(row[1]);
        var frames = +row[2], rate = +row[3];
        if (row.length !== 7 || !match || !/^[1-9]\d{0,7}$/.test(row[2]) ||
                !isFinite(rate) || rate <= 0 || row[4] !== "alpha" ||
                !row[5] || !isFinite(+row[5]) || +row[5] < 0 || !isFinite(+row[6]) || +row[6] <= 0)
            throw Error("交接包抠图序列信息无效。");
        var dir = new Folder(root.fsName + "/" + match[1]);
        if (!dir.exists || dir.alias) throw Error("找不到抠图序列目录或目录指向快捷方式：" + match[1]);
        var files = dir.getFiles("frame-????????.png");
        if (!files || files.length !== frames) throw Error("抠图序列的实际帧数与清单不一致：" + match[1]);
        var first;
        for (var n = 1; n <= frames; n++) {
            var name = "frame-" + ("00000000" + n).slice(-8) + ".png";
            var frame = new File(dir.fsName + "/" + name);
            if (!frame.exists || frame.alias || !frame.length) throw Error("交接包抠图帧缺失或无效：" + name);
            if (n === 1) first = frame.fsName;
        }
        return {name: match[1], path: first, frameRate: rate};
    }
    function interpretSequence(bin, source) {
        for (var i = 0; i < bin.children.numItems; i++) {
            var item = bin.children[i];
            var filePath = item.getMediaPath && item.getMediaPath();
            if (!filePath || filePath.replace(/\\/g, "/") !== source.path.replace(/\\/g, "/")) continue;
            var info = item.getFootageInterpretation && item.getFootageInterpretation();
            if (info && Math.abs(info.frameRate - source.frameRate) < 0.0001) return true;
            if (!item.setOverrideFrameRate || item.setOverrideFrameRate(source.frameRate) !== 0) return false;
            info = item.getFootageInterpretation && item.getFootageInterpretation();
            return info && Math.abs(info.frameRate - source.frameRate) < 0.0001;
        }
        return false;
    }
    var root = Folder.selectDialog("选择映交接包目录");
    if (!root) return;
    var file = new File(root.fsName + "/ying.tsv");
    file.encoding = "UTF-8";
    if (!file.open("r")) throw Error("找不到交接包 ying.tsv");
    var lines = file.read().replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n");
    if (!file.close() || lines.shift() !== "YING1") throw Error("交接包格式无效。");
    var media = [], sequences = [], marks = [], captions = [];
    for (var i = 0; i < lines.length; i++) {
        var row = lines[i].split("\t");
        if (row[0] === "sequence") {
            sequences.push(readSequence(row));
            continue;
        }
        if (row.length !== 2) throw Error("交接包行格式无效。");
        if (row[0] === "file" && /^\d{3,}-[^\\\x2f:\x00-\x1f]+\.(mp4|mov|m4v|mxf|avi|mkv|webm|wav|mp3|flac|aiff?|aac|m4a|ogg|png|jpe?g|tiff?|webp|bmp|gif|psd|exr|srt)$/i.test(row[1])) {
            var input = new File(root.fsName + "/" + row[1]);
            if (!input.exists || input.alias) throw Error("交接包素材缺失或指向快捷方式。");
            media.push(input.fsName);
            if (/\.srt$/i.test(row[1])) captions.push(row[1]);
        } else if (/^(beat|cut)$/.test(row[0]) && row[1] && isFinite(+row[1]) && +row[1] >= 0) {
            marks.push({time: +row[1], name: row[0] === "beat" ? "映 · 节拍" : "映 · 切点"});
        } else throw Error("文件名或标记时间无效。");
    }
    if (!app.project || !app.project.rootItem) throw Error("请先打开 Premiere Pro 工程。");
    var bin = app.project.rootItem.createBin(root.name);
    if (!bin || (media.length && !app.project.importFiles(media, false, bin, false))) throw Error("部分素材可能未导入，请检查格式。");
    var manual = [];
    for (i = 0; i < sequences.length; i++) {
        var source = sequences[i];
        if (!app.project.importFiles([source.path], false, bin, true)) throw Error("图像序列导入失败：" + source.name);
        if (!interpretSequence(bin, source)) manual.push(source.name + " " + source.frameRate + " fps");
    }
    var seq = app.project.activeSequence;
    if (seq && marks.length && confirm("将节拍和切点写入「" + seq.name + "」？")) {
        var exists = {}, collection = seq.markers;
        for (var m = collection.getFirstMarker(); m; m = collection.getNextMarker(m))
            exists[m.name + ":" + m.start.seconds.toFixed(5)] = true;
        for (i = 0; i < marks.length; i++) {
            var key = marks[i].name + ":" + marks[i].time.toFixed(5);
            if (exists[key]) continue;
            collection.createMarker(marks[i].time).name = marks[i].name;
            exists[key] = true;
        }
    }
    if (seq && captions.length && typeof seq.createCaptionTrack === "function" &&
            confirm("将「" + captions[0] + "」作为字幕轨添加到当前序列？")) {
        var created = false;
        for (i = 0; i < bin.children.numItems; i++) {
            if (bin.children[i].name === captions[0]) {
                created = seq.createCaptionTrack(bin.children[i], 0);
                break;
            }
        }
        if (!created) throw Error("请从新建素材箱手动拖入 SRT。");
    }
    alert("已导入素材箱「" + root.name + "」。" +
        (manual.length ? "\n请在「修改 > 解释素材」核对帧率：" + manual.join("、") : ""));
})();
