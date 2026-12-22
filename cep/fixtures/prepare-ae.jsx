if (!$._aelocCepFixture) $._aelocCepFixture = {};

$._aelocCepFixture.create = function (sourcePath) {
    if (!app.project || app.project.file || app.project.numItems !== 0) {
        throw new Error("请在独立的空白测试工程运行样片初始化。");
    }
    var source = new File(sourcePath);
    if (!source.exists) throw new Error("测试样片不存在。");
    var footage = app.project.importFile(new ImportOptions(source));
    var comp = app.project.items.addComp("CEP 分段回填", 480, 270, 1, 10, 24);
    comp.workAreaStart = 4;
    comp.workAreaDuration = 3;
    var reference = comp.layers.add(footage);
    reference.name = "同源参考";
    reference.enabled = false;
    var trimmed = comp.layers.add(footage);
    trimmed.name = "已裁剪视频";
    trimmed.startTime = 2.25;
    trimmed.inPoint = 3.5;
    trimmed.outPoint = 7.5;
    comp.openInViewer();
    trimmed.selected = true;
    return { compId: comp.id, layerId: trimmed.id, referenceId: reference.id };
};
