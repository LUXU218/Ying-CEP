// CEP entry point. Keep the script compatible with ExtendScript's ES3 engine.
$._aelocCep = (function () {
    // CEP can reload the bridge while the original project is still open.
    var projectState = $._aelocCepProjectState || ($._aelocCepProjectState = {root: null, sessionId: ""});
    var epsilon = 0.000001;

    function fail(code, message) { throw {code: code, message: message}; }
    function stale() { fail("stale_selection", "任务来源已变化，结果仍在任务区。"); }
    function errorText(error) { return String(error && error.message || error); }
    function owns(object, key) { return Object.prototype.hasOwnProperty.call(object, key); }
    function isArray(value) { return Object.prototype.toString.call(value) === "[object Array]"; }
    function isFiniteNumber(value) { return typeof value === "number" && isFinite(value); }
    function near(a, b) { return Math.abs(a - b) < epsilon; }
    function scriptPath(value) { return String(value).replace(/\\/g, "/").toLowerCase(); }
    function lookupSet(values) {
        var set = {};
        if (isArray(values)) for (var i = 0; i < values.length; i++) set["_" + values[i]] = true;
        return set;
    }
    function isIndexPath(path) {
        if (!isArray(path) || !path.length) return false;
        for (var i = 0; i < path.length; i++) if (!isFiniteNumber(path[i]) || path[i] < 1 || path[i] % 1) return false;
        return true;
    }
    function propertyAt(group, path) {
        for (var i = 0; group && i < path.length; i++) group = group.property(path[i]);
        return group;
    }

    function escapeUnit(ch) { return "\\u" + ("0000" + ch.charCodeAt(0).toString(16)).slice(-4); }
    function quote(value) { return '"' + value.replace(/[\\"\x00-\x1f\u2028\u2029]/g, escapeUnit) + '"'; }
    function encode(value) {
        if (value === null || value === undefined) return "null";
        if (typeof value === "string") return quote(value);
        if (typeof value === "boolean") return String(value);
        if (typeof value === "number") return isFinite(value) ? String(value) : "null";
        var parts = [], i, key;
        if (isArray(value)) {
            for (i = 0; i < value.length; i++) parts.push(encode(value[i]));
            return "[" + parts.join(",") + "]";
        }
        for (key in value) if (owns(value, key)) parts.push(quote(key) + ":" + encode(value[key]));
        return "{" + parts.join(",") + "}";
    }

    // ExtendScript 不保证提供 JSON，旧版正则字符组中的斜杠须写成 \x2f。
    function decode(input) {
        var token = /[ \r\n\t]*("(?:[^"\\\x00-\x1f]|\\["\\\x2fbfnrt]|\\u[0-9a-fA-F]{4})*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\],:])/g;
        var escapeChars = {'"': '"', "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t"}, end = 0, current;
        function invalid() { fail("invalid_request", "请求不是有效的 JSON。"); }
        function take() {
            var value = current, match = token.exec(input);
            if (!match || match.index !== end) {
                if (/[^\r\n\t ]/.test(input.substring(end))) invalid();
                current = "";
            } else {
                end = token.lastIndex;
                current = match[1];
            }
            return value;
        }
        function unquote(value) {
            return value.slice(1, -1).replace(/\\(?:u([0-9a-fA-F]{4})|(["\\\x2fbfnrt]))/g,
                function (_, hex, ch) { return hex ? String.fromCharCode(parseInt(hex, 16)) : escapeChars[ch]; });
        }
        function read(depth) {
            if (depth > 32) invalid();
            var value = take();
            if (value.charAt(0) === '"') return unquote(value);
            if (value === "true" || value === "false") return value === "true";
            if (value === "null") return null;
            if (/^[-0-9]/.test(value) && isFinite(+value)) return +value;
            var object = value === "{", close = object ? "}" : "]", result = object ? {} : [];
            if (!object && value !== "[") invalid();
            while (current !== close) {
                if (object) {
                    if (current.charAt(0) !== '"') invalid();
                    var key = unquote(take());
                    if (key === "__proto__" || take() !== ":") invalid();
                    result[key] = read(depth + 1);
                } else result.push(read(depth + 1));
                if (current !== ",") break;
                take();
                if (current === close) invalid();
            }
            if (take() !== close) invalid();
            return result;
        }
        take();
        var result = read(0);
        if (current) invalid();
        return result;
    }

    function valid(reference) {
        try { return !!reference && isValid(reference); } catch (error) { $.writeln("AeLocalizer: invalid reference " + error); return false; }
    }
    // 关闭工程或删除合成后，AE 对失效对象执行严格比较也会抛错。空选区的两个 null 仍然相等。
    function sameHostRef(cached, current) {
        return (!cached || valid(cached)) && cached === current;
    }
    // AE 17/18 没有 Layer.id。引用表只增不复用，图层重排后仍用原 ID。
    var checkedLegacyRefs;
    function layerKey(layer) {
        var id = layer.id;
        if (typeof id === "number") return id;
        var refs = projectState.legacyLayers || (projectState.legacyLayers = []), i;
        for (i = refs.length - 1; i >= 0; i--) if (refs[i] === layer) return i + 1;
        // 批量新增时只清理一次旧引用，已有图层轮询不访问 isValid。
        if (refs !== checkedLegacyRefs) {
            for (i = 0; i < refs.length; i++) if (refs[i] && !valid(refs[i])) refs[i] = null;
            checkedLegacyRefs = refs;
        }
        return refs.push(layer);
    }

    function projectInfo(project) {
        var root = project.rootFolder, file = project.file;
        // 重新打开同一工程时，路径和素材 ID 都可能不变。
        if (!sameHostRef(projectState.root, root)) {
            projectState.legacyLayers = [];
            projectState.menuSnapshot = null;
            projectState.root = root;
            projectState.sessionId = String(new Date().getTime()) + "-" + String(Math.random()).slice(2);
        }
        return {path: file ? file.fsName : null, sessionId: projectState.sessionId};
    }
    function projectIdentity() {
        var project = app.project, comp = project && project.activeItem;
        return {project: project ? projectInfo(project) : {path: null, sessionId: ""},
            compName: comp instanceof CompItem ? String(comp.name) : ""};
    }
    // AE creates different JS wrappers for the same live effect. Replacement
    // invalidates the previous handle even if the new name and index match.
    function menuSnapshot(project, revision, previous) {
        // In 25.5.0.4 a position key advanced the counter by 2–3, a trim by 4
        // and renaming by 5. A duplicate removed before the next sample left
        // extra menus in undo history. Do not explain a larger gap by motion.
        var delta = previous ? revision - previous.source : 0;
        var layers = {}, count = 0, same = delta > 0 && delta <= 5, edit = false;
        var items = project.numItems, i, j, k, comp, layer, key, group, size, row, old, fx;
        for (i = 1; i <= items; i++) {
            comp = project.item(i);
            if (!(comp instanceof CompItem)) continue;
            var total = comp.numLayers;
            for (j = 1; j <= total; j++) {
                layer = comp.layer(j);
                group = layer.property("ADBE Effect Parade");
                if (!group) continue;
                size = group.numProperties;
                if (!size) continue;
                key = comp.id + "/" + layer.id;
                old = previous && previous.layers[key];
                var motion = [j, layer.startTime, layer.inPoint, layer.outPoint, layer.stretch, layer.name];
                var transform = layer.property("ADBE Transform Group");
                if (transform) {
                    var properties = transform.numProperties;
                    for (k = 1; k <= properties; k++) {
                        var prop = transform.property(k);
                        if (!prop || prop.propertyType !== PropertyType.PROPERTY || prop.elided) continue;
                        var kind = prop.propertyValueType;
                        if (kind !== PropertyValueType.OneD && kind !== PropertyValueType.TwoD &&
                                kind !== PropertyValueType.TwoD_SPATIAL && kind !== PropertyValueType.ThreeD &&
                                kind !== PropertyValueType.ThreeD_SPATIAL) continue;
                        var keys = prop.numKeys;
                        motion.push(keys, prop.valueAtTime(0, true));
                        if (keys) motion.push(prop.keyTime(keys), prop.keyValue(keys));
                    }
                }
                row = {layer: layer, effects: [], motion: motion.join("|")};
                if (!old || !sameHostRef(old.layer, layer) || old.effects.length !== size) same = false;
                if (old && row.motion !== old.motion) edit = true;
                for (k = 1; k <= size; k++) {
                    fx = group.property(k);
                    if (same) {
                        var prior = old.effects[k - 1];
                        if (!valid(prior) || prior.propertyIndex !== k || prior.matchName !== fx.matchName) same = false;
                    }
                    row.effects.push(fx);
                }
                layers[key] = row;
                count++;
            }
        }
        // An apparently unchanged stack can also be a duplication followed
        // by deletion. AE may retain both menus for undo in that case.
        return {layers: layers, count: count, source: revision,
            index: same && count === previous.count && edit ? previous.index : revision};
    }
    function localizationRevision() {
        var project = app.project, revision = project && project.revision;
        if (!project || !isFiniteNumber(revision) || revision < 1 || Math.floor(revision) !== revision) return null;
        var session = projectInfo(project).sessionId, snapshot = projectState.menuSnapshot;
        if (hostInfo().build !== "25.5.0.4") return {session: session, revision: revision};
        if (snapshot && revision < snapshot.source) {
            // A revision number reused after a reset cannot identify the prior project.
            projectState.menuSnapshot = null;
            return null;
        }
        if (!snapshot || snapshot.source !== revision) {
            projectState.menuSnapshot = null;
            snapshot = menuSnapshot(project, revision, snapshot);
            if (revision !== project.revision) return null;
            projectState.menuSnapshot = snapshot;
        }
        return {session: session, revision: snapshot.index};
    }
    function hostInfo() {
        var version = String(app.version), parts = /^(\d+\.\d+)(\.\d+)?(?:x(\d+))?$/i.exec(version);
        var number = parts && (parts[3] || app.buildNumber);
        var build = parts && number !== undefined ? parts[1] + (parts[2] || ".0") + "." + number : version;
        return {appId: "AEFT", version: version, build: build};
    }

    function scriptDirectories() {
        var version = /^(\d+)\.(\d+)/.exec(String(app.version));
        if (!version) fail("script_version", "无法识别当前 AE 的脚本目录版本。");
        var major = Number(version[1]), year = major + (major < 22 ? 2003 : 2000);
        var support = String(Folder.appPackage.fsName).replace(/[\\\x2f]+$/, "").replace(/[\\\x2f]AfterFX\.exe$/i, "");
        if (!/[\\\x2f]Support Files$/i.test(support)) support += "/Support Files";
        var docs = Folder.myDocuments.fsName + "/Adobe/After Effects", user = Folder.userData.fsName + "/Adobe/After Effects/" + version[0];
        return {install: support + "/Scripts", panels: user + "/ScriptUI Panels",
            user: [user + "/Scripts", docs + "/Scripts", docs + "/" + version[0] + "/Scripts", docs + " " + year + "/Scripts"]};
    }

    function catalogEffects(visual, requested, titles) {
        var list = app.effects, rows = [], seen = {}, comp = visual && app.project && app.project.activeItem;
        var layers = comp instanceof CompItem ? comp.selectedLayers : [], group = layers.length === 1 && layers[0].property("ADBE Effect Parade");
        for (var i = 0, count = list.length; i < count; i++) {
            var entry = list[i], match = entry.matchName;
            if (!match || (requested !== undefined && match !== requested)) continue;
            var category = entry.category, name = entry.displayName;
            if (!category || !name) continue;
            if (requested !== undefined) return true;
            if (!visual && !titles) rows.push(String(match));
            else if (!seen["$" + match] && (!visual || !/^(?:_?hidden|_?internal|隐藏)$/i.test(category)) &&
                (!group || !group.canAddProperty || group.canAddProperty(match))) {
                seen["$" + match] = true;
                rows.push({match: String(match), displayName: String(name), category: String(category)});
            }
        }
        return requested === undefined ? rows : false;
    }

    // 快找由当前 CEP 宿主直接读取，避免命令行启动器将请求交给另一份 AE。
    function quickLayers(comp) {
        var selected = comp instanceof CompItem ? comp.selectedLayers : [], entries = [], rows = [];
        for (var i = 0; i < selected.length; i++) {
            var layer = selected[i], group = layer.property("ADBE Effect Parade"), stack = [];
            entries.push({ref: layer, index: layer.index, name: String(layer.name), stack: stack});
            for (var j = 1; group && j <= group.numProperties; j++) {
                var ref = group.property(j);
                var row = {layer: i, index: j, name: String(ref.name), matchName: String(ref.matchName)};
                stack.push({ref: ref, row: row});
                rows.push(row);
            }
        }
        return {entries: entries, rows: rows};
    }
    function quickView(read) {
        var layers = [];
        for (var i = 0; i < read.entries.length; i++) layers.push(read.entries[i].name);
        return {token: read.token, layers: layers, instances: read.rows};
    }
    function quickDeadline(args) {
        if (!isFiniteNumber(args.deadline) || new Date().getTime() >= args.deadline)
            fail("quick_expired", "快找请求已过期，未执行。");
    }
    function quickAdd(read, args) {
        var match = args.id, entries = read.entries, i;
        if (typeof match !== "string" || !match || !catalogEffects(false, match))
            fail("effect_unavailable", "当前 AE 已无法使用这个效果。");
        for (i = 0; i < entries.length; i++) {
            var group = entries[i].ref.property("ADBE Effect Parade");
            if (!group || !group.canAddProperty(match)) fail("invalid_layer", "图层「" + entries[i].name + "」不能添加这个效果。");
        }
        return undoGroup("添加效果", function () {
            var rollback = [], failures = [];
            try {
                for (var k = 0; k < entries.length; k++) {
                    quickDeadline(args);
                    var layer = entries[k].ref, stack = layer.property("ADBE Effect Parade"), index = stack.numProperties + 1;
                    var added = addEffect(layer, stack, match, rollback);
                    if (!added || added.propertyIndex !== index || String(added.matchName) !== match)
                        fail("quick_added", "添加效果后核对失败。");
                }
            } catch (error) {
                for (var j = rollback.length - 1; j >= 0; j--) {
                    try { removeEffect(rollback[j]); } catch (restoreError) { failures.push(errorText(restoreError)); }
                }
                if (failures.length) fail("undo_required", errorText(error) + " 请在 AE 中撤销本次操作。" + failures.join("；"));
                throw error;
            }
            return {applied: match, changed: entries.length};
        });
    }
    function quickRemove(read, args) {
        var index = args.index;
        if (!isFiniteNumber(index) || index !== Math.floor(index) || !read.rows[index])
            fail("invalid_effect", "找不到这个效果。");
        var row = read.rows[index], layer = read.entries[row.layer], stack = layer.ref.property("ADBE Effect Parade");
        function changed() { fail("stale_effect", "图层效果已变化，请重新打开快找。"); }
        if (!stack || stack.numProperties !== layer.stack.length) changed();
        for (var j = 0; j < layer.stack.length; j++) {
            var old = layer.stack[j], current = stack.property(j + 1);
            if (!valid(old.ref) || old.ref.propertyIndex !== j + 1 || !current ||
                old.row.matchName !== String(current.matchName) || old.row.name !== String(current.name)) changed();
            if (j + 1 !== row.index && old.row.matchName === row.matchName && old.row.name === row.name)
                fail("ambiguous_effect", "同一图层有重名效果，请先在 AE 中给要删除的效果改名。");
        }
        quickDeadline(args);
        undoGroup("删除效果", function () { removeEffect({layer: layer.ref, index: row.index, matchName: row.matchName}); });
        // 删除后原属性引用会失效。重取同一选区的实例，不能复用旧索引。
        try {
            var refreshed = quickLayers(read.comp);
            read.entries = refreshed.entries;
            read.rows = refreshed.rows;
            projectState.quickRead = read;
            return quickView(read);
        } catch (error) { fail("undo_required", "效果已删除，重新读取失败。请核对图层。" + errorText(error)); }
    }
    function quickEffect(args) {
        var read = projectState.quickRead;
        if (args.action === "dismiss") {
            if (read && args.token === read.token) projectState.quickRead = null;
            return {};
        }
        quickDeadline(args);
        var project = app.project, comp = project && project.activeItem;
        if (args.action === "open") {
            projectState.quickRead = null;
            read = quickLayers(comp);
            read.comp = comp;
            read.session = project && projectInfo(project).sessionId;
            read.token = read.session + ":" + nextGeneration("quickGeneration");
            var result = quickView(read);
            result.effects = catalogEffects(false, undefined, true);
            projectState.quickRead = read;
            return result;
        }
        if (!read || !args.token || read.token !== args.token || !project ||
                read.session !== projectInfo(project).sessionId || !sameHostRef(read.comp, comp) || !read.entries.length)
            fail("stale_selection", "工程或合成已变化，请重新打开快找。");
        projectState.quickRead = null;
        var selected = comp.selectedLayers;
        if (read.entries.length !== selected.length) fail("stale_selection", "选中的图层已变化，请重新打开快找。");
        for (var i = 0; i < selected.length; i++) {
            var entry = read.entries[i], layer = selected[i];
            if (!sameHostRef(entry.ref, layer) || entry.index !== layer.index || entry.name !== String(layer.name))
                fail("stale_selection", "选中的图层已变化，请重新打开快找。");
            if (layer.locked) fail("locked_layer", "请解锁「" + entry.name + "」后重试。");
        }
        if (args.action === "add") return quickAdd(read, args);
        if (args.action === "remove") return quickRemove(read, args);
        fail("invalid_action", "快找操作无效。");
    }

    function runScript(args) {
        var denied = "只能运行当前 AE 脚本目录内的 .jsx 或 .jsxbin 文件。";
        if (typeof args.path !== "string" || !/\.jsx(bin)?$/i.test(args.path) ||
                /[\x00-\x1f]/.test(args.path) || /:/.test(args.path.substring(2))) fail("invalid_script", denied);
        var file = nativeFile(args.path, true), path = file.fsName, canonical = scriptPath(path);
        if (file.alias || canonical !== scriptPath(args.path)) fail("invalid_script", denied);
        var dirs = scriptDirectories(), roots = [dirs.install, dirs.panels].concat(dirs.user);
        for (var i = 0; i < roots.length; i++) {
            var prefix = scriptPath(roots[i]) + "/";
            if (canonical.indexOf(prefix) === 0) break;
        }
        if (i === roots.length) fail("invalid_script", denied);
        var parts = canonical.substring(prefix.length).split("/"), panel = roots[i] === dirs.panels;
        if (!parts[0] || parts.length > 4) fail("invalid_script", denied);
        for (var parent = file.parent, j = parts.length - 1; j >= 0; j--) {
            if (!parent || parent.alias) fail("invalid_script", denied);
            if (j === 0) break;
            var dir = parts[j - 1];
            if (!dir || /[. ]$|^(?:startup|shutdown|\(.*\))$/.test(dir)) fail("invalid_script", denied);
            if (dir === "scriptui panels") panel = true;
            parent = parent.parent;
        }
        var name = String(path).replace(/^.*[\\\x2f]/, ""), fallbackReason = "";
        try {
            if (panel) {
                var unique = args.menuUnique === true, command = unique && app.findMenuCommandId(name);
                if (command > 0) {
                    app.executeCommand(command);
                    return {opened: "menu", fileName: name};
                }
                fallbackReason = (unique ? "窗口菜单未找到完整文件名" : "存在同名面板或无法确认菜单唯一性") +
                    "，已按路径运行「" + name + "」，可能无法停靠。";
                $.writeln(fallbackReason);
            }
            var result = $.evalFile(file);
            if (result instanceof Error) throw result;
            return {opened: "file", fileName: name, fallback: panel, fallbackReason: fallbackReason};
        } catch (error) { fail("script_failed", "运行「" + name + "」失败：" + errorText(error)); }
    }

    function compInfo(comp) {
        return {id: comp.id, name: String(comp.name), frameDuration: comp.frameDuration, duration: comp.duration,
            displayStartTime: comp.displayStartTime, width: comp.width, height: comp.height, pixelAspect: comp.pixelAspect};
    }
    function hasProperties(layer, matchName) {
        var group = layer.property(matchName);
        return !!group && group.numProperties > 0;
    }
    function hasEnabledLayerStyle(layer) {
        var styles = layer.property("ADBE Layer Styles");
        // AE exposes disabled placeholders even when no layer style was ever applied.
        for (var i = 1, count = styles && styles.numProperties; i <= count; i++) {
            var style = styles.property(i);
            if (style && style.enabled && style.matchName !== "ADBE Blend Options Group") return true;
        }
        return false;
    }

    function isAnimated(p) { return p.numKeys > 0 || p.expressionEnabled || p.dimensionsSeparated; }
    function staticValue(group, key, target) {
        var property = group.property(key);
        if (!property || isAnimated(property)) return false;
        var value = property.value;
        if (typeof target === "number") return near(value, target);
        // AE can expose a default Z component on a 2D layer's transform.
        if (!value || (value.length !== 2 && value.length !== 3)) return false;
        for (var i = 0; i < value.length; i++) if (!near(value[i], target[i])) return false;
        return true;
    }

    var mediaFileName = /\.(mp4|mov|m4v|mxf|avi|mkv|webm|mpg|mpeg|mts|m2ts|wmv|wav|aif|aiff|mp3|flac|m4a|ogg|png|jpe?g|bmp|tiff?|webp)$/i;
    // 字幕可直接用源音频时，蒙版、混合和视觉变换仍可能要求 AE 渲染画面。
    function footageReason(comp, layer, row, source, media, file, effects, start, end) {
        if (source instanceof CompItem) return "预合成需要按 AE 画面渲染。";
        if (!file || !mediaFileName.test(file.name)) return "请选择一个可读的素材文件图层。";
        var changed = "代理或素材解释改变了画面取样，需要按 AE 画面渲染。";
        if (source.useProxy) return changed;
        var video = source.hasVideo, audio = source.hasAudio, once = !row.isStill && media.loop === 1;
        var clock = once && near(media.nativeFrameRate, source.frameRate) && media.removePulldown === PulldownPhase.OFF;
        var retimed = layer.timeRemapEnabled || row.stretch !== 100, levels = audio && layer.property("ADBE Audio Group");
        var volume = !levels || staticValue(levels, "ADBE Audio Levels", [0, 0]);
        if (audio && row.hasAudio && !retimed && !effects && volume && (video ? clock : once) &&
            start >= -epsilon && end <= row.sourceDuration + epsilon)
            row.subtitleSource = {sourceIn: Math.max(0, start), sourceOut: Math.min(row.sourceDuration, end)};
        if (media.invertAlpha || (media.hasAlpha && media.alphaMode !== AlphaMode.STRAIGHT) ||
            (!row.isStill && (!clock || media.fieldSeparationType !== FieldSeparationType.OFF ||
                (video && /\.(png|jpe?g|bmp|tiff?|webp)$/i.test(file.name))))) return changed;
        if (retimed || layer.frameBlending) return "时间重映射、伸缩或帧混合需要按 AE 画面渲染。";
        if (effects || hasProperties(layer, "ADBE Mask Parade") || hasEnabledLayerStyle(layer) || layer.hasTrackMatte)
            return "效果、蒙版、图层样式或轨道遮罩需要按 AE 画面渲染。";
        if (audio && (!row.hasAudio || !volume)) return "音频开关或音量设置需要按 AE 声音渲染。";
        if (!video) return "";
        var group = layer.property("ADBE Transform Group"), w = source.width, h = source.height;
        if (layer.threeDLayer || layer.parent || !row.hasVideo || layer.preserveTransparency ||
            comp.width < w || comp.height < h || !near(comp.pixelAspect, source.pixelAspect) ||
            !group || !staticValue(group, "ADBE Anchor Point", [w / 2, h / 2, 0]) ||
            !staticValue(group, "ADBE Position", [comp.width / 2, comp.height / 2, 0]) ||
            !staticValue(group, "ADBE Scale", [100, 100, 100]) ||
            !staticValue(group, "ADBE Rotate Z", 0) || !staticValue(group, "ADBE Opacity", 100))
            return "图层的变换或合成设置需要按 AE 画面渲染。";
        return "";
    }

    function layerInfo(comp, layer, bounds, effects) {
        var source = layer instanceof AVLayer ? layer.source : null, footage = source instanceof FootageItem;
        var file = footage ? source.file : null, available = file && file.exists ? file : null, media = footage && source.mainSource;
        var modified = available && available.modified, start = layer.inPoint, end = layer.outPoint, locked = layer.locked;
        var row = {id: layerKey(layer), index: layer.index, name: String(layer.name), inPoint: start, outPoint: end,
            startTime: layer.startTime, stretch: layer.stretch, sourceId: source ? source.id : null,
            sourcePath: file ? file.fsName : null, sourceIn: null, sourceOut: null,
            sourceDuration: source ? source.duration : null, sourceFrameDuration: source ? source.frameDuration : null,
            sourceFileSize: available ? available.length : null, sourceModified: modified ? modified.getTime() : null,
            rangeStart: Math.max(0, start, bounds ? bounds.rangeStart : 0),
            rangeEnd: Math.min(comp.duration, end, bounds ? bounds.rangeEnd : end),
            eligible: false, mediaMode: null, canReplace: false,
            hasVideo: layer.hasVideo === true ? layer.enabled === true : !!(source && source.hasVideo && layer.enabled),
            hasAudio: layer.audioEnabled !== false && !!(layer.hasAudio || (source && source.hasAudio)),
            isStill: !!(footage && media.isStill)};
        if (locked || layer.adjustmentLayer || layer.guideLayer || layer.nullLayer || layer.isTrackMatte ||
            (!row.hasVideo && !row.hasAudio) || (source && source.footageMissing))
            row.reason = locked ? "图层已锁定。" : "该图层无法单独输出画面或声音。";
        else if (row.rangeEnd - row.rangeStart < comp.frameDuration * (1 - epsilon)) row.reason = "所选区间不足一帧。";
        else if (row.hasVideo && layer.blendingMode !== BlendingMode.NORMAL)
            row.reason = "图层需要下方画面来混合，请先将相关图层预合成。";
        if (row.reason) return row;

        var sourceIn = row.rangeStart - row.startTime, sourceOut = row.rangeEnd - row.startTime;
        if (row.hasAudio) row.subtitleSource = null;
        if (effects === undefined) effects = hasProperties(layer, "ADBE Effect Parade");
        var reason = footageReason(comp, layer, row, source, media, available, effects, sourceIn, sourceOut);
        if (!reason && !row.isStill && (sourceIn < -epsilon || sourceOut > row.sourceDuration + epsilon))
            reason = "所选区间超出素材的源文件时间。";
        row.mediaMode = reason ? "render" : "direct";
        if (!reason) {
            row.sourceIn = row.isStill ? 0 : Math.max(0, sourceIn);
            row.sourceOut = row.isStill ? row.rangeEnd - row.rangeStart : Math.min(row.sourceDuration, sourceOut);
            row.eligible = row.hasVideo && !row.isStill;
            row.canReplace = near(row.rangeStart, start) && near(row.rangeEnd, end);
        }
        if (!row.eligible) row.reason = reason || "自动分段需要视频图层。";
        return row;
    }

    // 审计只取参数名。每个实例限制实际读取数，每种效果另限制去重后的条目数。
    function readParameters(effect, record, audit) {
        var rows = audit ? record.row.parameters : (record.row.parameters = []), remaining = 2000, path = [], refs = record.parameters;
        function walk(group, depth) {
            if (depth >= 20) { if (audit) audit.truncated = true; return; }
            for (var i = 1, count = group.numProperties; i <= count; i++) {
                if (!remaining || rows.length >= 2000) break;
                if (!audit) path[depth] = i;
                try {
                    var prop = group.property(i);
                    if (prop.propertyType !== PropertyType.PROPERTY) walk(prop, depth + 1);
                    else if (audit) {
                        remaining--;
                        var name = String(prop.name || ""), key = "$" + name;
                        if (name && !refs[key]) { refs[key] = true; rows.push(name); }
                        if (!remaining || rows.length === 2000) audit.truncated = true;
                    } else {
                        var at = path.slice(0, depth + 1);
                        rows.push({name: String(prop.name), matchName: String(prop.matchName), path: at});
                        refs[at.join(".")] = prop;
                    }
                } catch (error) {
                    if (audit) audit.truncated = true;
                    else $.writeln("AeLocalizer: cannot read effect parameter " + path.slice(0, depth + 1).join(".") + " " + error);
                }
            }
        }
        walk(effect, 0);
    }

    function auditProjectEffects(args) {
        var scope = args.scope, project = app.project;
        if (scope !== "activeComp" && scope !== "project") fail("invalid_request", "请选择当前合成或整个工程。");
        var result = {scope: scope, compCount: 0, layerCount: 0, truncated: false, effects: []};
        if (!project) return result;
        var catalog = app.effects, installed = {}, byEffect = {};
        for (var i = 0, count = catalog.length; i < count; i++) {
            var entry = catalog[i], match = entry.matchName;
            // 缺失的插件也可能留在目录中，分类为空且版本为 0。
            if (match && (entry.category || (entry.version && entry.version !== "0.0x0"))) installed["$" + match] = entry;
        }

        function scan(effect) {
            var match = String(effect.matchName || ""), name = String(effect.name || match);
            var id = match ? "$" + match : "#" + name, record = byEffect[id];
            if (!record) {
                var known = installed[id], row = {matchName: match, name: String(known && known.displayName || name),
                    count: 0, missing: !known, parameters: []};
                record = byEffect[id] = {row: row, parameters: {}};
                result.effects.push(row);
            }
            record.row.count++;
            readParameters(effect, record, result);
        }

        var all = scope === "project", items = all ? project.numItems : 1;
        for (var j = 1; j <= items; j++) {
            var comp = all ? project.item(j) : project.activeItem;
            if (!(comp instanceof CompItem)) continue;
            var layers = comp.numLayers, limit = Math.min(layers, 2000 - result.layerCount);
            if (result.compCount === 200 || (!limit && layers)) { result.truncated = true; break; }
            result.compCount++;
            result.layerCount += limit;
            for (var k = 1; k <= limit; k++) {
                try {
                    var stack = comp.layer(k).property("ADBE Effect Parade"), effects = stack && stack.numProperties;
                } catch (error) { result.truncated = true; continue; }
                for (var n = 1; n <= effects; n++) {
                    try { scan(stack.property(n)); } catch (error) { result.truncated = true; }
                }
            }
            if (limit < layers) { result.truncated = true; break; }
        }
        return result;
    }

    function selectionKey(sessionId, comp, ids) {
        if (!ids) {
            var layers = comp.selectedLayers;
            ids = [];
            for (var i = 0; i < layers.length; i++) ids.push(layerKey(layers[i]));
        }
        return sessionId + ":" + (comp instanceof CompItem ? comp.id : "") + ":" + ids.join(",");
    }

    // 效果组重排会使旧引用失效。轻量轮询只能在引用仍一致时沿用已读取的参数。
    // 面板重载后沿用计数器，旧令牌不能命中新选区。
    function nextGeneration(key) { return projectState[key] = (projectState[key] || 0) + 1; }
    var effectState;
    function sameEffect(a, b) { return a.layerId === b.layerId && a.index === b.index && a.name === b.name && a.matchName === b.matchName; }
    function sameEffectStack(previous, refs, parameters) {
        if (refs.length !== previous.length) return false;
        try {
            for (var i = 0; i < refs.length; i++) {
                var a = previous[i], b = refs[i];
                if (!sameEffect(a.row, b.row) || a.layer !== b.layer || a.effect !== b.effect ||
                    ((!i || a.layer !== previous[i - 1].layer) && !valid(a.layer)) ||
                    !valid(a.effect) || a.effect.propertyIndex !== b.row.index) return false;
                if (!parameters) continue;
                var before = a.row.parameters, after = b.row.parameters;
                if (before.length !== after.length) return false;
                for (var j = 0; j < before.length; j++) {
                    var path = before[j].path.join("."), property = a.parameters[path];
                    if (path !== after[j].path.join(".") || before[j].name !== after[j].name ||
                        before[j].matchName !== after[j].matchName || property !== b.parameters[path] || !valid(property)) return false;
                }
            }
            return true;
        } catch (error) { $.writeln("AeLocalizer: cannot reuse effect selection " + error); return false; }
    }

    function selection(args) {
        var range = args.range === undefined ? "layer" : args.range;
        if (range !== "layer" && range !== "workArea") fail("invalid_request", "不支持该处理区间。");
        var linked = $.global && $.global.yingBlender;
        if (linked && typeof linked.refresh === "function") linked.refresh();
        var project = app.project, comp = project.activeItem, active = comp instanceof CompItem;
        var result = {host: hostInfo(), project: projectInfo(project), composition: active ? compInfo(comp) : null,
            layers: [], effects: [], range: range};
        // The service starts one read-only index when CEP connects. Do not
        // walk the layer stack on subsequent selection polls.
        if (result.host.build === "25.5.0.4") {
            try {
                var initial = projectState.menuSnapshot;
                if (!initial) result.host.menuProject = localizationRevision();
                else if (initial.source === project.revision) {
                    result.host.menuProject = {session: result.project.sessionId, revision: initial.index};
                }
            }
            catch (error) { $.writeln("AeLocalizer: initial menu snapshot unavailable " + error); }
        }
        var refs = [], ids = [], parameters = args.includeParameters === true, layers = active ? comp.selectedLayers : [];
        var start = active && range === "workArea" ? comp.workAreaStart : null;
        var bounds = start === null ? null : {rangeStart: start, rangeEnd: start + comp.workAreaDuration};
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i], stack = layer.property("ADBE Effect Parade");
            var count = stack ? stack.numProperties : 0, row = layerInfo(result.composition, layer, bounds, count);
            // 裁入点不改变图片序列的素材时间原点。
            if (layers.length === 1 && !row.isStill && row.sourceFrameDuration > 0 &&
                /[\\\x2f]frame-00000001\.png$/i.test(row.sourcePath || "")) {
                var seconds;
                if (layer.timeRemapEnabled) seconds = layer.property("ADBE Time Remapping").valueAtTime(comp.time, false);
                else if (row.stretch > 0) seconds = (comp.time - row.startTime) * 100 / row.stretch;
                if (isFiniteNumber(seconds)) row.sequenceFrame = Math.floor(seconds / row.sourceFrameDuration + epsilon);
            }
            result.layers.push(row);
            ids.push(row.id);
            for (var j = 1; j <= count; j++) {
                var effect = stack.property(j), item = {name: String(effect.name), matchName: String(effect.matchName), layerId: row.id, index: j};
                var ref = {effect: effect, row: item, layer: layer, parameters: parameters && {}};
                if (parameters) readParameters(effect, ref);
                refs.push(ref);
                result.effects.push(item);
            }
        }
        var key = selectionKey(result.project.sessionId, comp, ids), old = effectState;
        if (!old || old.key !== key || !sameHostRef(old.comp, comp) || (parameters && !old.parameters) || !sameEffectStack(old.refs, refs, parameters))
            effectState = {comp: comp, key: key, refs: refs, parameters: parameters, token: String(nextGeneration("effectGeneration"))};
        result.selectionToken = effectState.token;
        for (var k = 0; k < refs.length; k++) refs[k].row.refId = effectState.token + ":" + k;
        return result;
    }

    function locateEffect(args) {
        var id = args.refId, match = typeof id === "string" && /^\d+:(\d+)$/.exec(id);
        var ref = match && effectState && effectState.refs[+match[1]];
        if (!ref || ref.row.refId !== id || !sameEffect(ref.row, args) || !/\S/.test(args.name)) stale();
        var project = app.project, comp = project.activeItem, layer = ref.layer, effect = ref.effect;
        if (!sameHostRef(effectState.comp, comp) || selectionKey(projectInfo(project).sessionId, comp) !== effectState.key) stale();
        try {
            if (!valid(layer) || !valid(effect) || layer.containingComp !== comp || !layer.selected ||
                layer.property("ADBE Effect Parade").property(args.index) !== effect || effect.propertyIndex !== args.index ||
                String(effect.matchName) !== args.matchName || String(effect.name) !== args.name) stale();
            var path = args.parameterPath, property = effect;
            if (path !== undefined) {
                if (!isIndexPath(path) || !ref.parameters || !args.parameterMatchName) stale();
                property = ref.parameters[path.join(".")];
                if (!valid(property) || String(property.matchName) !== args.parameterMatchName || propertyAt(effect, path) !== property) stale();
            }
            property.selected = true;
            return {selected: property.selected === true};
        } catch (error) { fail("stale_selection", "效果或所选图层已经变化，请刷新后重试。"); }
    }

    // JSON 往返时 AE 会舍入帧内小数。仅源文件时间允许双方同时为空。
    function sameTimes(before, current, fields, nullable) {
        for (var i = 0; i < fields.length; i++) {
            var a = before[fields[i]], b = current[fields[i]];
            if (nullable && a === null && b === null) continue;
            if (typeof a !== "number" || typeof b !== "number" || !near(a, b)) return false;
        }
        return true;
    }

    function sameLayer(before, current) {
        return before.id === current.id && before.stretch === current.stretch &&
            before.sourceId === current.sourceId && before.sourcePath === current.sourcePath &&
            before.sourceFileSize === current.sourceFileSize && before.sourceModified === current.sourceModified &&
            (before.mediaMode === undefined || (before.mediaMode === current.mediaMode && before.hasVideo === current.hasVideo &&
                before.hasAudio === current.hasAudio && before.isStill === current.isStill)) &&
            (before.subtitleSource === undefined || (before.subtitleSource === null ? current.subtitleSource === null :
                !!current.subtitleSource && sameTimes(before.subtitleSource, current.subtitleSource, ["sourceIn", "sourceOut"]))) &&
            sameTimes(before, current, ["inPoint", "outPoint", "startTime", "rangeStart", "rangeEnd"]) &&
            (before.mediaMode === "render" || sameTimes(before, current, ["sourceIn", "sourceOut"], true)) &&
            sameTimes(before, current, ["sourceDuration", "sourceFrameDuration"], true);
    }

    function capturedComp(project, frozen) {
        if (!frozen || !frozen.project || !frozen.composition || !isArray(frozen.layers) ||
            (frozen.range !== "layer" && frozen.range !== "workArea"))
            fail("invalid_request", "缺少任务记录中的项目、合成或图层。");
        if (projectInfo(project).sessionId !== frozen.project.sessionId) stale();
        var comp = project.itemByID(frozen.composition.id);
        if (!(comp instanceof CompItem) || !sameTimes(frozen.composition, comp, ["frameDuration", "duration", "displayStartTime"]) ||
            (frozen.composition.width !== undefined && !sameTimes(frozen.composition, comp, ["width", "height", "pixelAspect"]))) stale();
        return comp;
    }

    // 固定在任务起点采样，切换选层、工作区或播放头不改变媒体指纹。
    function mediaFingerprint(comp, target, time, targetId) {
        var hash = 5381, seen = {}, complete = true;
        function append(value) {
            var text = encode(value);
            for (var i = 0; i < text.length; i++) hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
        }
        function datum(value) {
            if (!value || typeof value !== "object" || isArray(value)) return value;
            if (value.vertices !== undefined) return [value.vertices, value.inTangents, value.outTangents, value.closed,
                value.featherSegLocs, value.featherRelSegLocs, value.featherRadii, value.featherTypes];
            if (value.text !== undefined) return [value.text, value.font, value.fontSize, value.applyFill && value.fillColor,
                value.applyStroke && value.strokeColor, value.strokeWidth, value.tracking, value.leading, String(value.justification)];
            if (value.comment !== undefined) return [value.comment, value.duration, value.chapter];
            return String(value);
        }
        function property(p, maskGroup) {
            if (!p) return;
            var count = p.numProperties;
            append([p.matchName, p.enabled, count]);
            if (maskGroup || p.matchName === "ADBE Mask Atom") {
                try {
                    if (p.inverted !== undefined) append(["inverted", p.inverted]);
                    if (p.maskMode !== undefined) append(["maskMode", String(p.maskMode)]);
                } catch (error) { complete = false; }
            }
            if (p.propertyType !== PropertyType.PROPERTY && count !== undefined) {
                for (var i = 1; i <= count; i++) property(p.property(i), p.matchName === "ADBE Mask Parade");
                return;
            }
            if (p.canSetExpression) append([p.expressionEnabled, p.expression]);
            // AE 为未使用的图层样式也列出渐变占位项。NO_VALUE 没有数值可取，
            // 仍记录属性位置、开关和类型，保留相邻参数及关键帧的完整核对。
            if (p.propertyValueType === PropertyValueType.NO_VALUE) {
                append(["NO_VALUE", p.numKeys]);
                return;
            }
            try { append(datum(p.valueAtTime ? p.valueAtTime(time, true) : p.value)); } catch (error) { complete = false; }
            for (var j = 1, keys = p.numKeys, spatial = keys && p.isSpatial; j <= keys; j++) {
                try { append(p.keyTime(j)); } catch (error) { complete = false; }
                try { append(datum(p.keyValue(j))); } catch (error) { complete = false; }
                var eases = [];
                try {
                    var inward = p.keyInTemporalEase(j), outward = p.keyOutTemporalEase(j);
                    if (inward.length !== outward.length) complete = false;
                    for (var k = 0; k < inward.length; k++) eases.push([inward[k].speed, inward[k].influence, outward[k].speed, outward[k].influence]);
                } catch (error) { complete = false; }
                try { append([String(p.keyInInterpolationType(j)), String(p.keyOutInterpolationType(j)), eases]); }
                catch (error) { complete = false; append(eases); }
                if (spatial) try { append([p.keyInSpatialTangent(j), p.keyOutSpatialTangent(j), p.keyRoving(j)]); }
                catch (error) { complete = false; }
            }
        }
        var groups = ["ADBE Transform Group", "ADBE Effect Parade", "ADBE Mask Parade", "ADBE Layer Styles",
            "ADBE Audio Group", "ADBE Time Remapping", "ADBE Text Properties", "ADBE Root Vectors Group",
            "ADBE Camera Options Group", "ADBE Light Options Group", "ADBE Material Options Group", "ADBE Marker", "ADBE Layer Overrides"];
        function layerState(layer) {
            if (!layer) return;
            var id = layer === target ? targetId : layerKey(layer);
            if (seen["l" + id]) return;
            seen["l" + id] = true;
            append([id, layer.startTime, layer.inPoint, layer.outPoint, layer.stretch, layer.enabled,
                layer.audioEnabled, layer.timeRemapEnabled, layer.frameBlending, layer.threeDLayer, layer.motionBlur,
                String(layer.blendingMode), String(layer.trackMatteType), layer.preserveTransparency,
                layer.collapseTransformation, layer.adjustmentLayer, layer.guideLayer]);
            for (var i = 0; i < groups.length; i++) property(layer.property(groups[i]));
            var source = layer.source;
            if (source instanceof CompItem) compositionState(source, true);
            else if (source instanceof FootageItem) {
                var file = source.file, media = source.mainSource, proxySource = source.proxySource, proxy = proxySource && proxySource.file;
                var modified = file && file.modified, proxyModified = proxy && proxy.modified;
                append([source.id, source.width, source.height, source.pixelAspect, source.duration, source.frameRate,
                    media.loop, media.nativeFrameRate, String(media.alphaMode), media.invertAlpha,
                    String(media.fieldSeparationType), String(media.removePulldown), source.useProxy,
                    file && file.fsName, file && file.length, modified && modified.getTime(),
                    proxy && proxy.fsName, proxy && proxy.length, proxyModified && proxyModified.getTime()]);
            }
            layerState(layer.parent);
            var matte = layer.trackMatteLayer;
            if (matte) layerState(matte);
            else if (layer.hasTrackMatte && layer.index > 1) layerState(layer.containingComp.layer(layer.index - 1));
        }
        function compositionState(item, nested) {
            var id = item.id;
            if (seen["c" + id]) return;
            seen["c" + id] = true;
            append([id, item.width, item.height, item.pixelAspect, item.frameDuration, item.duration, item.motionBlur,
                item.shutterAngle, item.shutterPhase, item.frameBlending, String(item.renderer)]);
            if (!nested && !target.threeDLayer) return;
            for (var i = 1, count = item.numLayers; i <= count; i++) {
                var layer = item.layer(i);
                if (nested || (!layer.source && !layer.hasVideo)) layerState(layer);
            }
        }
        compositionState(comp, false);
        layerState(target);
        return {value: String(hash), complete: complete};
    }

    function sourceIndex(layers) {
        var rows = {};
        for (var i = 0; i < layers.length; i++) {
            var row = layers[i];
            if (!row || typeof row.id !== "number" || rows[row.id]) return null;
            rows[row.id] = row;
        }
        return rows;
    }

    // 同一请求可含多个语言的字幕。只在本次写入前复用已核对的图层和媒体指纹。
    function capturedSources(project, frozen, mode) {
        var comp = capturedComp(project, frozen), rows = sourceIndex(frozen.layers), hits = {}, legacy = !project.layerByID;
        if (!rows) fail("invalid_request", "来源图层的身份无效。");
        function get(id) {
            var before = typeof id === "number" && rows[id];
            if (!before) fail("invalid_request", "任务结果未对应到来源图层。");
            if (hits[id]) return hits[id];
            var layer = legacy ? projectState.legacyLayers[id - 1] : project.layerByID(id);
            if (!layer || (legacy && !valid(layer)) || layer.containingComp !== comp) stale();
            var current = layerInfo(comp, layer, frozen.range === "workArea" ? before : null);
            if ((!current.mediaMode && mode !== "range") || !sameLayer(before, current)) stale();
            var check = before.mediaFingerprint !== undefined;
            if (check || mode === "prepare") {
                var fingerprint = mediaFingerprint(comp, layer, check ? before.rangeStart : current.rangeStart, id);
                if (check && (before.mediaFingerprintComplete === false || !fingerprint.complete || before.mediaFingerprint !== fingerprint.value)) stale();
            }
            return hits[id] = {layer: layer, row: current, before: before, fingerprint: fingerprint};
        }
        return {comp: comp, get: get};
    }

    function nativeFile(path, mustExist) {
        if (typeof path !== "string" || !/^(?:[a-z]:[\\\x2f]|\\\\|\x2f)/i.test(path)) fail("invalid_path", "文件需要使用绝对路径。");
        var file = new File(path);
        if (mustExist && !file.exists) fail("file_missing", "找不到文件「" + file.displayName + "」。");
        return file;
    }
    function undoGroup(label, operation) {
        app.beginUndoGroup(label);
        try { return operation(); } finally { app.endUndoGroup(); }
    }
    function rollbackSteps(steps, method, last) {
        var restored = true;
        for (var i = last === undefined ? steps.length - 1 : last; i >= 0; i--) {
            try { if (method) steps[i][method](); else steps[i](); }
            catch (error) { restored = false; $.writeln("AeLocalizer: rollback failed " + error); }
        }
        return restored;
    }
    function removeCreated(created) { return rollbackSteps(created, "remove"); }
    function applyEdits(edits, after) {
        var i = 0;
        try {
            for (; i < edits.length; i++) edits[i].apply();
            if (after) after();
        } catch (error) {
            // AE 可能先写值后报错，出错的那一项也要回退。
            if (!rollbackSteps(edits, "restore", Math.min(i, edits.length - 1))) fail("undo_required", "操作未能完整回退，请在 AE 中撤销本次操作。");
            throw error;
        }
    }
    function performEdits(label, edits, after) { if (edits.length) undoGroup(label, function () { applyEdits(edits, after); }); }

    // 先恢复已有图层的引用和属性，再按创建的逆序移除新图层及其素材。
    function editBatch(label, subject, operation, selected) {
        var created = [], restore = [];
        function track(item) { created.push(item); return item; }
        return undoGroup("AeLocalizer " + label, function () {
            try { return operation(track, restore); } catch (error) {
                var restored = rollbackSteps(restore);
                if (!removeCreated(created) || !restored) fail("undo_required", subject + "未能完整回退，请在 AE 中撤销本次操作。");
                throw error;
            } finally {
                if (selected) for (var j = 0; j < selected.length; j++) selected[j].selected = true;
            }
        });
    }

    function changeField(restore, layer, key, before, value) {
        restore.push(function () { layer[key] = before; });
        layer[key] = value;
    }

    function setting(settings, en, zh) { return settings[en] === undefined ? settings[zh] : settings[en]; }
    function numericSetting(output, en, zh) {
        try {
            if (GetSettingsFormat.NUMBER === undefined) return undefined;
            var settings = output.getSettings(GetSettingsFormat.NUMBER);
            if (settings) return setting(settings, en, zh);
        } catch (error) { $.writeln("AeLocalizer: cannot verify " + en + " " + error); }
    }
    function hasRgbAlpha(output, settings) {
        if (!settings) return false;
        var channels = String(settings.Channels || settings["通道"] || "").replace(/^\s+|\s+$/g, "");
        if (/^RGB\s*[+＋]\s*(?:Alpha|透明(?:通道)?)$/i.test(channels)) return true;
        if (/^RGB(?:\s*通道)?$/i.test(channels) || (!/RGB/i.test(channels) && /Alpha|透明/i.test(channels))) return false;
        return Number(numericSetting(output, "Channels", "通道")) === 1;
    }
    function outputColor(settings) { return String(settings.Color || settings["颜色"] || ""); }
    function premultiplied(settings) { return /^Premultiplied|预乘/i.test(outputColor(settings)); }
    function confirmStraight(settings) {
        var color = outputColor(settings);
        if (!/^\s*(?:Straight|直接|直通)\s*(?:[(（]\s*(?:Unmatted|无杂边|无蒙版|未遮罩)\s*[)）])?\s*$/i.test(color))
            fail("alpha_straight_failed", "AE 未确认直通 Alpha 输出（当前：" + (color || "未知") + "）。");
    }
    function videoOutputEnabled(output, settings) {
        var raw = setting(settings, "Video Output", "视频输出"), text = String(raw).replace(/^\s+|\s+$/g, "");
        if (/^(?:false|off|0|关|关闭|停用|否)$/i.test(text)) return false;
        if (/^(?:true|on|1|开|开启|打开|启用|已启用|是)$/i.test(text)) return true;
        var flag = numericSetting(output, "Video Output", "视频输出");
        return flag === undefined ? raw === undefined : !!Number(flag);
    }
    function videoOutputSuffix(output, settings) {
        if (!settings || !videoOutputEnabled(output, settings)) return null;
        var format = String(settings.Format || settings["格式"] || ""), file = output.file, name = file && file.name ? String(file.name) : "";
        if (/sequence|序列/i.test(format) || name.indexOf("[#") >= 0) return null;
        var extension = /\.[a-z0-9]+$/i.exec(name), suffix;
        if (extension) extension = extension[0].toLowerCase();
        if (/^(?:AVI\b|Video\s+for\s+Windows\b|视频\s*for\s*Windows\b|Windows\s*视频|适用于\s*Windows\s*的视频)/i.test(format)) suffix = ".avi";
        else if (/^(?:QuickTime\b|Apple\s*ProRes\b)/i.test(format)) suffix = ".mov";
        else if (/^(?:H\.?264\b|H\.?265\b|HEVC\b|MPEG[ -]?4\b|MP4\b)/i.test(format)) suffix = ".mp4";
        else if (/^MXF\b/i.test(format)) suffix = ".mxf";
        else if (/^\.(?:avi|mov|mp4|mxf)$/.test(extension) &&
            !/^(?:WAV|AIFF|MP3|Audio|音频|PNG|TIFF?|JPEG|JPG|PSD|Photoshop|OpenEXR|EXR|TGA|Targa|DPX|Cineon|IFF|SGI)\b/i.test(format))
            suffix = extension;
        return extension && extension !== suffix ? null : suffix;
    }

    function outputModule(item) {
        var output = item.outputModule(1);
        if (!valid(output)) fail("render_template", "AE 渲染队列缺少有效的输出模块。");
        return output;
    }
    function missingAlpha() { fail("alpha_module_missing", "AE 没有支持 RGB + Alpha 的无损视频输出模块。"); }
    function compositionOutput(item, file, alpha, preview, queue, comp) {
        var output = outputModule(item), ext = /\.[^.]+$/.exec(file.name), wanted = ext && ext[0].toLowerCase();
        function candidate(module, template) {
            if (!module || typeof module.getSettings !== "function") return null;
            try {
                var settings = module.getSettings(GetSettingsFormat.STRING), suffix = videoOutputSuffix(module, settings);
                if (!suffix) return null;
                if (alpha) {
                    var codec = settings["Video Codec"] || settings.Codec || settings["视频编解码器"] || settings["编解码器"] || "";
                    var lossless = /lossless|无损/i.test(template || "") || /^(?:none|uncompressed|animation|png|ffv1|lossless|无压缩|动画)$/i.test(codec);
                    if (!lossless || !hasRgbAlpha(module, settings)) return null;
                }
                return {template: template, suffix: suffix, output: module, settings: settings};
            } catch (error) {
                $.writeln("AeLocalizer: cannot read output module " + (template || "default") + ": " + error);
                return null;
            }
        }
        var choice = candidate(output, null), templates;
        if (!choice || (preview && wanted && choice.suffix !== wanted)) {
            try { templates = output.templates; } catch (error) { $.writeln("AeLocalizer: cannot list output templates: " + error); }
        }
        // Format 只读，试用模板必须隔离在临时队列项，避免改掉可用的默认格式。
        if (templates && templates.length) {
            var probe = queue.items.add(comp);
            try {
                if (probe) probe.render = false;
                for (var i = 0; probe && i < templates.length; i++) {
                    var name = templates[i];
                    if (typeof name !== "string" || /^\s*(?:_HIDDEN|$)/i.test(name) || (preview && /^AVI\s+DV\b/i.test(name))) continue;
                    try {
                        var module = probe.outputModule(1);
                        if (!module) continue;
                        module.applyTemplate(name);
                        var option = candidate(probe.outputModule(1), name);
                        if (!option) continue;
                        if (!wanted || option.suffix === wanted) { choice = option; break; }
                        if (!choice) choice = option;
                    } catch (error) { $.writeln("AeLocalizer: cannot apply output template " + name + ": " + error); }
                }
            } finally { if (probe) probe.remove(); }
        }
        // 改模板或颜色后 AE 可能令旧模块失效，必须重取并核对实际设置。
        function verify() {
            var actual = choice && candidate(item.outputModule(1), choice.template);
            if (!actual || actual.suffix !== choice.suffix) {
                if (alpha) missingAlpha();
                fail("render_template", "AE 没有可用的单文件视频输出模块。");
            }
            return actual;
        }
        if (choice && choice.template) outputModule(item).applyTemplate(choice.template);
        choice = verify();
        if (alpha && premultiplied(choice.settings)) {
            try { choice.output.setSetting("Color", "Straight (Unmatted)"); } catch (error) {
                $.writeln("AeLocalizer: cannot set Color: " + error);
                try { outputModule(item).setSetting("颜色", "直接(无杂边)"); }
                catch (localized) { fail("alpha_straight_failed", "未能切换为直通 Alpha：" + localized); }
            }
            choice = verify();
        }
        if (alpha) confirmStraight(choice.settings);
        return choice;
    }

    function sampleOutput(item, args, still) {
        var output = outputModule(item), name = args.outputTemplate, suffix = "", sequence = "";
        if (!name) {
            var templates = output.templates || [], audio = args.kinds && args.kinds.length === 1 && args.kinds[0] === "audio";
            var preferred = audio ? /^AIFF 48\s*kHz$/i : /^lossless with alpha$|^无损.*alpha|^使用 Alpha 无损耗$/i;
            for (var i = 0; i < templates.length; i++) {
                var entry = templates[i], format = still && /\b(png|tiff?)\b/i.exec(entry);
                if (format && !/^_HIDDEN/i.test(entry) && /alpha|透明/i.test(entry)) {
                    name = entry;
                    sequence = /^png$/i.test(format[1]) ? ".png" : ".tif";
                    break;
                }
                var high = still && /^(high quality with alpha|具有 Alpha 的高品质)$/i.test(entry);
                if (!name && (preferred.test(entry) || high)) {
                    name = entry;
                    suffix = audio ? ".aif" : (high ? ".mov" : ".avi");
                    if (!still) break;
                }
            }
        }
        if (name) {
            output.applyTemplate(name);
            output = outputModule(item);
        }
        var file = output.file, ext = file && /\.(a(?:vi|if|iff)|mov|wav|mp4|mxf)$/i.exec(file.name);
        if (ext) suffix = ext[0];
        else if (!sequence && file && /\.[a-z0-9]+$/i.test(file.name))
            fail("render_template", "请选择单个视频或音频文件的 AE 输出模块模板。");
        if (args.subtitleAudio === true && !/^\.(aiff?|wav)$/i.test(suffix)) fail("render_template", "AE 缺少音频输出模板，请先恢复 AIFF 48kHz 模板。");
        if (still && (!output.getSettings || !hasRgbAlpha(output, output.getSettings(GetSettingsFormat.STRING))))
            fail("render_template", "AE 缺少带 Alpha 的静帧输出模板。");
        return {output: output, suffix: suffix, sequence: sequence};
    }

    function decodedName(file) {
        var name = String(file.name);
        try { return decodeURI(name); } catch (error) { $.writeln("AeLocalizer: cannot decode file name " + error); return name; }
    }
    function removeOutput(file, errors) {
        try { if (file.exists && !file.remove()) throw new Error("删除未生效"); } catch (error) {
            var message = "清理渲染文件失败：" + file.fsName + " " + error;
            if (errors) errors.push(message);
            else $.writeln(message);
        }
    }

    function renderSample(project, comp, start, duration, outputPath, args, still, alpha) {
        var queue = project.renderQueue, file = nativeFile(outputPath, false), folder = file.parent;
        if (queue.rendering) fail("render_busy", "AE 正在渲染，请等待当前渲染完成。");
        if (!folder || !folder.exists || file.exists) fail("invalid_render_path", "渲染目标目录无效或文件已存在。");
        var requested = alpha === undefined ? null : file, queued = [], errors = [], item, prefix, started = false, failure;
        function stillFiles() {
            return folder.getFiles(function (candidate) {
                if (!(candidate instanceof File)) return false;
                var name = decodedName(candidate);
                return name.indexOf(prefix) === 0 && /^[_-]?\d+\.(?:png|tiff?)$/i.test(name.substring(prefix.length));
            });
        }
        function chooseFrame(frames) {
            if (frames.length === 1) return frames[0];
            if (!frames.length) {
                var name = decodedName(file);
                if (file.exists && name.indexOf(prefix) === 0 && /\.(?:png|tiff?)$/i.test(name)) return file;
                fail("render_failed", "AE 未按预期前缀生成静帧文件（已保留目录现场，不删除未知图片）。");
            }
            if (frames.length > 4) fail("render_failed", "AE 未生成单张静态图片。");
            // AE 有时额外写出边界空帧。保留最大的帧，等大时按帧号和文件名取最早一张。
            var best;
            for (var i = 0; i < frames.length; i++) {
                var frame = frames[i], size = frame.length || 0, path = decodedName(frame);
                var index = Number(/(\d+)\./.exec(path.substring(prefix.length))[1]);
                if (!best || size > best.size || (size === best.size && (index < best.index || (index === best.index && path < best.path))))
                    best = {file: frame, size: size, index: index, path: path};
            }
            for (i = 0; i < frames.length; i++) if (frames[i] !== best.file) removeOutput(frames[i], errors);
            return best.file;
        }
        try {
            var count = queue.numItems;
            for (var i = 1; i <= count; i++) {
                var previous = queue.item(i);
                if (!previous) fail("render_failed", "无法核对原渲染队列第 " + i + " 项。");
                if (!previous.render) continue;
                queued.push({item: previous, index: i});
                try {
                    previous.render = false;
                    if (previous.render !== false) throw new Error("停用未生效");
                } catch (error) { fail("render_failed", "无法停用原渲染队列第 " + i + " 项：" + error); }
            }
            item = queue.items.add(comp);
            if (!item) fail("render_failed", "AE 无法创建渲染队列项。");
            if (args.renderTemplate) item.applyTemplate(args.renderTemplate);
            item.timeSpanStart = start;
            item.timeSpanDuration = duration;
            var choice = requested ? compositionOutput(item, file, alpha, args.presetPreview, queue, comp) : sampleOutput(item, args, still);
            var output = choice.output, suffix = choice.suffix, matted = false;
            if (choice.sequence) {
                prefix = decodedName(file).replace(/\.[^.]+$/, "") + "-still-";
                if (stillFiles().length) fail("invalid_render_path", "渲染文件已存在。");
                file = nativeFile(folder.fsName + "/" + prefix + "[#####]" + choice.sequence, false);
            } else if (requested && !args.presetPreview) {
                if (file.name.toLowerCase().slice(-suffix.length) !== suffix) file = nativeFile(file.fsName + suffix, false);
            } else if (suffix) file = nativeFile(file.fsName.replace(/\.[^\\\x2f.]+$/, "") + suffix, false);
            if (file.exists) fail("invalid_render_path", "渲染文件已存在。");
            output.postRenderAction = PostRenderAction.NONE;
            output.file = file;
            if (still || requested) {
                output = outputModule(item);
                try { var settings = output.getSettings(GetSettingsFormat.STRING); }
                catch (error) { fail("render_template", "无法读取 AE 视频输出设置。" + error); }
                if (requested && videoOutputSuffix(output, settings) !== suffix) fail("render_template", "AE 输出模块与目标视频格式不一致。");
                if ((still || alpha) && !hasRgbAlpha(output, settings)) {
                    if (alpha) missingAlpha();
                    fail("render_template", "静帧输出缺少 RGB 或 Alpha 通道。");
                }
                if (alpha) confirmStraight(settings);
                if (still) matted = premultiplied(settings);
            }
            var actual = output.file;
            if (requested && args.presetPreview && (!actual || actual.fsName !== file.fsName)) fail("invalid_render_path", "AE 未采用指定的预设预览输出路径。");
            if (actual) file = actual;
            if (file.exists) fail("invalid_render_path", "渲染文件已存在。");
            item.render = true;
            if (item.render !== true) fail("render_failed", "AE 无法启用临时渲染项。");
            for (var q = 1; q <= count; q++)
                if (queue.item(q).render !== false) fail("render_failed", "原渲染队列第 " + q + " 项未停用。");
            started = true;
            queue.render();
            if (prefix) file = chooseFrame(stillFiles());
            if (item.status !== RQItemStatus.DONE || !file.exists) fail("render_failed", "AE 未生成渲染文件，或本次渲染已取消。");
            if (requested && !args.presetPreview && file.fsName !== requested.fsName) {
                if (requested.exists || !file.rename(requested.name)) fail("render_failed", "无法将渲染文件移到指定路径。");
                file = requested;
            }
            return {path: file.fsName, premultiplied: matted};
        } catch (error) { failure = error; throw error; }
        finally {
            try { if (item) item.remove(); } catch (error) { errors.push("移除临时渲染项失败：" + error); }
            for (var k = 0; k < queued.length; k++) {
                var saved = queued[k];
                try {
                    if (saved.item.render !== true) saved.item.render = true;
                    if (saved.item.render !== true) throw new Error("恢复未生效");
                } catch (error) { errors.push("恢复原渲染队列第 " + saved.index + " 项失败：" + error); }
            }
            if (started && failure) {
                try {
                    var partial = prefix ? stillFiles() : [file];
                    for (var n = 0; n < partial.length; n++) removeOutput(partial[n], errors);
                } catch (error) { errors.push("清理渲染文件失败：" + error); }
            }
            if (errors.length) {
                var detail = errors.join("；");
                $.writeln(detail);
                if (failure) fail(failure.code || "host_error", errorText(failure) + "；" + detail);
                fail("render_failed", detail);
            }
        }
    }

    function renderCompositionRange(args) {
        if ((args.scope !== "workArea" && args.scope !== "layer") || typeof args.withAlpha !== "boolean")
            fail("invalid_request", "快速渲染区间或透明通道设置无效。");
        var project = app.project, frozen = args.selection, sources = capturedSources(project, frozen, "range"), comp = sources.comp;
        var active = project.activeItem, start, duration;
        if (args.scope === "layer") {
            if (frozen.layers.length !== 1) fail("missing_selection", "请选择一个图层来确定渲染区间。");
            var span = layerSpan([sources.get(frozen.layers[0].id).row], comp);
            start = span.start;
            duration = span.end - start;
        } else {
            start = comp.workAreaStart;
            duration = comp.workAreaDuration;
        }
        if (duration < comp.frameDuration - epsilon) fail("invalid_range", "所选渲染区间不足一帧。");
        try {
            renderSample(project, comp, start, duration, args.outputPath, {}, false, args.withAlpha);
            return {path: args.outputPath, duration: duration, frameRate: comp.frameRate};
        } finally { if (active instanceof CompItem && project.activeItem !== active) active.openInViewer(); }
    }

    function renderLayer(project, comp, job, args) {
        var sample = comp.duplicate(), row = job.row;
        try {
            sample.name = "AeLocalizer 媒体取样";
            var index = row.index, target = sample.layer(index), matte = target.trackMatteLayer;
            var matteIndex = matte && matte.index, is3D = target.threeDLayer;
            for (var i = 1, count = sample.numLayers; i <= count; i++) {
                var current = sample.layer(i);
                if (current.solo) current.solo = false;
                if (i === index) continue;
                if (current.locked) current.locked = false;
                // Retain the layer indices, parent transforms, matte, cameras and lights.
                if (i !== matteIndex && (current instanceof AVLayer || !is3D)) current.enabled = false;
                if (current.hasAudio) current.audioEnabled = false;
            }
            var start = row.rangeStart, duration = row.rangeEnd - start;
            if (job.stillFrame) {
                duration = sample.frameDuration;
                var maxStart = Math.max(0, Math.min(sample.duration, row.rangeEnd) - duration);
                start = Math.min(maxStart, Math.max(0, Math.ceil((start - epsilon) / duration) * duration));
                sample.bgColor = [0, 0, 0];
            }
            return renderSample(project, sample, start, duration, job.path, args, job.stillFrame);
        } finally { sample.remove(); }
    }

    function animatedProperty(property) {
        if (!property) return false;
        if (property.propertyType === PropertyType.PROPERTY) return isAnimated(property);
        for (var i = 1, count = property.numProperties; i <= count; i++) if (animatedProperty(property.property(i))) return true;
        return false;
    }
    function supportsStillSample(layer) {
        // Some still footage is animated by effects, a track matte, a camera, or its parent.
        if (layer.hasTrackMatte || layer.timeRemapEnabled || hasProperties(layer, "ADBE Effect Parade") ||
            hasEnabledLayerStyle(layer) || animatedProperty(layer.property("ADBE Mask Parade"))) return false;
        for (var current = layer; current; current = current.parent)
            if (current.threeDLayer || animatedProperty(current.property("ADBE Transform Group"))) return false;
        return true;
    }

    function prepareMedia(args) {
        var frozen = args.selection, project = app.project, sources = capturedSources(project, frozen, "prepare");
        if (!frozen.layers.length) fail("missing_selection", "请选择要处理的图层。");
        var renderPaths = {}, work = [], inputs = [], needs = lookupSet(args.kinds), outputs = args.outputs || [];
        for (var i = 0; i < outputs.length; i++) renderPaths["_" + outputs[i].layerId] = outputs[i].path;
        for (var j = 0; j < frozen.layers.length; j++) {
            var before = frozen.layers[j];
            if (!before.mediaMode) fail("unsupported_layer", before.reason || "请选择可处理的媒体图层。");
            var hit = sources.get(before.id), row = hit.row;
            if ((needs._video && (!row.hasVideo || row.isStill)) || (needs._image && !row.hasVideo) || (needs._audio && !row.hasAudio))
                fail("unsupported_layer", "「" + before.name + "」没有所需的画面或音频。");
            before.mediaFingerprint = hit.fingerprint.value;
            before.mediaFingerprintComplete = hit.fingerprint.complete;
            if (row.mediaMode !== "render" || (args.subtitleAudio === true && needs._audio && row.subtitleSource)) continue;
            hit.path = renderPaths["_" + before.id];
            if (!hit.path) fail("missing_render_path", "「" + before.name + "」需要在 AE 中渲染后处理。");
            hit.stillFrame = needs._image && row.isStill && (args.matteStill === "subject" || args.matteStill === "person") &&
                supportsStillSample(hit.layer);
            if (hit.stillFrame) before.matteStillFrame = true;
            work.push(hit);
        }
        // AE can reset its undo stack during queue.render(). Each temporary render cleans up its own project items.
        try {
            for (var k = 0; k < work.length; k++) {
                var job = work[k], rendered = renderLayer(project, sources.comp, job, args);
                if (rendered.premultiplied) job.before.mattePremultiplied = true;
                inputs.push({layerId: job.row.id, path: rendered.path, sourceIn: 0, sourceOut: job.row.rangeEnd - job.row.rangeStart});
            }
        } catch (error) {
            for (var m = 0; m < inputs.length; m++) removeOutput(new File(inputs[m].path));
            throw error;
        }
        return {selection: frozen, inputs: inputs};
    }
    function verifyMediaSelection(args) {
        var frozen = args.selection, sources = capturedSources(app.project, frozen);
        for (var i = 0; i < frozen.layers.length; i++) sources.get(frozen.layers[i].id);
        return {verified: true};
    }

    function splitTimes(cuts, range, frame) {
        if (!isArray(cuts)) fail("invalid_request", "切点必须是时间数组。");
        var times = [], start = range.rangeStart, end = range.rangeEnd;
        for (var i = 0; i < cuts.length; i++) {
            var cut = cuts[i];
            if (!isFiniteNumber(cut) || cut <= start || cut >= end) fail("invalid_cut", "切点必须位于处理区间内。");
            // 图层时间以合成秒数计，displayStartTime 只改变显示的时间码。
            var time = Math.round(cut / frame) * frame;
            if (time <= start + epsilon || time >= end - epsilon) fail("invalid_cut", "切点对齐帧后落在区间边界，请调整切点。");
            times.push(time);
        }
        times.sort(function (a, b) { return a - b; });
        for (var j = 1; j < times.length; j++)
            if (near(times[j], times[j - 1])) fail("invalid_cut", "有多个切点落在同一帧，请合并切点。");
        return times;
    }

    function applySceneCuts(args) {
        var results = args.results, plan = [], seen = {}, segments = 0;
        if (!isArray(results)) fail("invalid_request", "缺少分段结果。");
        var sources = capturedSources(app.project, args.selection), frame = sources.comp.frameDuration;
        for (var i = 0; i < results.length; i++) {
            var result = results[i], id = result && result.layerId;
            if (!isFiniteNumber(id)) fail("invalid_request", "分段结果的图层身份无效。");
            var hit = sources.get(id), before = hit.before;
            if (seen[id] || !(before.eligible === true || before.hasVideo && before.mediaFingerprint && !before.isStill))
                fail("invalid_request", "分段结果未对应到可处理的来源图层。");
            seen[id] = true;
            var times = splitTimes(result.cuts, hit.row, frame);
            if (times.length) plan.push({layer: hit.layer, end: hit.row.outPoint, times: times});
        }
        if (!plan.length) return {applied: 0, segments: 0};
        return editBatch("分段", "分段", function (track, restore) {
            for (var i = 0; i < plan.length; i++) {
                var row = plan[i], times = row.times;
                for (var j = 0; j < times.length; j++) {
                    var segment = track(row.layer.duplicate());
                    segment.inPoint = times[j];
                    segment.outPoint = j + 1 < times.length ? times[j + 1] : row.end;
                }
                changeField(restore, row.layer, "outPoint", row.end, times[0]);
                segments += times.length + 1;
            }
            return {applied: plan.length, segments: segments};
        });
    }

    function keyAt(property, time) {
        var index = property.nearestKeyIndex(time);
        return near(property.keyTime(index), time) ? index : 0;
    }
    function inRange(time, range) { return time >= range.rangeStart - epsilon && time < range.rangeEnd - epsilon; }
    function markerEdit(edits, property, time, value, clearIndex) {
        function write() { property.setValueAtTime(time, clearIndex ? value : new MarkerValue(value)); }
        function remove() {
            var index = clearIndex || (property.numKeys && keyAt(property, time));
            if (index) property.removeKey(index);
        }
        edits.push({apply: clearIndex ? remove : write, restore: clearIndex ? write : remove});
    }

    function applyMarkers(args) {
        var target = args.target, prefix = args.labelPrefix, clear = args.clearExisting, results = args.results;
        if ((target !== "layer" && target !== "comp") || !isArray(results) ||
            (prefix !== undefined && typeof prefix !== "string") || (clear !== undefined && typeof clear !== "boolean"))
            fail("invalid_request", "节拍标记设置无效。");
        var sources = capturedSources(app.project, args.selection), edits = [], plans = [], seen = {}, applied = 0;
        for (var i = 0; i < results.length; i++) {
            var result = results[i], id = result && result.layerId;
            if (!isFiniteNumber(id) || !isArray(result.markers) || seen[id]) fail("invalid_request", "节拍结果未对应到唯一的来源图层。");
            seen[id] = true;
            var hit = sources.get(id), plan = target === "comp" && plans[0];
            if (!plan) {
                plan = {property: target === "comp" ? sources.comp.markerProperty : hit.layer.marker, ranges: [], markers: []};
                if (!plan.property) fail("unsupported_markers", "目标不支持标记。");
                plans.push(plan);
            }
            plan.ranges.push(hit.row);
            for (var j = 0; j < result.markers.length; j++) {
                var marker = result.markers[j];
                if (!marker || !isFiniteNumber(marker.time) || !inRange(marker.time, hit.row) ||
                    (marker.comment !== undefined && typeof marker.comment !== "string"))
                    fail("invalid_request", "节拍标记超出原处理区间或格式无效。");
                plan.markers.push(marker);
            }
        }
        for (var p = 0; p < plans.length; p++) {
            var current = plans[p], property = current.property, markers = current.markers, keys = property.numKeys;
            // 按结束时间从后往前匹配。当前标记早于某区间时，后续低索引标记也不会落入该区间。
            var ranges = current.ranges, r = ranges.length - 1;
            if (clear && r > 0) ranges.sort(function (a, b) { return a.rangeEnd - b.rangeEnd; });
            for (var k = clear ? keys : 0; k >= 1 && r >= 0; k--) {
                var time = property.keyTime(k);
                while (r >= 0 && time < ranges[r].rangeStart - epsilon) r--;
                if (r >= 0 && time < ranges[r].rangeEnd - epsilon) markerEdit(edits, property, time, property.keyValue(k), k);
            }
            markers.sort(function (a, b) { return a.time - b.time; });
            var lastTime = -Infinity, count = 0;
            for (var m = 0; m < markers.length; m++) {
                var next = markers[m];
                if (near(lastTime, next.time) || (!clear && keys && keyAt(property, next.time))) continue;
                lastTime = next.time;
                count++;
                var comment = prefix === "" ? "" : (prefix === undefined ? next.comment || "" : prefix + " " + (next.comment || count));
                markerEdit(edits, property, next.time, comment);
            }
            applied += count;
        }
        performEdits("AeLocalizer 写入节拍标记", edits);
        return {applied: applied};
    }

    function pickFiles(args) {
        var images = "*.png;*.jpg;*.jpeg;*.bmp;*.tif;*.tiff;*.webp";
        var videos = "*.mp4;*.mov;*.m4v;*.mxf;*.avi;*.mkv;*.webm;*.mpg;*.mpeg;*.mts;*.m2ts;*.wmv";
        var dialogs = {
            image: ["选择图片", "图片:" + images],
            sample: ["选择预览图片或视频", "图片和视频:" + images + ";*.gif;" + videos],
            aep: ["选择 AE 工程或模板", "After Effects:*.aep;*.aet"],
            ffx: ["选择 AE 动画预设", "After Effects:*.ffx"],
            preset: ["选择 AE 动画预设", "After Effects:*.ffx", true],
            video: ["选择预览视频", "视频:" + videos, true],
            backdrop: ["选择背景图片或视频", "图片和视频:*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp;*.mp4;*.webm;*.mov;*.m4v", true],
            media: ["选择本地媒体", undefined, true]
        };
        var paths = [], kind = args.kind, dialog = typeof kind === "string" && owns(dialogs, kind) && dialogs[kind];
        if (!dialog && kind !== "folder") fail("invalid_request", "未知的文件选择类型。");
        var files = dialog ? File.openDialog(dialog[0], dialog[1], !!dialog[2] && args.multiple === true) : Folder.selectDialog("选择目录");
        if (files && !isArray(files)) files = [files];
        for (var i = 0; files && i < files.length; i++) paths.push(files[i].fsName);
        return {paths: paths};
    }

    function textDocument(layer) { return propertyAt(layer, ["ADBE Text Properties", "ADBE Text Document"]); }
    function collectProjectPackageData() {
        var project = app.project;
        if (!project) fail("no_project", "请先在 AE 中打开工程。");
        var file = project.file, path = file ? file.fsName : "";
        var result = {projectPath: path, saved: !!path, dirty: null, fonts: [], footage: [], compSummary: [], warnings: []};
        if (!path) {
            result.message = "请先在 AE 中保存当前工程文件（Ctrl+S）后再打包";
            return result;
        }
        var byFace = {}, fontMatches = {};
        function warn(code, title, detail) { result.warnings.push({code: code, level: "warning", title: title, detail: detail}); }
        try {
            var dirty = project.dirty;
            if (typeof dirty === "boolean") result.dirty = dirty;
        } catch (err) { warn("SAVE_STATE", "无法确认保存状态", String(err)); }
        if (result.dirty) warn("UNSAVED", "工程有未保存的修改", "请按 Ctrl+S 保存后重新扫描。");

        function fontDetails(doc, name) {
            var row = {postScriptName: name, family: "", style: "", location: "", isSubstitute: false, layers: []};
            var face, key = "$" + name, label = name + " · ";
            try {
                row.family = String(doc.fontFamily || "");
                row.style = String(doc.fontStyle || "");
                face = doc.fontObject;
            } catch (err) { warn("FONT_DOCUMENT", "无法读取文字字体属性", label + err); }
            try {
                if (!owns(fontMatches, key)) {
                    var fonts = app.fonts;
                    fontMatches[key] = fonts && typeof fonts.getFontsByPostScriptName === "function" && fonts.getFontsByPostScriptName(name);
                }
                var matches = fontMatches[key];
                if (matches && matches.length === 1 && (!face || (!face.isSubstitute && !face.location))) face = matches[0];
                if (matches && matches.length > 1 && !face) warn("FONT_DUPLICATE", "存在同名字体", label + "请核对打包清单。");
            } catch (err) { warn("FONT_LOOKUP", "AE 字体查询失败", label + err); }
            if (!face) return row;
            try {
                row.isSubstitute = !!face.isSubstitute;
                if (row.isSubstitute) {
                    warn("FONT_SUBSTITUTE", "AE 正在替代字体", label + "请核对原字体是否已收集。");
                    return row;
                }
                row.family = String(face.familyName || row.family);
                row.style = String(face.styleName || row.style);
                var location = face.location;
                if (location) {
                    location = String(location.fsName || location);
                    if (/^[a-z]:[\\\x2f]/i.test(location)) row.location = location;
                    else warn("FONT_LOCATION", "字体未提供本地路径", label + "将按名称查找本机字体。");
                }
            } catch (err) { warn("FONT_METADATA", "无法读取字体文件信息", label + err); }
            return row;
        }

        function scanText(compName, layer) {
            var source = textDocument(layer);
            if (!source) return;
            var seen = {}, layerName = String(layer.name), keys = source.numKeys || 0;
            for (var k = 0; k <= keys; k++) {
                try {
                    var doc = k ? source.keyValue(k) : source.value, name = String(doc.font || "");
                    if (!name) throw new Error("缺少字体名称");
                    var face = fontDetails(doc, name), key = encode([name, face.location, face.family, face.style, face.isSubstitute]);
                    if (seen[key]) continue;
                    seen[key] = true;
                    if (!byFace[key]) result.fonts.push(byFace[key] = face);
                    byFace[key].layers.push({compName: compName, layerName: layerName});
                } catch (err) {
                    warn("TEXT_FONT", "读取文字字体失败", compName + " / " + layerName + " · " + (k ? "关键帧 " + k : "当前帧") + " · " + err);
                }
            }
        }

        function scanFootage(item, source, isProxy) {
            if (!source || (typeof SolidSource !== "undefined" && source instanceof SolidSource) ||
                (typeof PlaceholderSource !== "undefined" && source instanceof PlaceholderSource)) return;
            var file = source.file || (!isProxy && item.file), path = file ? file.fsName : source.missingFootagePath;
            if (!path) return;
            var image = /\.(png|jpe?g|tiff?|tga|exr|dpx|psd|cin|bmp|hdr|iff|sgi|webp|dng|rla|rpf|jp2)$/i.test(path);
            result.footage.push({name: String(item.name || path), path: String(path), isSequence: image && source.isStill === false,
                itemId: item.id, isProxy: isProxy, useProxy: !!item.useProxy,
                missing: (!isProxy && !!item.footageMissing) || !file || file.exists === false});
        }

        // Project.item 已包含子目录中的项目，被多次引用的预合成只需扫描一次。
        for (var i = 1, count = project.numItems; i <= count; i++) {
            var item = project.item(i);
            if (item instanceof CompItem) {
                var name = String(item.name), layers = item.numLayers;
                result.compSummary.push({name: name, width: item.width, height: item.height, duration: item.duration, layerCount: layers});
                for (var j = 1; j <= layers; j++) scanText(name, item.layer(j));
            } else if (item instanceof FootageItem) scanFootage(item, item.mainSource, false);
            else continue;
            try { scanFootage(item, item.proxySource, true); }
            catch (proxyError) { warn("PROXY_SOURCE", "读取代理素材失败", item.name + " · " + proxyError); }
        }
        return result;
    }

    function importOptions(file, mode, sequence) {
        var options = new ImportOptions(file);
        if (!options.canImportAs(mode)) fail("cannot_import", mode === ImportAsType.FOOTAGE ?
            "AE 无法作为素材导入「" + file.displayName + "」。" : "AE 无法把这个 PSD 作为分层合成导入。");
        options.importAs = mode;
        if (sequence) options.sequence = true;
        return options;
    }

    function importLayeredPsd(args) {
        var project = app.project, source = nativeFile(args.path, true);
        if (!project) fail("missing_project", "请先打开 AE 工程。");
        if (args.projectSessionId && projectInfo(project).sessionId !== args.projectSessionId) stale();
        if (!/\.psd$/i.test(source.name)) fail("invalid_path", "请选择 PSD 文件。");
        var options = importOptions(source, args.cropped ? ImportAsType.COMP_CROPPED_LAYERS : ImportAsType.COMP);
        return undoGroup("映 · 导入分层合成", function () {
            var item = project.importFile(options);
            if (!(item instanceof CompItem)) fail("cannot_import", "AE 没有返回分层合成。");
            item.openInViewer();
            return {id: item.id, name: String(item.name)};
        });
    }

    function mapEnhancedLayer(layer, start, span, restore) {
        if (layer.timeRemapEnabled || layer.canSetTimeRemapEnabled === false)
            fail("cannot_remap", "该图层无法开启新的时间重映射。");
        if (restore) changeField(restore, layer, "timeRemapEnabled", false, true);
        else layer.timeRemapEnabled = true;
        var remap = layer.property("ADBE Time Remapping");
        if (!remap || !layer.timeRemapEnabled) fail("cannot_remap", "AE 未开启时间重映射。");
        // 出点是区间右边界。首尾等速映射，最后一个可见帧仍采样出点之前的画面。
        remap.setValueAtTime(start, 0);
        remap.setValueAtTime(start + span, span);
        // 删掉最后一个键会使 AE 关闭时间重映射。先写两端，再移除区间外的默认键。
        for (var k = remap.numKeys; k > 0; k--) {
            var time = remap.keyTime(k);
            if (!near(time, start) && !near(time, start + span)) remap.removeKey(k);
        }
        for (k = 1; k <= 2; k++)
            remap.setInterpolationTypeAtKey(k, KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);
        setTrimBounds(layer, start, start + span);
        if (remap.numKeys !== 2 || !near(remap.keyTime(1), start) || !near(remap.keyTime(2), start + span) ||
            !near(remap.keyValue(1), 0) || !near(remap.keyValue(2), span))
            fail("cannot_remap", "AE 返回的时间重映射与成片区间不一致。");
    }

    function enhancedComp(project, track, item, span, name, fallbackRate, detached) {
        if (!item.hasVideo || !(span > 0)) fail("invalid_range", "未读取到增强结果的画面或时长。");
        // 预合成采用输出像素尺寸。超出合成帧率范围时保留素材的原解释帧率。
        var rate = item.frameRate >= 1 && item.frameRate <= 99 ? item.frameRate : fallbackRate;
        var nested = track(project.items.addComp(name + " · 增强", item.width, item.height, item.pixelAspect, span, rate));
        nested.preserveNestedFrameRate = false;
        var inner = nested.layers.add(item, span);
        inner.startTime = 0;
        setTrimBounds(inner, 0, span);
        if (detached) {
            if (item.mainSource.isStill) {
                var parent = track(project.items.addComp(name + " · 时间重映射", item.width, item.height, item.pixelAspect, span, rate));
                inner = parent.layers.add(nested);
                inner.startTime = 0;
                nested = parent;
            }
            mapEnhancedLayer(inner, 0, span);
        }
        return nested;
    }

    function importFiles(args) {
        if (!isArray(args.paths) || !args.paths.length) fail("missing_files", "请选择要导入工程的文件。");
        var project = app.project, comp = args.addToComp === true && project.activeItem;
        if (args.projectSessionId !== undefined && projectInfo(project).sessionId !== args.projectSessionId) stale();
        var options = [], sequences = lookupSet(args.sequences), rates = args.sequenceFrameRates || {};
        for (var i = 0; i < args.paths.length; i++) {
            var path = args.paths[i], sequence = sequences["_" + path];
            options.push({file: importOptions(nativeFile(path, true), ImportAsType.FOOTAGE, sequence), rate: sequence && rates[path]});
        }
        var add = comp instanceof CompItem, time = add && comp.time, place = add && time >= 0 && time < comp.duration;
        return editBatch("导入素材", "导入", function (track) {
            var ids = [];
            for (var j = 0; j < options.length; j++) {
                var item = track(project.importFile(options[j].file)), rate = options[j].rate;
                if (isFiniteNumber(rate) && rate > 0 && item.mainSource) item.mainSource.conformFrameRate = rate;
                if (args.enhanced === true)
                    item = enhancedComp(project, track, item, item.mainSource.isStill ? 5 : item.duration, item.name, 30, true);
                if (add) {
                    var layer = track(comp.layers.add(item));
                    if (place) layer.startTime = time;
                }
                ids.push(item.id);
            }
            var receipt = {imported: ids.length, itemIds: ids, addedToComp: add ? ids.length : 0};
            if (args.enhanced === true) receipt.timeMapped = ids.length;
            return receipt;
        });
    }

    function scaleXY(property, x, y) {
        var value = property.value;
        value[0] = x;
        value[1] = y;
        property.setValue(value);
    }
    function swapSource(restore, layer, item, source, timing) {
        restore.push(function () {
            if (layer.source !== source) layer.replaceSource(source, false);
            if (layer.stretch !== timing.stretch) layer.stretch = timing.stretch;
            layer.startTime = timing.startTime;
            setTrimBounds(layer, timing.inPoint, timing.outPoint);
        });
        layer.replaceSource(item, false);
    }

    function replaceMatteLayer(args) {
        var original = args.original, corrected = args.corrected;
        if (!original || !corrected || original.mediaType !== "sequence" || corrected.mediaType !== "sequence" ||
            !(original.frames > 0) || !(original.frameRate > 0) || corrected.frames !== original.frames ||
            corrected.frameRate !== original.frameRate || corrected.width !== original.width || corrected.height !== original.height)
            fail("invalid_request", "原序列和修正版的帧数、帧率或尺寸不一致。");
        var project = app.project, comp = project && project.activeItem, selected = comp instanceof CompItem ? comp.selectedLayers : [];
        var target = selected.length === 1 && selected[0], before = target && target.source, expected = args.target;
        var originalFile = nativeFile(original.path, false), file = nativeFile(corrected.path, true);
        function matches(item, expected) {
            var actual = item instanceof FootageItem && item.file;
            return actual && actual.fsName.toLowerCase() === expected.fsName.toLowerCase() &&
                !item.mainSource.isStill && !item.useProxy && item.width === original.width && item.height === original.height &&
                Math.round(item.duration * item.frameRate) === original.frames;
        }
        if (!matches(before, originalFile) || target.locked) fail("wrong_matte_layer", "请在 AE 中只选中原抠图序列的一个未锁定图层，或将修正版导入项目。");
        if (expected && (projectInfo(project).sessionId !== expected.projectSessionId || comp.id !== expected.compId ||
            layerKey(target) !== expected.layerId || (expected.sourceId !== undefined && before.id !== expected.sourceId)))
            fail("stale_selection", "任务期间工程或选层已变化。请重新选中要更新的原抠图层，再点「替换所选抠图层」。");
        var item = typeof args.itemId === "number" && project.itemByID(args.itemId);
        if (item && !matches(item, file)) fail("stale_selection", "项目中的修正版已更改，请重新导入。");
        var timing = {startTime: target.startTime, inPoint: target.inPoint, outPoint: target.outPoint, stretch: target.stretch};
        return editBatch("替换所选抠图层", "替换", function (track, restore) {
            var compatible = true;
            if (!item) {
                item = track(project.importFile(importOptions(file, ImportAsType.FOOTAGE, true)));
                item.mainSource.conformFrameRate = corrected.frameRate;
                compatible = matches(item, file);
            }
            if (!compatible || !near(before.frameRate, item.frameRate) || !near(before.pixelAspect, item.pixelAspect))
                fail("cannot_replace", "修正版与当前图层的素材解释不一致，请单独导入修正版。");
            swapSource(restore, target, item, before, timing);
            var actual = target.source;
            if (!actual || actual.id !== item.id || !matches(actual, file)) fail("cannot_replace", "AE 未将所选图层切换到修正版，已取消替换。");
            if (!sameTimes(timing, target, ["startTime", "inPoint", "outPoint", "stretch"])) fail("cannot_replace", "替换会改变图层时间，已取消替换。");
            return {applied: 1, matteReplaced: true, matteItemId: item.id};
        });
    }

    function muteRange(restore, row, end, frame) {
        var levels = propertyAt(row.target, ["ADBE Audio Group", "ADBE Audio Levels"]);
        if (!levels || levels.expressionEnabled || levels.numKeys > 0 ||
            typeof levels.setValueAtTime !== "function" || typeof levels.removeKey !== "function") return false;
        var value = levels.value, muted = isArray(value) ? [-192, -192] : -192, step = Math.min(frame * 0.25, 0.005), start = row.start;
        var pre = Math.max(row.range.inPoint, start - step), post = Math.min(row.range.outPoint, end + step);
        // 首次写入前登记恢复，后续任何一帧失败时都能撤掉已写入的静音区间。
        restore.push(function () {
            for (var k = levels.numKeys; k > 0; k--) levels.removeKey(k);
            levels.setValue(value);
        });
        if (pre < start - epsilon) levels.setValueAtTime(pre, value);
        levels.setValueAtTime(start, muted);
        levels.setValueAtTime(end, muted);
        if (post > end + epsilon) levels.setValueAtTime(post, value);
        return true;
    }

    function applyMediaOutputs(args) {
        var project = app.project, sources = capturedSources(project, args.selection), comp = sources.comp;
        var replace = args.mode === "replace", results = args.results, plan = [], seen = {}, applied = 0;
        var missing = "没有可回填的媒体结果。";
        if (!isArray(results) || (args.mode && !replace && args.mode !== "overlay")) fail("invalid_request", missing);
        var audio = lookupSet(args.trimmedAudioLayerIds), video = lookupSet(args.trimmedVideoLayerIds);
        var muteAll = !isArray(args.trimmedAudioLayerIds) && !!args.muteSourceAudio;
        for (var i = 0; i < results.length; i++) {
            var result = results[i], key = "_" + result.layerId, artifacts = result.artifacts;
            if (seen[key] || !isArray(artifacts)) fail("invalid_request", "媒体结果的来源无效。");
            seen[key] = true;
            var hit = sources.get(result.layerId), range = hit.row, prior = plan.length;
            if (replace && (!range.canReplace || artifacts.length !== 1)) fail("cannot_replace", "替换需要整层时间范围和一份兼容素材。");
            for (var j = 0; j < artifacts.length; j++) {
                var artifact = artifacts[j], kind = artifact.mediaType || artifact.kind;
                if (kind === "srt") continue;
                if (kind !== "video" && kind !== "audio" && kind !== "image" && kind !== "sequence") fail("invalid_request", "该文件类型无法回填到时间线。");
                var start = artifact.start === undefined ? range.rangeStart + (artifact.offset || 0) : artifact.start;
                if (!isFiniteNumber(start) || !inRange(start, range) ||
                    (artifact.duration !== undefined && (!isFiniteNumber(artifact.duration) || artifact.duration <= 0)))
                    fail("invalid_range", "输出的起点或时长超出处理区间。");
                if (replace && !near(start, range.rangeStart)) fail("cannot_replace", "替换素材必须从原层的入点开始。");
                plan.push({target: hit.layer, range: range, artifact: artifact, start: start, kind: kind,
                    trimAudio: muteAll || audio[key], trimVideo: muteAll || audio[key] || video[key],
                    options: importOptions(nativeFile(artifact.path, true), ImportAsType.FOOTAGE, kind === "sequence")});
            }
            if (plan.length > prior) applied++;
        }
        if (!applied) fail("invalid_request", missing);
        var warnings = [], frame = comp.frameDuration, half = frame / 2, sourceAudio = {};
        function overlayResult(track, restore, row, item, span) {
            var target = row.target, range = row.range, end = row.start + span, overlay = track(comp.layers.add(item, span));
            overlay.moveBefore(target);
            if (target.solo === true) overlay.solo = true;
            overlay.startTime = row.start;
            setTrimBounds(overlay, row.start, end);
            if (row.enhanced) mapEnhancedLayer(overlay, row.start, span);
            if (row.artifact.name) overlay.name = row.artifact.name;
            var full = Math.abs(range.rangeStart - range.inPoint) <= half && Math.abs(range.rangeEnd - range.outPoint) <= half;
            function warn(message) { warnings.push("图层「" + (range.name || row.artifact.name || ("#" + target.index)) + "」" + message); }
            if (row.trimVideo && row.kind !== "audio" && end < (full ? range.outPoint : range.rangeEnd) - half) {
                if (!full) warn("仅对局部工作区去重且时长已缩短，原层保持可见以保护工作区外画面，工作区后半段仍将显示原片画面，请按需裁切衔接。");
                else if (target.enabled !== false) {
                    changeField(restore, target, "enabled", true, false);
                    warn("整层去重后时长缩短，已隐藏原层视频以防结尾露出原片尾部。");
                }
            }
            if (target.hasAudio && overlay.hasAudio) {
                var audioKey = "_" + range.id;
                var state = sourceAudio[audioKey];
                if (!state) state = sourceAudio[audioKey] = { initialEnabled: !!target.audioEnabled, handled: false, mutedSource: false };
                // 视频首帧可能晚于片头音频，此时静音到原层末尾才能同时保留片头并避免片尾串音。
                if (!state.initialEnabled || (!row.trimAudio && args.preserveSourceAudio)) overlay.audioEnabled = false;
                else if (row.trimAudio) {
                    if (!state.handled) {
                        state.handled = true;
                        if (full && Math.abs(row.start - range.inPoint) <= half) {
                            changeField(restore, target, "audioEnabled", true, false);
                            state.mutedSource = true;
                        } else if (muteRange(restore, row, full ? range.outPoint : end, frame)) {
                            state.mutedSource = true;
                        } else {
                            warn("原音频含关键帧或表达式，已保留原层音频并静音叠加层以避免双轨叠音（局部去重或含片头前导音频时请核对音画同步）。");
                        }
                    }
                    if (!state.mutedSource) overlay.audioEnabled = false;
                }
            }
            if (item.hasVideo && row.kind !== "audio") {
                var logical = (range.mediaMode === "direct" && target.source) || comp, w = item.width, h = item.height;
                var scale = propertyAt(overlay, ["ADBE Transform Group", "ADBE Scale"]);
                if (scale && w > 0 && h > 0) scaleXY(scale, logical.width / w * 100, logical.height / h * 100);
            }
        }
        return editBatch(replace ? "替换图层素材" : "导入处理结果", "结果", function (track, restore) {
            var mapped = 0;
            for (var k = 0; k < plan.length; k++) {
                var row = plan[k], range = row.range, item = track(project.importFile(row.options)), media = item.mainSource;
                if (row.kind === "sequence") media.conformFrameRate = row.artifact.frameRate || 1 / frame;
                var span = Math.min(row.artifact.duration || Infinity, range.rangeEnd - row.start, media.isStill ? Infinity : item.duration);
                if (!(span > 0)) fail("invalid_range", "AE 无法读取输出文件的时长。");
                if (args.enhanced === true && row.kind !== "audio") {
                    item = enhancedComp(project, track, item, span, range.name || item.name, comp.frameRate, false);
                    row.enhanced = true;
                    mapped++;
                }
                if (!replace) { overlayResult(track, restore, row, item, span); continue; }
                var target = row.target, source = target.source;
                if (item.hasVideo !== source.hasVideo || !!item.hasAudio !== !!source.hasAudio ||
                    item.width !== source.width || item.height !== source.height || !near(item.pixelAspect, source.pixelAspect) ||
                    Math.abs(span - (range.rangeEnd - range.rangeStart)) > half)
                    fail("cannot_replace", "输出的画面尺寸、音轨或时长与原层不兼容，请改用叠加结果。");
                swapSource(restore, target, item, source, range);
                target.startTime = row.start;
                setTrimBounds(target, range.inPoint, range.outPoint);
                if (row.enhanced) mapEnhancedLayer(target, range.inPoint, range.outPoint - range.inPoint, restore);
            }
            var data = {applied: applied, layers: plan.length};
            if (mapped) data.timeMapped = mapped;
            if (warnings.length) data.warnings = warnings;
            return data;
        });
    }

    var captionFonts = {
        zh: ["MicrosoftYaHeiUI-Bold", "MicrosoftYaHei-Bold", "MicrosoftYaHei", "SimSun"],
        ja: ["YuGothic-Bold", "Meiryo-Bold", "MS-Gothic"],
        ko: ["MalgunGothicBold", "MalgunGothic"],
        en: ["Arial-BoldMT", "ArialMT"]
    };
    function captionFont(cache, locale, text) {
        if (!locale || locale === "original") {
            if (/[\u3040-\u30ff]/.test(text)) locale = "ja";
            else if (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(text)) locale = "ko";
            else if (/[\u3400-\u9fff]/.test(text)) locale = "zh";
        }
        if (!owns(captionFonts, locale)) locale = "en";
        if (owns(cache, locale)) return cache[locale];
        var names = captionFonts[locale], fonts = app.fonts;
        for (var i = 0; fonts && i < names.length; i++)
            if (fonts.getFontsByPostScriptName(names[i]).length) return cache[locale] = names[i];
        return cache[locale] = null;
    }

    function formatCaption(layer, cue, width, height, fonts) {
        var source = textDocument(layer), style = source.value, font = captionFont(fonts, cue.locale, cue.text);
        style.resetCharStyle();
        style.resetParagraphStyle();
        style.text = cue.text;
        style.justification = ParagraphJustification.CENTER_JUSTIFY;
        style.fontSize = Math.max(14, Math.round(height * 0.05));
        if (font) style.font = font;
        style.applyFill = style.applyStroke = true;
        style.fillColor = [1, 1, 1];
        style.strokeColor = [0, 0, 0];
        style.strokeWidth = Math.max(1, height * 0.002);
        source.setValue(style);
        // 将锚点放在实际字形底边，换行时文字向上生长。
        var rect = layer.sourceRectAtTime(cue.start, false), transform = layer.property("ADBE Transform Group");
        transform.property("ADBE Anchor Point").setValue([rect.left + rect.width / 2, rect.top + rect.height]);
        transform.property("ADBE Position").setValue([width / 2, height * 0.90]);
        var scale = 100 * Math.min(1, width * 0.88 / Math.max(1, rect.width), height * 0.42 / Math.max(1, rect.height));
        if (scale < 100) transform.property("ADBE Scale").setValue([scale, scale]);
    }

    function setCaptionBounds(layer, cue) {
        // 语音时间按采样点给出。AE 无法精确保存某些小数秒时，改用首个可见帧和首个不可见帧。
        writeTrimBounds(layer, cue.start, cue.end);
        if (near(cue.start, layer.inPoint) && near(cue.end, layer.outPoint)) return;
        var frame = layer.containingComp.frameDuration;
        var first = Math.ceil(cue.start / frame - epsilon), after = Math.ceil(cue.end / frame - epsilon);
        if (after <= first) fail("invalid_range", "这条字幕没有覆盖任何视频帧，请调整字幕起止时间。");
        $.writeln("AeLocalizer: aligning caption to composition frames " + first + "–" + after);
        setTrimBounds(layer, first * frame, after * frame);
    }

    function correctCaption(restore, cue) {
        var layer = cue.existing, source = textDocument(layer), style = source.value, start = layer.inPoint, end = layer.outPoint, text = style.text;
        function write(document, value) { document.text = value; source.setValue(document); }
        if (text !== cue.text) {
            restore.push(function () { write(source.value, text); });
            write(style, cue.text);
        }
        restore.push(function () { setTrimBounds(layer, start, end); });
        setCaptionBounds(layer, cue);
    }

    function captionPreview(data, comp, layers) {
        if (app.project.activeItem !== comp) return "other_comp";
        // AE 的图层查看器有时会报告为素材查看器。
        var viewer = app.activeViewer;
        if (viewer && (viewer.type === ViewerType.VIEWER_LAYER || viewer.type === ViewerType.VIEWER_FOOTAGE)) {
            try { viewer = comp.openInViewer() || viewer; }
            catch (error) { $.writeln("AeLocalizer: cannot open composition viewer " + error); }
        }
        if (!viewer || viewer.type !== ViewerType.VIEWER_COMPOSITION) return "other_viewer";
        var time = comp.time, min = Infinity, nearest, blocked = false;
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];
            if (!layer.enabled) continue;
            var start = layer.inPoint, end = layer.outPoint;
            if (time >= start && time < end) {
                if (layer.activeAtTime(time)) return "in_cue";
                blocked = true;
            }
            var distance = Math.max(start - time, time - end, 0);
            if (distance < min || (distance === min && layer.index < nearest.index)) {
                nearest = layer;
                min = distance;
            }
        }
        if (blocked) return "solo_blocks";
        if (nearest) data.nearestCue = {start: nearest.inPoint, end: nearest.outPoint};
        return "outside_cue";
    }

    function applySubtitles(args) {
        var sources = capturedSources(app.project, args.selection), comp = sources.comp, results = args.results;
        var plan = [], switches = [], preview = [], managed = {}, visible = {}, seen = {}, hasCues = false;
        var count = comp.numLayers, firstOther = count + 1, frame = comp.frameDuration, corrections = args.corrections === true;
        if (!isArray(results) || !results.length) fail("invalid_request", "没有可回填的字幕。");
        // 注释记录来源、时间段、语言和编号，关闭面板或撤销后仍能识别已有字幕。
        var tag = /^AeLocalizer Subtitle v1\/((\d+\/-?\d+\/-?\d+)\/(?:original|en|zh|ja|ko))\/(\d+)$/;
        for (var n = 1; n <= count; n++) {
            var layer = comp.layer(n), id = tag.exec(String(layer.comment || ""));
            if (!id) firstOther = Math.min(firstOther, n);
            else {
                var track = managed[id[1]] || (managed[id[1]] = {scope: id[2], rows: {}, layers: []});
                track.rows[id[3]] = layer;
                track.layers.push(layer);
            }
        }
        for (var i = 0; i < results.length; i++) {
            var result = results[i], range = sources.get(result.layerId).row, cues = result.cues || result.captions;
            if (!isArray(cues)) fail("invalid_request", "缺少字幕条目。");
            var scope = range.id + "/" + Math.round(range.rangeStart * 10000) + "/" + Math.round(range.rangeEnd * 10000);
            var key = /^(?:original|en|zh|ja|ko)$/.test(result.locale) ? scope + "/" + result.locale : null;
            var prior = key && managed[key], show = result.visible !== false;
            for (var j = 0; j < cues.length; j++) {
                var cue = cues[j], start = range.rangeStart + cue.start, end = range.rangeStart + cue.end;
                if (typeof cue.text !== "string" || !isFiniteNumber(cue.start) || !isFiniteNumber(cue.end) || cue.start < 0 ||
                    cue.end <= cue.start || start >= range.rangeEnd - epsilon || end > range.rangeEnd + frame)
                    fail("invalid_range", "字幕时间超出来源图层的处理区间。");
                if (!cue.text) continue;
                hasCues = true;
                if (key && show && (!corrections || !prior)) visible[scope] = key;
                var marker = key && "AeLocalizer Subtitle v1/" + key + "/" + j, existing = prior && prior.rows[j];
                if (marker && seen[marker]) fail("invalid_request", "字幕条目重复。");
                if (marker) seen[marker] = true;
                if (existing && !corrections) continue;
                plan.push({start: start, end: Math.min(end, range.rangeEnd), text: cue.text, language: result.language,
                    locale: result.locale, visible: show, marker: marker, existing: existing, scope: scope, key: key});
            }
        }
        if (!hasCues) fail("invalid_request", "没有可回填的字幕。");
        for (var key in managed) if (owns(managed, key)) {
            var track = managed[key], active = visible[track.scope], enabled = active === key;
            if (!active) continue;
            if (enabled) for (var t = 0; t < track.layers.length; t++) preview.push(track.layers[t]);
            for (var index in track.rows) if (owns(track.rows, index)) {
                var layer = track.rows[index], old = layer.enabled, raise = enabled && layer.index > firstOther;
                if (old !== enabled || raise) switches.push({layer: layer, old: old, enabled: enabled, raise: raise});
            }
        }
        var data = {applied: plan.length + switches.length, layers: 0};
        function switchTrack(restore, change) {
            var layer = change.layer;
            if (change.old !== change.enabled) changeField(restore, layer, "enabled", change.old, change.enabled);
            if (!change.raise) return;
            var index = layer.index, next = index < comp.numLayers ? comp.layer(index + 1) : null;
            restore.push(function () { if (next) layer.moveBefore(next); else layer.moveToEnd(); });
            layer.moveToBeginning();
        }
        if (data.applied) editBatch("创建字幕层", "字幕", function (track, restore) {
            var width = comp.width, height = comp.height, fonts = {};
            for (var k = 0; k < plan.length; k++) {
                var cue = plan[k];
                if (cue.existing) { correctCaption(restore, cue); continue; }
                var layer = track(comp.layers.addBoxText([Math.round(width * 0.86), height * 4]));
                layer.startTime = cue.start;
                setCaptionBounds(layer, cue);
                formatCaption(layer, cue, width, height, fonts);
                layer.enabled = cue.visible;
                layer.name = "字幕" + (cue.language ? " · " + cue.language : "") + " · " + cue.text.replace(/[\r\n]+/g, " ").slice(0, 50);
                if (cue.marker) layer.comment = cue.marker;
                if (layer.index > 1) layer.moveToBeginning();
                layer.selected = false;
                if (visible[cue.scope] === cue.key) preview.push(layer);
                data.layers++;
            }
            for (var n = 0; n < switches.length; n++) switchTrack(restore, switches[n]);
        }, comp.selectedLayers);
        if (preview.length) data.preview = captionPreview(data, comp, preview);
        return data;
    }

    function selectedLayers(frozen, allowCurrent, orderedIds) {
        if (frozen === undefined && allowCurrent !== true) stale();
        var project = app.project, comp = project.activeItem;
        if (!(comp instanceof CompItem)) fail("missing_selection", "请先打开合成并选择图层。");
        var layers = comp.selectedLayers, ids;
        if (!layers.length) fail("missing_selection", "请先选择图层。");
        if (frozen !== undefined) {
            if (!frozen || capturedComp(project, frozen) !== comp || frozen.layers.length !== layers.length) stale();
            ids = sourceIndex(frozen.layers);
            if (!ids) stale();
        }
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];
            if (ids) {
                var id = layerKey(layer);
                if (!ids[id]) stale();
                ids[id] = null;
                if (orderedIds) orderedIds.push(id);
            }
            if (layer.locked) fail("locked_layer", "请解锁「" + layer.name + "」后重试。");
        }
        return {comp: comp, layers: layers};
    }

    function presetFile(path) {
        var file = nativeFile(path, true);
        if (!/\.ffx$/i.test(file.name)) fail("invalid_preset", "请选择 .ffx 动画预设。");
        return file;
    }
    function applyPreset(args) {
        // AE creates its own undo entry and applies the FFX once to the whole selection.
        var layers = selectedLayers(args.selection, args.applyToCurrent).layers;
        layers[0].applyPreset(presetFile(args.path));
        return {applied: layers.length};
    }

    function presetValue(value) {
        if (typeof value !== "object") return isFiniteNumber(value) || typeof value === "boolean" || typeof value === "string";
        if (!isArray(value)) return false;
        for (var i = 0; i < value.length; i++) if (!presetValue(value[i])) return false;
        return true;
    }
    function validPresetKey(key) { return key && isFiniteNumber(key.dt) && (presetValue(key.value) || packedLayerValue(key.value)); }
    function presetDataType(type) { return type !== PropertyValueType.NO_VALUE && type !== PropertyValueType.CUSTOM_VALUE; }
    function presetInterpolationName(type) {
        if (type === KeyframeInterpolationType.LINEAR) return "LINEAR";
        if (type === KeyframeInterpolationType.BEZIER) return "BEZIER";
        if (type === KeyframeInterpolationType.HOLD) return "HOLD";
        throw new Error("无法识别插值类型");
    }
    function presetEase(ease, restore) {
        if (!restore && (!ease || !ease.length)) throw new Error("缺少缓动数据");
        var values = [];
        for (var i = 0; i < ease.length; i++) {
            var speed = ease[i].speed, influence = ease[i].influence;
            if (!restore && (!isFiniteNumber(speed) || !isFiniteNumber(influence) || influence < 0.1 || influence > 100))
                throw new Error("缓动数据无效");
            values.push(restore ? keyframeEase(speed, influence) : {speed: speed, influence: influence});
        }
        return values;
    }

    // 只保存 AE 能重建的普通数据。媒体和预合成保存来源引用，预设中不复制视频。
    var presetTextFields = ["font", "fontSize", "fauxBold", "fauxItalic", "horizontalScale", "verticalScale",
        "baselineShift", "tracking", "leading", "autoLeading", "tsume", "applyFill", "applyStroke"];
    var presetShapeFields = ["vertices", "inTangents", "outTangents", "closed", "featherSegLocs", "featherRelSegLocs",
        "featherRadii", "featherInterps", "featherTensions", "featherTypes", "featherRelCornerAngles"];
    var presetLayerSwitches = ["enabled", "label", "comment", "shy", "guideLayer", "motionBlur", "adjustmentLayer",
        "preserveTransparency", "effectsActive", "audioEnabled", "collapseTransformation", "frameBlending"];
    function presetFields(from, to, fields) {
        for (var i = 0; i < fields.length; i++) {
            var key = fields[i], value = from[key];
            if (value !== undefined && presetValue(value)) to[key] = value;
        }
        return to;
    }
    function packLayerValue(value, prop) {
        if (prop.matchName === "ADBE Text Document") {
            var data = presetFields(value, {kind: "text", text: String(value.text)}, presetTextFields);
            if (value.applyFill) data.fillColor = value.fillColor;
            if (value.applyStroke) {
                data.strokeColor = value.strokeColor;
                data.strokeWidth = value.strokeWidth;
                data.strokeOverFill = value.strokeOverFill;
            }
            data.justification = Number(value.justification);
            return data;
        }
        if (value && typeof value === "object" && !isArray(value) && isArray(value.vertices))
            return presetFields(value, {kind: "shape"}, presetShapeFields);
        return value;
    }
    function packedLayerValue(value) {
        if (!value || typeof value !== "object") return false;
        if (value.kind === "text") return typeof value.text === "string";
        return value.kind === "shape" && isArray(value.vertices) && isArray(value.inTangents) && isArray(value.outTangents);
    }
    function unpackLayerValue(value, prop) {
        if (!packedLayerValue(value)) return value;
        if (value.kind === "shape") return presetFields(value, new Shape(), presetShapeFields);
        // 部分段落属性只允许写入已关联图层的 TextDocument。
        if (prop.matchName !== "ADBE Text Document") fail("invalid_preset", "源文本与目标属性不匹配。");
        var doc = prop.value;
        doc.text = value.text;
        presetFields(value, doc, presetTextFields);
        if (value.applyFill) doc.fillColor = value.fillColor;
        if (value.applyStroke) {
            doc.strokeColor = value.strokeColor;
            doc.strokeWidth = value.strokeWidth;
            doc.strokeOverFill = value.strokeOverFill;
        }
        if (isFiniteNumber(value.justification)) doc.justification = value.justification;
        return doc;
    }
    function describePresetLayer(project, layer) {
        var source = layer.source, info = projectInfo(project), main = source && source.mainSource;
        var spec = {name: layer.name, duration: layer.outPoint - layer.inPoint, start: layer.startTime - layer.inPoint,
            stretch: layer.stretch, switches: {}, groups: []};
        if (layer.parent || layer.hasTrackMatte) fail("unsupported_layer", "该图层依赖父级或轨道遮罩，请先预合成后保存图层。");
        if (typeof TextLayer !== "undefined" && layer instanceof TextLayer) {
            spec.kind = "text";
            var doc = textDocument(layer).value;
            if (doc.boxText) spec.box = doc.boxTextSize;
        } else if (typeof ShapeLayer !== "undefined" && layer instanceof ShapeLayer) spec.kind = "shape";
        else if (typeof CameraLayer !== "undefined" && layer instanceof CameraLayer) spec.kind = "camera";
        else if (typeof LightLayer !== "undefined" && layer instanceof LightLayer) {
            spec.kind = "light";
            spec.lightType = Number(layer.lightType);
        } else if (layer.nullLayer) spec.kind = "null";
        else if (typeof SolidSource !== "undefined" && main instanceof SolidSource) {
            spec.kind = "solid";
            spec.color = main.color;
            spec.width = source.width;
            spec.height = source.height;
            spec.aspect = source.pixelAspect;
        } else if (source instanceof CompItem || (source && source.file)) {
            spec.kind = source instanceof CompItem ? "comp" : "file";
            spec.source = {session: info.sessionId, project: info.path, id: source.id, name: source.name,
                width: source.width, height: source.height, duration: source.duration};
            if (spec.kind === "file") {
                spec.source.path = source.file.fsName;
                spec.source.still = !!main.isStill;
            }
        } else fail("unsupported_layer", "该图层没有可重建的来源，请先预合成，或仅保存效果与动画。");
        if (!isFiniteNumber(spec.duration) || spec.duration <= 0) fail("invalid_selection", "所选图层没有可保存的时长。");
        presetFields(layer, spec.switches, presetLayerSwitches);
        if (layer.blendingMode !== undefined) spec.blending = Number(layer.blendingMode);
        if (layer.autoOrient !== undefined) spec.orient = Number(layer.autoOrient);
        if (layer.timeRemapEnabled) spec.timeRemap = true;
        return spec;
    }

    function captureLayerPreset(args) {
        var project = app.project, comp = project && project.activeItem, layers = comp instanceof CompItem && comp.selectedLayers;
        if (!layers || layers.length !== 1) fail("invalid_selection", "请只选中 1 个要保存预设的图层。");
        var layer = layers[0], layerName = layer.name, time = comp.time, origin = layer.inPoint;
        var whole = args && args.includeLayer === true;
        if (whole && (!args.selection || capturedComp(project, args.selection) !== comp ||
            args.selection.layers.length !== 1 || args.selection.layers[0].id !== layerKey(layer))) stale();
        var spec = whole && describePresetLayer(project, layer);
        // 相机和灯光始终有三维变换，但没有普通 AV 图层的三维开关。
        var spatial = !!layer.threeDLayer || (whole && (spec.kind === "camera" || spec.kind === "light"));
        var effects = [], names = [], transforms = [], skipped = [], stage;
        function readKey(prop, index, label, row) {
            stage = "关键帧时间和值";
            var key = {dt: prop.keyTime(index) - origin, value: prop.keyValue(index)};
            if (whole) key.value = packLayerValue(key.value, prop);
            if (!validPresetKey(key)) throw new Error("关键帧数据无效");
            stage = "插值";
            var before = prop.keyInInterpolationType(index), after = prop.keyOutInterpolationType(index);
            if (before === undefined && after === undefined)
                skipped.push({group: label, name: row.name, path: row.path, key: index, reason: "interpolation_unavailable"});
            else {
                key.inType = presetInterpolationName(before);
                key.outType = presetInterpolationName(after);
            }
            if (whole && prop.isSpatial) {
                key.inTangent = prop.keyInSpatialTangent(index);
                key.outTangent = prop.keyOutSpatialTangent(index);
                key.autoSpatial = prop.keySpatialAutoBezier(index);
                key.continuousSpatial = prop.keySpatialContinuous(index);
                key.roving = prop.keyRoving(index);
            }
            if (whole && key.inType === "HOLD" && key.outType === "HOLD") return key;
            stage = "缓动";
            var inward = prop.keyInTemporalEase(index), outward = prop.keyOutTemporalEase(index);
            if (inward || outward || key.inType === "BEZIER" || key.outType === "BEZIER") {
                key.inEase = presetEase(inward);
                key.outEase = presetEase(outward);
            }
            return key;
        }
        function read(group, path, rows, label, animated, tree) {
            for (var i = 1, n = group ? group.numProperties : 0; i <= n; i++) {
                var at = path.concat(i), keyIndex = 0, name = "";
                try {
                    stage = "属性";
                    var prop = group.property(i);
                    if (!prop) throw new Error("属性不可用");
                    name = String(prop.name || prop.matchName || "");
                    if (tree === "text" && prop.matchName !== "ADBE Text Document" && prop.matchName !== "ADBE Text Animators") continue;
                    if (tree === "time" && prop.matchName !== "ADBE Time Remapping") continue;
                    if (prop.propertyType !== PropertyType.PROPERTY) {
                        if (!tree) read(prop, at, rows, label, animated);
                        else {
                            var node = {matchName: prop.matchName, name: name, children: []};
                            if (prop.canSetEnabled) node.enabled = prop.enabled;
                            if (prop.matchName === "ADBE Mask Atom") {
                                node.maskMode = Number(prop.maskMode);
                                node.inverted = prop.inverted;
                                node.rotoBezier = prop.rotoBezier;
                            }
                            read(prop, [], node.children, label, false, true);
                            rows.push(node);
                        }
                        continue;
                    }
                    if (whole && prop.isSeparationLeader && prop.dimensionsSeparated) continue;
                    if (whole && prop.isSeparationFollower && !prop.separationLeader.dimensionsSeparated) continue;
                    if (whole && !spatial && /^(ADBE Rotate [XY]|ADBE Orientation|ADBE Position_2)$/.test(prop.matchName)) continue;
                    if (!presetDataType(prop.propertyValueType) || (!whole && prop.isSeparationLeader && (!animated || prop.dimensionsSeparated))) {
                        skipped.push({group: label, name: name, path: at, reason: "unsupported_property"});
                        continue;
                    }
                    stage = "表达式";
                    var canSet = prop.canSetExpression, expression = canSet && prop.expression, enabled = canSet && prop.expressionEnabled === true;
                    stage = "关键帧数量";
                    var count = prop.numKeys;
                    if (animated && !count && !expression) continue;
                    stage = "属性值";
                    var value = prop.valueAtTime ? prop.valueAtTime(time, true) : prop.value;
                    if (whole) value = packLayerValue(value, prop);
                    if (!presetValue(value) && !(whole && packedLayerValue(value))) {
                        if (count || expression) throw new Error("无法保存此动画属性的值");
                        skipped.push({group: label, name: name, path: at, reason: "unsupported_value"});
                        continue;
                    }
                    var row = {path: at, matchName: prop.matchName, name: name, value: value,
                        expression: expression || "", expressionEnabled: enabled};
                    if (count > 0) row.keys = [];
                    for (keyIndex = 1; keyIndex <= count; keyIndex++) row.keys.push(readKey(prop, keyIndex, label, row));
                    rows.push(row);
                } catch (error) {
                    if (error.code === "preset_read_failed") throw error;
                    var where = keyIndex ? " 第 " + keyIndex + " 个关键帧" : "";
                    fail("preset_read_failed", label + " " + name + " [" + at.join(".") + "]" + where +
                        "，读取" + stage + "失败。" + errorText(error));
                }
            }
        }
        var parade = layer.property("ADBE Effect Parade");
        for (var i = 1, n = parade ? parade.numProperties : 0; i <= n; i++) {
            var effect = parade.property(i);
            if (!effect) fail("preset_read_failed", layerName + " 的第 " + i + " 个效果不可用。");
            var row = {matchName: effect.matchName, name: effect.name, enabled: effect.enabled, properties: []};
            read(effect, [], row.properties, layerName + " / " + row.name, false);
            effects.push(row);
            names.push(row.name);
        }
        read(layer.property("ADBE Transform Group"), [], transforms, layerName + " / 变换", !whole);
        if (whole) {
            function captureGroup(matchName, mode) {
                var group = layer.property(matchName), rows = [];
                if (!group) return;
                if (mode === "time") {
                    read({numProperties: 1, property: function () { return group; }}, [], rows, layerName, false, mode);
                } else read(group, [], rows, layerName + " / " + group.name, false, mode || true);
                if (rows.length) spec.groups.push({matchName: matchName, children: rows});
            }
            if (spec.kind === "text") captureGroup("ADBE Text Properties", "text");
            if (spec.kind === "shape") captureGroup("ADBE Root Vectors Group");
            if (spec.kind === "camera") captureGroup("ADBE Camera Options Group");
            if (spec.kind === "light") captureGroup("ADBE Light Options Group");
            if (layer.hasAudio) captureGroup("ADBE Audio Group");
            if (layer.hasVideo) captureGroup("ADBE Mask Parade");
            if (spec.timeRemap) captureGroup("ADBE Time Remapping", "time");
        } else if (!effects.length && !transforms.length) fail("empty_preset", "所选图层没有可保存的效果或动画预设。");
        var preset = {version: whole ? 2 : 1, compWidth: comp.width, compHeight: comp.height, threeDLayer: spatial,
            effects: effects, transforms: transforms};
        if (whole) preset.layer = spec;
        if (skipped.length) preset.skipped = skipped;
        return {version: preset.version, layerName: layerName, effectCount: effects.length, effectNames: names,
            transformCount: transforms.length, preset: preset};
    }

    function presetProperty(group, row, transform) {
        if (!group || !row || (!isIndexPath(row.path) && !(isArray(row.path) && !row.path.length))) return null;
        var prop = propertyAt(group, row.path);
        if (transform && (!prop || prop.matchName !== row.matchName)) prop = group.property(row.matchName);
        return prop && prop.propertyType === PropertyType.PROPERTY && prop.matchName === row.matchName ? prop : null;
    }
    function manualEase(p, key) {
        if (p.keyTemporalAutoBezier(key)) p.setTemporalAutoBezierAtKey(key, false);
        if (p.keyTemporalContinuous(key)) p.setTemporalContinuousAtKey(key, false);
    }
    function restorePresetKeys(prop, keys, origin) {
        var written = [], count = 0, easeFailed = false, interpolation = /^(LINEAR|BEZIER|HOLD)$/, i, key, index;
        for (i = 0; i < keys.length; i++) {
            key = keys[i];
            if (!validPresetKey(key)) continue;
            try { prop.setValueAtTime(origin + key.dt, unpackLayerValue(key.value, prop)); }
            catch (error) {
                if (packedLayerValue(key.value)) fail("layer_value_failed", errorText(error));
                $.writeln("AeLocalizer: cannot write keyframe: " + errorText(error));
                continue;
            }
            count++;
            if (key.inType || key.inEase) written.push(key);
        }
        // Adding adjacent keys recalculates handles. Restore interpolation and ease in a second pass.
        for (i = 0; i < written.length; i++) {
            key = written[i];
            try { index = prop.nearestKeyIndex(origin + key.dt); } catch (_) { easeFailed = true; continue; }
            try {
                if (interpolation.test(key.inType) && interpolation.test(key.outType))
                    prop.setInterpolationTypeAtKey(index, KeyframeInterpolationType[key.inType], KeyframeInterpolationType[key.outType]);
            } catch (_) { easeFailed = true; }
            if (isArray(key.inTangent) && isArray(key.outTangent) && prop.isSpatial) {
                try {
                    prop.setSpatialTangentsAtKey(index, key.inTangent, key.outTangent);
                    prop.setSpatialContinuousAtKey(index, !!key.continuousSpatial);
                    prop.setSpatialAutoBezierAtKey(index, !!key.autoSpatial);
                    if (key.roving && index > 1 && index < prop.numKeys) prop.setRovingAtKey(index, true);
                } catch (tangentError) { $.writeln("AeLocalizer: spatial key " + errorText(tangentError)); easeFailed = true; }
            }
            if (!isArray(key.inEase) || !isArray(key.outEase)) continue;
            try { manualEase(prop, index); } catch (_) { easeFailed = true; }
            try { prop.setTemporalEaseAtKey(index, presetEase(key.inEase, true), presetEase(key.outEase, true)); }
            catch (_) { easeFailed = true; }
        }
        return {count: count, easeFailed: easeFailed};
    }

    function restorePresetExpression(prop, row) {
        var original = prop.expression, wasEnabled = prop.expressionEnabled, enabled = row.expressionEnabled === true;
        if (original === row.expression && (!original || wasEnabled === enabled)) return false;
        try {
            if (original !== row.expression) {
                prop.expression = row.expression;
                if (row.expression && prop.expressionError) throw new Error(prop.expressionError);
            }
            if (row.expression && prop.expressionEnabled !== enabled) {
                prop.expressionEnabled = enabled;
                if (enabled && prop.expressionError) throw new Error(prop.expressionError);
            }
            return true;
        } catch (error) {
            // AE can change both fields before reporting a failed evaluation.
            var restored = true;
            try { if (prop.expression !== original) prop.expression = original; } catch (_) { restored = false; }
            try { if (prop.expressionEnabled !== wasEnabled) prop.expressionEnabled = wasEnabled; } catch (_) { restored = false; }
            fail(restored ? "expression_write_failed" : "expression_restore_failed", errorText(error));
        }
    }

    function validLayerPreset(preset) {
        if (!preset || !isArray(preset.effects) || !isArray(preset.transforms)) fail("invalid_preset", "请选择有效的图层预设。");
        if (preset.version === 1 && !preset.layer) return preset;
        var spec = preset.layer;
        if (preset.version !== 2 || !spec || !/^(text|shape|solid|null|file|comp|camera|light)$/.test(spec.kind) ||
            typeof spec.name !== "string" || !isFiniteNumber(spec.duration) || spec.duration <= 0 ||
            !isFiniteNumber(spec.start) || !isFiniteNumber(spec.stretch) || Math.abs(spec.stretch) < 1 ||
            !isArray(spec.groups) || !spec.switches) fail("invalid_preset", "图层预设的类型、时间或属性无效。");
        return preset;
    }
    // addProperty 可能先插入效果再抛错。旧属性引用会失效，回退时用原位置和 matchName 复核。
    function addEffect(layer, stack, match, rollback) {
        var entry = rollback && {layer: layer, index: stack.numProperties + 1, matchName: match}, effect;
        try { effect = stack.addProperty(match); } catch (error) {
            if (entry && stack.numProperties >= entry.index) { rollback.push(entry); throw error; }
            if (stack.canAddProperty) throw error;
            $.writeln("AeLocalizer: unavailable effect " + match + " " + error);
        }
        if (entry && effect) rollback.push(entry);
        return effect;
    }
    function removeEffect(entry) {
        var stack = entry.layer.property("ADBE Effect Parade"), effect = stack.property(entry.index);
        if (!effect || effect.matchName !== entry.matchName) throw new Error("效果位置已变化");
        var count = stack.numProperties;
        effect.remove();
        if (stack.numProperties !== count - 1) throw new Error("效果未移除");
    }

    function restoreLayerPreset(layer, preset, origin, skipped, replace, rollback) {
        var parade = layer.property("ADBE Effect Parade"), added = [], layerId;
        var transformed = false, axisWritten = false, separated, i;
        function skip(row, reason, detail) {
            if (layerId === undefined) layerId = layerKey(layer);
            var issue = {layerId: layerId, matchName: row && row.matchName, name: row && row.name, reason: reason};
            if (detail !== undefined) issue.detail = String(detail);
            skipped.push(issue);
        }
        function writeRows(group, rows, transform, direct) {
            if (!isArray(rows)) return;
            var overwrite = !transform || replace;
            for (var i = 0; i < rows.length; i++) {
                var row = rows[i], reason = null, written = false;
                try {
                    var prop = direct || presetProperty(group, row, transform);
                    if (!prop) { skip(row, "property_unavailable"); continue; }
                    if (prop.dimensionsSeparated) { skip(row, "dimensions_separated"); continue; }
                    var keys = isArray(row.keys) && row.keys.length, value = !keys && overwrite &&
                        (presetValue(row.value) || packedLayerValue(row.value));
                    var expression = typeof row.expression === "string" && (overwrite || row.expression !== "");
                    var canSet = expression && prop.canSetExpression;
                    if (!presetDataType(prop.propertyValueType) || (expression && row.expression && !canSet) ||
                        (keys && (prop.canVaryOverTime === false || typeof prop.setValueAtTime !== "function")) ||
                        (value && typeof prop.setValue !== "function")) {
                        skip(row, "property_read_only");
                        continue;
                    }
                    var remap = replace && keys && prop.matchName === "ADBE Time Remapping";
                    if (replace && !remap && (keys || value)) for (var k = prop.numKeys; k > 0; k--) prop.removeKey(k);
                    if (keys) {
                        var result = restorePresetKeys(prop, row.keys, origin);
                        if (remap && result.count === keys) {
                            var keep = {};
                            for (var idx = 0; idx < keys; idx++) keep[prop.nearestKeyIndex(origin + row.keys[idx].dt)] = true;
                            for (k = prop.numKeys; k > 0; k--) if (!keep[k]) prop.removeKey(k);
                        }
                        written = result.count > 0;
                        if (result.count < keys) reason = "keyframe_write_failed";
                        if (result.easeFailed) skip(row, "keyframe_ease_failed");
                    } else if (value && (packedLayerValue(row.value) ||
                        (isArray(row.value) ? encode(prop.value) !== encode(row.value) : prop.value !== row.value))) {
                        try { prop.setValue(unpackLayerValue(row.value, prop)); written = true; }
                        catch (valueError) {
                            if (packedLayerValue(row.value)) fail("layer_value_failed", errorText(valueError));
                            $.writeln("AeLocalizer: " + row.matchName + " " + errorText(valueError));
                            reason = "value_write_failed";
                        }
                    }
                    if (canSet && restorePresetExpression(prop, row)) written = true;
                } catch (error) {
                    if (error.code === "layer_value_failed") fail("layer_value_failed", row.name + "，" + errorText(error));
                    $.writeln("AeLocalizer: preset property " + errorText(error));
                    reason = error.code || "property_write_failed";
                }
                if (written && transform) {
                    transformed = true;
                    if (/^ADBE Position_[012]$/.test(row.matchName)) axisWritten = true;
                }
                if (reason) skip(row, reason);
            }
        }
        function writeTree(group, children) {
            for (var j = 0; j < children.length; j++) {
                var node = children[j], matchName = node.matchName;
                var create = group.propertyType === PropertyType.INDEXED_GROUP || group.matchName === "ADBE Text Animator Properties";
                var child = create && group.canAddProperty(matchName) ? group.addProperty(matchName) : group.property(matchName);
                if (!child || child.matchName !== matchName) fail("unsupported_layer", "无法还原图层属性「" + node.name + "」。");
                if (create && node.name && node.name !== child.name && child.parentProperty.propertyType === PropertyType.INDEXED_GROUP)
                    child.name = node.name;
                if (typeof node.enabled === "boolean" && child.canSetEnabled) child.enabled = node.enabled;
                if (matchName === "ADBE Mask Atom") {
                    child.maskMode = node.maskMode;
                    child.inverted = !!node.inverted;
                    child.rotoBezier = !!node.rotoBezier;
                }
                if (isArray(node.children)) writeTree(child, node.children);
                else writeRows(null, [node], false, child);
            }
        }
        for (i = 0; i < preset.effects.length; i++) {
            var saved = preset.effects[i], match = saved && saved.matchName, effect = null;
            if (parade && typeof match === "string" && (!parade.canAddProperty || parade.canAddProperty(match)))
                effect = addEffect(layer, parade, match, rollback);
            if (!effect) { skip(saved, "effect_unavailable"); continue; }
            added.push({index: effect.propertyIndex, rows: saved.properties});
            try { if (typeof saved.name === "string") effect.name = saved.name; }
            catch (nameError) { skip(saved, "effect_rename_failed", nameError); }
            try { if (typeof saved.enabled === "boolean") effect.enabled = saved.enabled; }
            catch (enableError) { skip(saved, "effect_enabled_failed", enableError); }
        }
        // Indexed groups invalidate old handles on every addition. Fetch them again once the stack is complete.
        for (i = 0; i < added.length; i++) writeRows(parade.property(added[i].index), added[i].rows, false);
        if (preset.layer) {
            var groups = preset.layer.groups;
            for (i = 0; i < groups.length; i++) {
                var part = groups[i], partName = part.matchName;
                if (!/^(ADBE (Text Properties|Root Vectors Group|Camera Options Group|Light Options Group|Audio Group|Mask Parade|Time Remapping))$/.test(partName))
                    fail("invalid_preset", "图层属性组无效。");
                var parent = layer.property(partName);
                if (!parent || !isArray(part.children)) fail("unsupported_layer", "无法重建图层属性组「" + partName + "」。");
                if (partName === "ADBE Time Remapping") writeRows(null, part.children, false, parent);
                else writeTree(parent, part.children);
            }
        }
        for (i = 0; i < preset.transforms.length; i++) {
            var name = preset.transforms[i] && preset.transforms[i].matchName;
            if (name !== "ADBE Position_0" && name !== "ADBE Position_1" &&
                !(name === "ADBE Position_2" && (layer.threeDLayer || (preset.layer && preset.threeDLayer)))) continue;
            var position = transformProperty(layer, "ADBE Position");
            if (position.dimensionsSeparated) break;
            position.dimensionsSeparated = true;
            separated = position;
            break;
        }
        try { writeRows(layer.property("ADBE Transform Group"), preset.transforms, true); }
        finally { if (separated && !axisWritten) separated.dimensionsSeparated = false; }
        return {added: added.length, transformed: transformed};
    }

    function resolvePresetSource(project, comp, spec, created) {
        var ref = spec.source, info = projectInfo(project);
        if (!ref || !isFiniteNumber(ref.id) || typeof ref.name !== "string") fail("invalid_preset", "图层缺少素材信息。");
        var same = ref.session === info.sessionId || (ref.project && ref.project === info.path);
        var source = same && project.itemByID(ref.id);
        if (spec.kind === "comp") {
            if (!(source instanceof CompItem) || source === comp || source.name !== ref.name ||
                source.width !== ref.width || source.height !== ref.height)
                fail("source_missing", "请在原工程中打开其他合成，并确认预合成「" + ref.name + "」仍存在。");
            return source;
        }
        var file = nativeFile(ref.path, true);
        function matches(item) {
            return item && item.file && item.file.fsName === file.fsName && !item.footageMissing &&
                item.width === ref.width && item.height === ref.height && !!item.mainSource.isStill === ref.still &&
                (ref.still || Math.abs(item.duration - ref.duration) < epsilon);
        }
        if (matches(source)) return source;
        for (var i = 1; i <= project.numItems; i++) {
            var existing = project.item(i);
            if (matches(existing)) return existing;
        }
        if (!/\.(png|jpe?g|bmp|tiff?|webp|gif|heic|exr|dpx|psd|ai|mp4|mov|m4v|mxf|avi|mkv|webm|mpg|mpeg|mts|m2ts|wmv|wav|aiff?|mp3|flac|m4a|aac|ogg)$/i.test(file.name))
            fail("source_missing", "请先在项目面板导入原素材「" + ref.name + "」。");
        var options = new ImportOptions(file);
        if (!ref.still && /\.(png|jpe?g|bmp|tiff?|webp|exr|dpx)$/i.test(file.name)) options.sequence = true;
        source = project.importFile(options);
        if (source) created.push(source);
        if (!matches(source)) fail("source_changed", "素材尺寸或时长已变化，请先导入与预设相同的原素材。");
        return source;
    }

    function makePresetLayer(project, comp, preset, origin, created, skipped, before) {
        var spec = preset.layer, layers = comp.layers, layer, name = spec.name, center = [comp.width / 2, comp.height / 2];
        if (spec.kind === "text") layer = spec.box ? layers.addBoxText(spec.box) : layers.addText("");
        else if (spec.kind === "shape") layer = layers.addShape();
        else if (spec.kind === "camera") layer = layers.addCamera(name, center);
        else if (spec.kind === "light") layer = layers.addLight(name, center);
        else if (spec.kind === "null") layer = layers.addNull(spec.duration);
        else if (spec.kind === "solid") layer = layers.addSolid(spec.color, name, spec.width, spec.height, spec.aspect, spec.duration);
        else layer = layers.add(resolvePresetSource(project, comp, spec, created));
        if (!layer) fail("unsupported_layer", "AE 无法新建预设图层。");
        if (spec.kind === "solid" || spec.kind === "null") created.push(layer.source);
        created.push(layer);
        layer.name = name;
        if (spec.kind === "light" && isFiniteNumber(spec.lightType)) layer.lightType = spec.lightType;
        if (typeof layer.threeDLayer === "boolean" && layer.threeDLayer !== preset.threeDLayer) layer.threeDLayer = !!preset.threeDLayer;
        if (isFiniteNumber(spec.blending) && Number(layer.blendingMode) !== spec.blending) layer.blendingMode = spec.blending;
        if (isFiniteNumber(spec.orient) && Number(layer.autoOrient) !== spec.orient) layer.autoOrient = spec.orient;
        if (layer.stretch !== spec.stretch) layer.stretch = spec.stretch;
        layer.startTime = origin + spec.start;
        if (spec.timeRemap) layer.timeRemapEnabled = true;
        setTrimBounds(layer, origin, origin + spec.duration);
        for (var j = 0; j < presetLayerSwitches.length; j++) {
            var field = presetLayerSwitches[j], value = spec.switches[field];
            if (value === undefined || layer[field] === value) continue;
            try { layer[field] = value; }
            catch (error) { skipped.push({name: field, reason: "layer_switch_failed", detail: errorText(error)}); }
        }
        var recipe = before ? {layer: spec, effects: [], transforms: []} : preset;
        var restored = restoreLayerPreset(layer, recipe, origin, skipped, true);
        return {layer: layer, added: restored.added};
    }

    function insertPresetLayer(preset, frozen) {
        var project = app.project, comp = project && project.activeItem;
        if (!(comp instanceof CompItem)) fail("missing_comp", "请先打开接收图层的合成。");
        if (capturedComp(project, frozen) !== comp) stale();
        var origin = comp.time, selection = comp.selectedLayers;
        if (origin < 0 || origin >= comp.duration) fail("invalid_time", "请将播放头移到合成内。");
        return undoGroup("AeLocalizer 添加预设图层", function () {
            var created = [], skipped = [];
            try {
                var result = makePresetLayer(project, comp, preset, origin, created, skipped, false);
                restoreSelection([result.layer], comp.selectedLayers, layerKey);
                return {applied: 1, addedLayer: result.layer.name, effectsAdded: result.added, skipped: skipped};
            } catch (error) {
                var restored = removeCreated(created);
                try { restoreSelection(selection, comp.selectedLayers, layerKey); }
                catch (selectionError) { $.writeln("AeLocalizer: restore selection " + errorText(selectionError)); restored = false; }
                if (!restored) fail("undo_required", errorText(error) + "。未能完整移除临时图层或素材，请在 AE 中撤销。");
                throw error;
            }
        });
    }

    function applyLayerPreset(args) {
        var preset = validLayerPreset(args.preset);
        if (preset.layer) return insertPresetLayer(preset, args.selection);
        var selected = selectedLayers(args.selection, args.applyToCurrent), time = selected.comp.time;
        var usePlayhead = time >= 0 && time < selected.comp.duration;
        return undoGroup("AeLocalizer 应用图层预设", function () {
            var result = {applied: 0, effectsAdded: 0, skipped: []}, rollback = [], transformed = false;
            try {
                for (var i = 0; i < selected.layers.length; i++) {
                    var layer = selected.layers[i];
                    var restored = restoreLayerPreset(layer, preset, usePlayhead ? time : layer.inPoint, result.skipped, false, rollback);
                    if (restored.transformed) transformed = true;
                    result.effectsAdded += restored.added;
                    if (restored.added || restored.transformed) result.applied++;
                }
                return result;
            } catch (error) {
                var failures = [];
                for (var j = rollback.length - 1; j >= 0; j--) {
                    try { removeEffect(rollback[j]); } catch (restoreError) { failures.push(rollback[j].matchName + " " + restoreError); }
                }
                if (transformed) failures.push("图层变换已写入");
                if (failures.length) fail("undo_required", errorText(error) + "。请在 AE 中撤销本次操作。" + failures.join("；"));
                throw error;
            }
        });
    }

    function saveFfxPreset() {
        var comp = app.project.activeItem, layers = comp instanceof CompItem && comp.selectedLayers;
        if (!layers || !layers.length) fail("missing_selection", "请先打开合成并选择图层。");
        var temporary = [], failures = [], primary, i;
        for (i = 0; i < layers.length; i++) {
            var properties = layers[i].selectedProperties;
            if (properties && properties.length) break;
        }
        try {
            if (i === layers.length) {
                for (i = 0; i < layers.length; i++) {
                    var parade = layers[i].property("ADBE Effect Parade");
                    for (var j = 1, n = parade ? parade.numProperties : 0; j <= n; j++) {
                        var effect = parade.property(j);
                        temporary.push({property: effect, selected: effect.selected});
                        effect.selected = true;
                    }
                }
                if (!temporary.length) fail("empty_preset", "所选图层没有可保存的效果或属性。");
            }
            app.executeCommand(3075);
        } catch (error) { primary = error; }
        for (i = 0; i < temporary.length; i++) {
            var saved = temporary[i];
            try {
                saved.property.selected = saved.selected;
                if (saved.property.selected !== saved.selected) throw new Error("属性选区未恢复");
            } catch (restoreError) { failures.push((i + 1) + " " + String(restoreError)); }
        }
        if (failures.length) fail((primary && primary.code) || "selection_restore_failed",
            (primary ? errorText(primary) + "。" : "") + "以下属性选区未恢复。" + failures.join("；"));
        if (primary) throw primary;
        return {triggered: true};
    }

    function checkRenderUsage(args) {
        if (!isArray(args.files) || !args.files.length) fail("invalid_request", "请先选择旧渲染文件。");
        var required = {}, project = app.project;
        if (!project) fail("missing_project", "无法核对当前工程的素材引用。");
        for (var i = 0; i < args.files.length; i++) required[scriptPath(nativeFile(args.files[i], false).fsName)] = true;
        for (var j = 1; j <= project.numItems; j++) {
            var item = project.item(j);
            if (!(item instanceof FootageItem) && !(item instanceof CompItem)) continue;
            var file = item instanceof FootageItem && item.file, proxy = item.proxySource && item.proxySource.file;
            if ((file && required[scriptPath(file.fsName)]) || (proxy && required[scriptPath(proxy.fsName)]))
                fail("render_in_use", "当前工程仍引用「" + item.name + "」，已取消删除。");
        }
        return {checked: args.files.length};
    }

    // 创建前只保留项目 ID，清理时只收集新增项，避免保留整份 AE 对象引用。
    function projectItems(project, existing) {
        var result = existing ? [] : {};
        for (var i = 1, n = project.numItems; i <= n; i++) {
            var item = project.item(i);
            if (!item) continue;
            if (!existing) result[item.id] = true;
            else if (!existing[item.id]) result.push(item);
        }
        return result;
    }

    function restoreSelection(selected, current, key) {
        var keep = {}, i;
        for (i = 0; i < selected.length; i++) if (selected[i]) keep[key(selected[i])] = true;
        for (i = 0; i < current.length; i++) if (current[i] && !keep[key(current[i])]) current[i].selected = false;
        for (i = 0; i < selected.length; i++) if (selected[i] && !selected[i].selected) selected[i].selected = true;
    }

    function requireSampleLayer(layer) {
        if (!layer) fail("unsupported_layer", "AE 无法创建预设示例图层。");
        return layer;
    }
    function addPreviewSource(comp, source, cover) {
        var layer = requireSampleLayer(comp.layers.add(source, comp.duration)), w = source.width, h = source.height;
        transformProperty(layer, "ADBE Position").setValue([comp.width / 2, comp.height / 2]);
        if (w > 0 && h > 0) {
            var aspect = source.pixelAspect, fit = cover ? Math.max : Math.min;
            var scale = fit(comp.width / (w * (aspect > 0 ? aspect : 1)), comp.height / h) * 100;
            scaleXY(transformProperty(layer, "ADBE Scale"), scale, scale);
        }
        return layer;
    }

    function presetPreviewLayer(comp, kind, selected, footage) {
        if (footage) return addPreviewSource(comp, footage, false);
        var layer, center = [comp.width / 2, comp.height / 2], color = [0.88, 0.75, 0.61];
        if (selected) {
            // Text and shape layers carry their content on the layer itself.
            selected.copyToComp(comp);
            layer = requireSampleLayer(comp.layer(1));
            layer.locked = false;
            layer.enabled = true;
            layer.guideLayer = false;
            layer.startTime = 0;
            layer.inPoint = 0;
            layer.outPoint = comp.duration;
            var position = transformProperty(layer, "ADBE Position");
            if (!isAnimated(position)) position.setValue(layer.threeDLayer ? center.concat(0) : center);
            return layer;
        }
        if (kind === "shape") {
            layer = requireSampleLayer(comp.layers.addShape());
            buildNewShape(layer, comp, false, color, [220, 144]);
        } else {
            layer = requireSampleLayer(comp.layers.addText("AeLocalizer · 映"));
            styleNewText(layer, 52, color);
            if (comp.width === 640 && comp.height === 360) center[1] += 14;
        }
        transformProperty(layer, "ADBE Position").setValue(center);
        return layer;
    }

    function previewLayout(preset, kind, active, duration, apply) {
        var layout = {size: null, origin: 0}, first = Infinity;
        if (!preset) return layout;
        var w = preset.compWidth, h = preset.compHeight, extent = [1920, 1080], outside = false;
        var known = isFiniteNumber(w) && w > 0 && isFiniteNumber(h) && h > 0;
        // Legacy presets only reveal a larger coordinate space through position values.
        function measure(axis, value) {
            if (!isFiniteNumber(value)) return;
            if (value < 0 || value > (axis ? 360 : 640)) outside = true;
            extent[axis] = Math.max(extent[axis], Math.ceil(value));
        }
        function position(name, value) {
            if (name === "ADBE Position" && isArray(value)) { measure(0, value[0]); measure(1, value[1]); }
            else if (name === "ADBE Position_0" || name === "ADBE X Position") measure(0, value);
            else if (name === "ADBE Position_1" || name === "ADBE Y Position") measure(1, value);
        }
        function scan(rows, infer) {
            if (!isArray(rows)) return;
            for (var i = 0; i < rows.length; i++) {
                var row = rows[i];
                if (!row) continue;
                if (infer) position(row.matchName, row.value);
                if (!isArray(row.keys)) continue;
                for (var j = 0; j < row.keys.length; j++) {
                    var key = row.keys[j];
                    if (infer && key) position(row.matchName, key.value);
                    if (apply && validPresetKey(key)) first = Math.min(first, key.dt);
                }
            }
        }
        if (!known || apply) scan(preset.transforms, !known);
        if (apply) for (var i = 0; i < preset.effects.length; i++) if (preset.effects[i]) scan(preset.effects[i].properties, false);
        if (known && (w !== 640 || h !== 360) && (preset.transforms.length || kind === "selectedLayer" || kind === "video")) layout.size = [w, h];
        if (outside) layout.size = active instanceof CompItem ? [Math.max(extent[0], active.width), Math.max(extent[1], active.height)] : extent;
        if (isFinite(first) && (first >= duration || (first > 0.5 && first > duration - 0.5))) layout.origin = -first;
        return layout;
    }

    function completePresetPng(file) {
        if (!file.exists || file.length < 45) return false;
        file.encoding = "BINARY";
        if (!file.open("r")) return false;
        try {
            return file.seek(0, 0) && file.read(8) === "\x89PNG\r\n\x1a\n" &&
                file.seek(file.length - 12, 0) && file.read(12) === "\x00\x00\x00\x00IEND\xae\x42\x60\x82";
        } finally { file.close(); }
    }

    function presetOutput(args, frame) {
        var output = nativeFile(args.outputPath, false), project = app.project, rate = 24, kind = args.sampleKind;
        var duration = frame || args.duration === undefined ? 2 : numeric(args.duration, 1 / rate, 10800, "预设预览时长");
        if (!project) fail("missing_project", "请先打开或新建 AE 工程。");
        if (!frame) {
            var queue = project.renderQueue;
            if (!queue) fail("render_failed", "AE 渲染队列不可用。");
            if (queue.rendering) fail("render_busy", "AE 正在渲染，请等待当前渲染完成。");
        }
        var parent = output.parent;
        if (!parent || !parent.exists || output.exists || (frame && !/\.png$/i.test(output.name)))
            fail("invalid_render_path", frame ? "请选择不存在的 PNG 参考图输出文件。" : "渲染目标目录无效或文件已存在。");
        function write(comp, time) {
            if (frame && typeof comp.saveFrameToPng !== "function") fail("render_failed", "当前 AE 无法截取 PNG 参考图。");
            // Multi-frame rendering may stall on small previews. AE restores this setting when the script returns.
            if (typeof app.setMultiFrameRenderingConfig === "function") app.setMultiFrameRenderingConfig(false, 100);
            if (!frame) {
                var rendered = renderSample(project, comp, 0, duration, output.fsName, {presetPreview: true}, false, false);
                return {path: rendered.path, duration: duration, frameRate: rate};
            }
            try {
                comp.saveFrameToPng(time, output);
                // Some video decoders finish only after the script returns. The panel then checks PNG completeness.
                if (args.waitInPanel === true) return {path: output.fsName, pending: true};
                for (var i = 0; !completePresetPng(output); i++) {
                    if (i === 80) fail("render_failed", "AE 未生成完整的 PNG 参考图，请检查输出目录写入权限。");
                    $.sleep(25);
                }
                return {path: output.fsName};
            } catch (error) { removeOutput(output); throw error; }
        }
        var active = project.activeItem, offset = 0.5;
        if (frame && kind === "currentFrame") {
            if (!(active instanceof CompItem)) fail("missing_comp", "请先打开要截取参考图的合成。");
            return write(active, active.time);
        }
        if (frame && args.timeOffset !== undefined) offset = numeric(args.timeOffset, 0, duration, "参考图时间点");
        if (typeof kind !== "string" || !/^(selectedLayer|text|shape|video)$/.test(kind)) fail("invalid_request", "请选择预设预览的示例类型。");
        var preset = args.preset === undefined ? null : validLayerPreset(args.preset), match = args.effectMatch;
        if (match !== undefined) {
            if (typeof match !== "string" || !match || preset || args.presetPath !== undefined) fail("invalid_request", "每项预览请选择一个效果或预设。");
            if (!catalogEffects(false, match)) fail("effect_unavailable", "此效果未安装或不可用，请刷新效果列表。");
        }
        var file = preset || match ? null : presetFile(args.presetPath), apply = args.beforePreset !== true;
        var layers = active instanceof CompItem ? active.selectedLayers : [];
        var source = kind === "selectedLayer" && layers[0], footage = source && source.source;
        var layerSample = preset && preset.layer && kind === "selectedLayer";
        if (!layerSample && kind === "selectedLayer" && (!source || !source.hasVideo || source.nullLayer || source.adjustmentLayer ||
            (!footage && typeof source.copyToComp !== "function"))) fail("missing_selection", "请先选择含有画面的图层来预览预设。");
        var selection = project.selection || [], existing = projectItems(project), viewer = app.activeViewer;
        var focused = viewer && viewer.active, layout = previewLayout(preset, kind, active, duration, apply);
        var name = frame ? "_AeLoc_PresetFrame_Tmp" : "_AeLoc_PresetPreview_Tmp";
        var label = frame ? "AeLocalizer 截取预设参考图" : "AeLocalizer 生成预设预览", sample, stage, layer, primary;
        var result, warnings = [];
        function restorePreview(part, operation) {
            try {
                if (operation() === false) throw new Error("AE 未能激活原视图。");
            } catch (error) {
                var message = part + "恢复失败：" + errorText(error);
                warnings.push(message);
                $.writeln("AeLocalizer: " + message);
            }
        }
        function createComp(title, width, height) {
            var comp = project.items.addComp(title, width, height, 1, duration, rate);
            if (!comp) fail("render_failed", "AE 无法创建预设预览合成。");
            comp.time = 0;
            return comp;
        }
        function importSource(path, background) {
            var file = nativeFile(path, true);
            if (!/\.(png|jpe?g|bmp|tiff?|webp|gif)$/i.test(file.name) &&
                (background || !/\.(mp4|mov|m4v|mxf|avi|mkv|webm|mpg|mpeg|mts|m2ts|wmv)$/i.test(file.name)))
                fail("invalid_request", background ? "请使用图片作为背景。" : "请选择图片或视频作为预览素材。");
            var item = project.importFile(new ImportOptions(file));
            if (!item || !item.hasVideo || (background && (!item.width || !item.height)))
                fail("unsupported_layer", background ? "AE 无法读取背景图片。" : "AE 无法读取该素材的画面。");
            return item;
        }
        function prepare() {
            if (layout.size) stage = createComp("_AeLoc_PresetStage_Tmp", layout.size[0], layout.size[1]);
            else sample = createComp(name, 640, 360);
            var target = stage || sample;
            if (args.backgroundPath) addPreviewSource(target, importSource(args.backgroundPath, true), true).selected = false;
            if (layerSample) {
                var missing = [];
                layer = makePresetLayer(project, target, preset, 0, [], missing, !apply).layer;
                if (missing.length) warnings.push("图层预览跳过 " + missing.length + " 项属性。");
                if (stage) {
                    sample = createComp(name, 640, 360);
                    addPreviewSource(sample, stage, false);
                }
                return;
            }
            if (kind === "video") footage = importSource(args.samplePath, false);
            layer = presetPreviewLayer(target, kind, source, footage);
            if ((preset && preset.threeDLayer === true) || (source && source.threeDLayer === true)) layer.threeDLayer = true;
            layer.selected = true;
            if (!layer.selected) fail("missing_selection", "AE 无法选中预设示例图层。");
            if (match && apply) {
                var stack = layer.property("ADBE Effect Parade");
                if (!stack || !stack.canAddProperty(match) || !stack.addProperty(match)) fail("effect_unavailable", "当前预览素材不支持此效果，请更换素材。");
            }
            if (!preset) return;
            if (source && !footage) {
                // A copied text or shape layer carries its original effects, even in the before view.
                var parade = layer.property("ADBE Effect Parade");
                for (var i = parade ? parade.numProperties : 0; i > 0; i--) parade.property(i).remove();
            }
            if (apply) {
                var recipe = preset.layer ? {effects: preset.effects, transforms: preset.transforms} : preset;
                var skipped = [], restored = restoreLayerPreset(layer, recipe, layout.origin, skipped, true);
                if (skipped.length && !restored.added && !restored.transformed) fail("unsupported_layer", "示例图层无法应用此预设，请检查效果插件或更换示例素材。");
                if (skipped.length) $.writeln("AeLocalizer: skipped preview properties " + encode(skipped));
            }
            if (stage) {
                sample = createComp(name, 640, 360);
                addPreviewSource(sample, stage, false);
            }
        }
        function cleanup() {
            // Remove the outer comp first to release its references to the stage and imported assets.
            var comps = [sample, stage], failures = [];
            for (var i = 0; i < comps.length; i++) {
                try { if (comps[i]) comps[i].remove(); } catch (error) { failures.push(errorText(error)); }
            }
            if (!removeCreated(projectItems(project, existing))) failures.push("无法移除临时项目。");
            if (failures.length) fail("undo_required", failures.join("；"));
        }
        try {
            undoGroup(label, prepare);
            // Native FFX, queue rendering and PNG capture can end script undo groups.
            if (file && apply) layer.applyPreset(file);
            result = write(sample, Math.min(offset, duration - 1 / rate));
            return result;
        } catch (error) { primary = error; throw error; }
        finally {
            try {
                if (sample || stage || projectItems(project, existing).length) undoGroup(label + " 清理", cleanup);
            } catch (cleanupError) {
                fail("undo_required", (primary ? errorText(primary) + " " : "") +
                    "预设预览未能完整清理，请在 AE 中撤销本次操作。 (" + errorText(cleanupError) + ")");
            } finally {
                restorePreview("项目选择", function () {
                    restoreSelection(selection, project.selection || [], function (item) { return item.id; });
                });
                restorePreview("查看器焦点", function () {
                    if (focused && !viewer.active) return viewer.setActive();
                });
                restorePreview("原合成或素材视图", function () {
                    if (project.activeItem !== active) {
                        if (active instanceof CompItem || active instanceof FootageItem) {
                            var opened = active.openInViewer();
                            return opened !== null && opened !== false;
                        }
                        else if (typeof project.showWindow === "function") project.showWindow(true);
                    }
                });
                restorePreview("图层选择", function () {
                    if (active instanceof CompItem) restoreSelection(layers, active.selectedLayers, layerKey);
                });
                if (result && warnings.length) result.warnings = warnings;
            }
        }
    }

    function numeric(value, min, max, label) {
        if (!isFiniteNumber(value) || value < min || value > max) fail("invalid_request", label + "超出范围。");
        return value;
    }
    function transformProperty(layer, key) {
        var property = propertyAt(layer, ["ADBE Transform Group", key]);
        if (!property) fail("unsupported_layer", "「" + layer.name + "」没有可编辑的变换属性。");
        return property;
    }
    function objectEdit(edits, object, key, value, old) {
        if (old === undefined) old = object[key];
        if (old !== value) edits.push({apply: function () { object[key] = value; }, restore: function () { object[key] = old; }});
    }
    function staticEdit(edits, property, next, old) {
        edits.push({apply: function () { property.setValue(next); }, restore: function () { property.setValue(old); }});
    }
    function propertyEdit(edits, property, value, time, resolve, old) {
        if (property.expressionEnabled) fail("expression_enabled", "请先停用「" + property.name + "」上的表达式。");
        var keyed = property.numKeys > 0, index = keyed && keyAt(property, time);
        if (index) old = property.keyValue(index);
        else if (!keyed && old === undefined) old = property.value;
        if (!keyed && !resolve) return staticEdit(edits, property, value, old);
        function write(next, restoring) {
            var current = resolve ? resolve() : property;
            if (!keyed) current.setValue(next);
            else if (index) current.setValueAtKey(index, next);
            else if (!restoring) current.setValueAtTime(time, next);
            else {
                var added = keyAt(current, time);
                if (added) current.removeKey(added);
            }
        }
        edits.push({apply: function () { write(value, false); }, restore: function () { write(old, true); }});
    }

    function positionEdit(edits, layer, x, y, time) {
        var parent = layer.parent, delta = [x, y];
        if (parent) {
            var origin = parent.compPointToSource([0, 0]), point = parent.compPointToSource(delta);
            delta = [point[0] - origin[0], point[1] - origin[1]];
        }
        if (near(delta[0], 0) && near(delta[1], 0)) return;
        var position = transformProperty(layer, "ADBE Position"), old;
        if (position.dimensionsSeparated) {
            for (var i = 0; i < 2; i++) {
                if (near(delta[i], 0)) continue;
                var axis = position.getSeparationFollower(i);
                old = axis.value;
                propertyEdit(edits, axis, old + delta[i], time, null, old);
            }
        } else {
            old = position.value;
            var value = old.slice(0);
            value[0] += delta[0]; value[1] += delta[1];
            propertyEdit(edits, position, value, time, null, old);
        }
    }

    function layerRect(layer, time) {
        if (!(layer instanceof AVLayer) || !layer.sourcePointToComp || !layer.sourceRectAtTime)
            fail("unsupported_layer", "「" + layer.name + "」没有可对齐的画面边界。");
        for (var parent = layer; parent; parent = parent.parent)
            if (parent.threeDLayer) fail("unsupported_layer", "此操作需要二维图层及二维父级。");
        return layer.sourceRectAtTime(time, true);
    }
    function rectPoint(rect, x, y) { return [rect.left + rect.width * x, rect.top + rect.height * y]; }
    function moveAnchor(edits, layers, comp, args) {
        var x = numeric(args.x, 0, 1, "锚点横向位置"), y = numeric(args.y, 0, 1, "锚点纵向位置"), time = comp.time;
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i], target = rectPoint(layerRect(layer, time), x, y);
            var anchor = transformProperty(layer, "ADBE Anchor Point"), old = anchor.value;
            if (near(target[0], old[0]) && near(target[1], old[1])) continue;
            var before = layer.sourcePointToComp([old[0], old[1]]), after = layer.sourcePointToComp(target);
            positionEdit(edits, layer, after[0] - before[0], after[1] - before[1], time);
            propertyEdit(edits, anchor, target.concat(old.slice(2)), time, null, old);
        }
    }

    // 二维仿射变换保留矩形中心。只有边缘对齐、选区范围和等间隙分布需要计算四角。
    function arrangeLayers(edits, layers, comp, args) {
        var align = args.action === "align", distribute = args.action === "distribute", count = layers.length;
        if ((align || distribute) && args.axis !== "x" && args.axis !== "y") fail("invalid_request", "请选择对齐或分布方向。");
        var axis = args.axis === "y" ? 1 : 0, selection = align && args.target === "selection", gaps = distribute && args.spacing === "gaps";
        var edge = align && args.edge === "start" ? 0 : (align && args.edge === "end" ? 1 : 0.5);
        if (selection && count < 2) fail("missing_selection", "请至少选择两个图层进行选区对齐。");
        if (distribute && count < 3) fail("missing_selection", "请至少选择三个图层进行分布。");
        var rows = [], byIndex = {}, low = Infinity, high = -Infinity, occupied = 0, i, row;
        var width = comp.width, height = comp.height, time = comp.time;
        for (i = 0; i < count; i++) {
            var layer = layers[i], rect = layerRect(layer, time);
            row = {layer: layer, index: layer.index, delta: [0, 0], size: 0};
            if (selection || gaps || edge !== 0.5) {
                var first = Infinity, last = -Infinity;
                for (var j = 0; j < 4; j++) {
                    var p = layer.sourcePointToComp(rectPoint(rect, j % 2, j >> 1))[axis];
                    first = Math.min(first, p); last = Math.max(last, p);
                }
                low = Math.min(low, first); high = Math.max(high, last);
                row.size = last - first;
                row.point = first + row.size * edge;
                occupied += row.size;
            } else {
                var point = layer.sourcePointToComp(rectPoint(rect, 0.5, 0.5));
                if (!align && !distribute) row.delta = [width / 2 - point[0], height / 2 - point[1]];
                row.point = point[axis];
            }
            byIndex[row.index] = row;
            rows.push(row);
        }
        if (distribute) {
            rows.sort(function (a, b) { return a.point - b.point || a.index - b.index; });
            var head = rows[0], tail = rows[count - 1], distance = tail.point - head.point;
            if (gaps) distance += (head.size + tail.size) / 2 - occupied;
            var step = distance / (count - 1), cursor = head.point;
            for (i = 1; i < count - 1; i++) {
                cursor += step + (gaps ? (rows[i - 1].size + rows[i].size) / 2 : 0);
                rows[i].delta[axis] = cursor - rows[i].point;
            }
        } else if (align) {
            var target = selection ? low + (high - low) * edge : (axis ? height : width) * edge;
            for (i = 0; i < count; i++) rows[i].delta[axis] = target - rows[i].point;
        }
        for (i = 0; i < count; i++) {
            row = rows[i];
            var dx = row.delta[0], dy = row.delta[1];
            for (var parent = row.layer.parent; parent; parent = parent.parent) {
                var inherited = byIndex[parent.index];
                if (inherited) { dx -= inherited.delta[0]; dy -= inherited.delta[1]; break; }
            }
            if (dx || dy) positionEdit(edits, row.layer, dx, dy, time);
        }
    }

    function scaleLayers(edits, layers, comp, args) {
        var fit = args.action === "fitToComp", axis = args.action === "mirrorX" ? 0 : 1;
        var mode = args.fitMode === undefined ? "contain" : args.fitMode, i;
        if (fit && mode !== "contain" && mode !== "cover") fail("invalid_request", "请选择等比适应或填满画面。");
        var time = fit && comp.time, aspect = fit && comp.pixelAspect, width = fit && comp.width, height = fit && comp.height;
        for (i = 0; i < layers.length; i++) {
            var layer = layers[i], rect = fit && layerRect(layer, time);
            if (fit && !(rect.width > 0 && rect.height > 0)) fail("unsupported_layer", "「" + layer.name + "」没有可缩放的画面。");
            var scale = transformProperty(layer, "ADBE Scale");
            if (scale.expressionEnabled) fail("expression_enabled", "「" + layer.name + "」的缩放由表达式控制，请选择静态缩放图层。");
            if (scale.numKeys > 0) fail("animated_scale", "「" + layer.name + "」的缩放有关键帧，请选择静态缩放图层。");
            var old = scale.value, value = old.slice(0);
            if (fit) {
                var source = layer.source, ratio = (source && source.pixelAspect || aspect) / aspect;
                var x = width / (rect.width * ratio), y = height / rect.height, pct = (mode === "cover" ? Math.max(x, y) : Math.min(x, y)) * 100;
                value[0] = old[0] < 0 ? -pct : pct;
                value[1] = old[1] < 0 ? -pct : pct;
                if (near(value[0], old[0]) && near(value[1], old[1])) continue;
            } else {
                if (value[axis] === 0) continue;
                value[axis] = -value[axis];
            }
            staticEdit(edits, scale, value, old);
        }
        if (!fit) return;
        if (!edits.length) return arrangeLayers(edits, layers, comp, args);
        for (i = 0; i < layers.length; i++) {
            var position = transformProperty(layers[i], "ADBE Position");
            if (position.dimensionsSeparated ? position.getSeparationFollower(0).expressionEnabled ||
                    position.getSeparationFollower(1).expressionEnabled : position.expressionEnabled)
                fail("expression_enabled", "请先停用「" + layers[i].name + "」的位置表达式。");
        }
        // 先应用所有缩放，再读取父级和子级的实际位置。位置写入失败时一并回退缩放。
        return function () {
            var positions = [];
            arrangeLayers(positions, layers, comp, args);
            applyEdits(positions);
        };
    }

    function writeTrimBounds(layer, start, end) {
        if (start >= layer.outPoint) layer.outPoint = end;
        // Changing inPoint can reset outPoint to the end of the layer source.
        if (!near(start, layer.inPoint)) layer.inPoint = start;
        if (!near(end, layer.outPoint)) layer.outPoint = end;
    }
    function setTrimBounds(layer, start, end) {
        writeTrimBounds(layer, start, end);
        if (!near(start, layer.inPoint) || !near(end, layer.outPoint)) fail("invalid_range", "AE 无法设置「" + layer.name + "」的图层裁切区间。");
    }
    function setWorkAreaBounds(comp, start, duration) {
        if (start + comp.workAreaDuration > comp.duration) comp.workAreaDuration = duration;
        if (!near(start, comp.workAreaStart)) comp.workAreaStart = start;
        if (!near(duration, comp.workAreaDuration)) comp.workAreaDuration = duration;
        if (!near(start, comp.workAreaStart) || !near(duration, comp.workAreaDuration)) fail("invalid_range", "AE 无法设置合成工作区。");
    }
    function layerSpan(layers, comp) {
        var start = Infinity, end = -Infinity;
        for (var i = 0; i < layers.length; i++) {
            start = Math.min(start, layers[i].inPoint);
            end = Math.max(end, layers[i].outPoint);
        }
        return comp ? {start: Math.max(0, start), end: Math.min(comp.duration, end)} : {start: start, end: end};
    }
    function rangeEdit(edits, write, target, a, b, oldA, oldB) {
        edits.push({apply: function () { write(target, a, b); }, restore: function () { write(target, oldA, oldB); }});
    }
    function trimLayers(edits, layers, comp, args) {
        var frame = comp.frameDuration;
        if (args.action === "workAreaToLayers") {
            var span = layerSpan(layers, comp), oldStart = comp.workAreaStart, oldDuration = comp.workAreaDuration;
            var start = Math.min(comp.duration - frame, span.start), duration = Math.max(frame, span.end - start);
            if (!near(start, oldStart) || !near(duration, oldDuration)) rangeEdit(edits, setWorkAreaBounds, comp, start, duration, oldStart, oldDuration);
            return;
        }
        var time = comp.time, fromStart = args.action === "trimIn";
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i], left = layer.inPoint, right = layer.outPoint;
            if (near(time, fromStart ? left : right)) continue;
            var a = fromStart ? time : left, b = fromStart ? right : time;
            if (time < left || time > right || b - a + epsilon < frame) fail("invalid_range", "请把播放头放在「" + layer.name + "」的图层区间内，并至少保留一帧。");
            rangeEdit(edits, setTrimBounds, layer, a, b, left, right);
        }
    }

    function changeLayers(label, layers, comp, operation, rollback, transfersLayers) {
        var count = comp.numLayers, items = app.project.numItems;
        return undoGroup(label, function () {
            try { return operation() || {applied: layers.length}; } catch (error) {
                var restored = false;
                try { restored = rollback(count, items) && comp.numLayers === count && app.project.numItems === items; }
                catch (restoreError) { $.writeln(errorText(restoreError)); }
                // 原生预合成会把选中图层移到另一个合成，不能用原索引恢复选区。
                if (!transfersLayers || restored) {
                    try { restoreSelection(layers, comp.selectedLayers, function (layer) { return layer.index; }); }
                    catch (selectionError) { restored = false; $.writeln(errorText(selectionError)); }
                }
                if (!restored) fail("undo_required", "未能完整回退，请在 AE 中撤销本次操作。（原因：" + errorText(error) + "）");
                throw error;
            }
        });
    }

    function splitAtPlayhead(label, layers, comp) {
        var time = comp.time, frame = comp.frameDuration, bounds = [], copies = [];
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i], start = layer.inPoint, end = layer.outPoint;
            if (time - start + epsilon < frame || end - time + epsilon < frame)
                fail("invalid_range", "请把播放头放在「" + layer.name + "」的区间内部，且前后各至少保留一帧。");
            bounds.push({start: start, end: end});
        }
        return changeLayers(label, layers, comp, function () {
            for (var j = 0; j < layers.length; j++) {
                var original = layers[j], copy = original.duplicate();
                copies.push(copy);
                setTrimBounds(original, bounds[j].start, time);
                setTrimBounds(copy, time, bounds[j].end);
                copy.moveBefore(original);
                copy.selected = true;
                original.selected = false;
            }
        }, function () {
            var restored = removeCreated(copies);
            for (var k = copies.length - 1; k >= 0; k--) {
                try { setTrimBounds(layers[k], bounds[k].start, bounds[k].end); }
                catch (error) { restored = false; $.writeln(errorText(error)); }
            }
            return restored;
        });
    }

    function layerLabel(value) {
        if (!isFiniteNumber(value) || value < 0 || value > 16 || value % 1) fail("invalid_request", "图层颜色标签需为 0 到 16 的整数。");
        return value;
    }
    function layerToolName(args) { return typeof args.name === "string" ? args.name.replace(/^\s+|\s+$/g, "") : ""; }
    function layerSlots(layers) {
        var slots = {};
        for (var i = 0; i < layers.length; i++) slots[layers[i].index] = true;
        return slots;
    }
    function layerToolColor(value, fallback, label) {
        if (value === undefined) return fallback;
        if (!isArray(value) || value.length !== 3) fail("invalid_request", label + "需要三个颜色通道。");
        for (var i = 0; i < 3; i++) numeric(value[i], 0, 1, label + "通道");
        return value;
    }

    function styleNewText(layer, size, color, time) {
        var property = textDocument(layer), doc = property && property.value;
        if (!doc) fail("unsupported_layer", time === undefined ? "AE 无法创建预设示例文字。" : "AE 无法创建文字。");
        doc.justification = ParagraphJustification.CENTER_JUSTIFY;
        doc.applyFill = true;
        doc.fillColor = color;
        doc.fontSize = size;
        property.setValue(doc);
        if (time === undefined) return;
        var rect = layer.sourceRectAtTime(time, false);
        if (rect.width > 0 && rect.height > 0) transformProperty(layer, "ADBE Anchor Point").setValue(rectPoint(rect, 0.5, 0.5));
    }

    function buildNewShape(layer, comp, ellipse, color, dimensions) {
        var vectors = layer.property("ADBE Root Vectors Group"), kind = ellipse ? "Ellipse" : "Rect";
        var shape = vectors && vectors.addProperty("ADBE Vector Shape - " + kind), size = shape && shape.property("ADBE Vector " + kind + " Size");
        if (!size) fail("unsupported_layer", dimensions ? "AE 无法创建预设示例矩形。" : "AE 无法创建形状。");
        var diameter = ellipse && Math.round(comp.height * 0.32);
        size.setValue(dimensions || (ellipse ? [diameter, diameter] : [Math.round(comp.width * 0.28), Math.round(comp.height * 0.28)]));
        var radius = !ellipse && !dimensions && shape.property("ADBE Vector Rect Roundness");
        if (radius) radius.setValue(16);
        var fill = vectors.addProperty("ADBE Vector Graphic - Fill"), paint = fill && fill.property("ADBE Vector Fill Color");
        if (!paint) fail("unsupported_layer", dimensions ? "AE 无法填充预设示例矩形。" : "AE 无法填充形状。");
        paint.setValue(color);
    }

    var createLayerTools = {
        createNull: {name: "空对象", label: 1, source: true}, createAdjustment: {name: "调整图层", label: 5, source: true},
        createSolid: {name: "纯色图层", label: 3, source: true}, createText: {name: "文本图层", label: 2},
        createShape: {name: "形状图层", label: 9}, createCamera: {name: "摄像机", label: 11}
    };
    function createToolLayer(args, tool) {
        var timelineLabel = args.label === undefined ? tool.label : layerLabel(args.label);
        var project = app.project, comp = project && project.activeItem;
        if (!(comp instanceof CompItem)) fail("missing_selection", "请先打开一个合成。");
        if (args.selection !== undefined && capturedComp(project, args.selection) !== comp) stale();
        var selected = comp.selectedLayers, match = args.matchSelection !== false && selected.length > 0;
        var span = match && layerSpan(selected, comp), center = [comp.width / 2, comp.height / 2], time = comp.time;
        if (!span || span.end - span.start < comp.frameDuration - epsilon) span = {start: 0, end: comp.duration};
        var action = args.action, shape = action === "createShape", ellipse = shape && args.shapeKind === "ellipse";
        var name = layerToolName(args) || (ellipse ? "圆形图层" : tool.name), children = [], color, text, layer;
        var top = match && timelineOrder(selected)[0];
        if (action === "createNull" && args.parentSelected === true && selected.length) {
            var slots = layerSlots(selected), x = 0, y = 0;
            for (var i = 0; i < selected.length; i++) {
                var child = selected[i], parent = child.parent, point = center;
                if (parent && slots[parent.index]) continue;
                if (child.locked) fail("locked_layer", "请解锁「" + child.name + "」后重试。");
                children.push(child);
                try { point = child.sourcePointToComp(rectPoint(layerRect(child, time), 0.5, 0.5)); } catch (error) {
                    if (error.code !== "unsupported_layer") throw error;
                    $.writeln("空对象按合成中心计算「" + child.name + "」的位置：" + errorText(error));
                }
                x += point[0]; y += point[1];
            }
            if (children.length) center = [x / children.length, y / children.length];
        } else if (action === "createSolid") color = layerToolColor(args.color, [0, 0, 0], "纯色颜色");
        else if (action === "createText") {
            text = args.text === undefined ? "新建文本" : args.text;
            if (typeof text !== "string") fail("invalid_request", "请输入要新建的文本。");
        } else if (shape) {
            if (args.shapeKind !== undefined && args.shapeKind !== "rect" && !ellipse) fail("invalid_request", "请选择矩形或圆形。");
            color = layerToolColor(args.color, [0.58, 0.46, 0.96], "形状填充颜色");
        }
        var existing = tool.source && projectItems(project), stack = comp.layers;
        return changeLayers("AeLocalizer 新建" + tool.name, selected, comp, function () {
            if (action === "createCamera") layer = stack.addCamera(name, center);
            else if (action === "createAdjustment" || action === "createSolid") {
                layer = stack.addSolid(color || [1, 1, 1], name, comp.width, comp.height, comp.pixelAspect, comp.duration);
                if (!color) layer.adjustmentLayer = true;
            } else {
                if (action === "createText") {
                    layer = stack.addText(text);
                    styleNewText(layer, Math.max(24, Math.round(comp.height * 0.06)), [1, 1, 1], time);
                } else {
                    layer = shape ? stack.addShape() : stack.addNull(comp.duration);
                    layer.name = name;
                    if (shape) buildNewShape(layer, comp, ellipse, color);
                }
                transformProperty(layer, "ADBE Position").setValue(center);
            }
            layer.label = timelineLabel;
            if (match) layer.moveBefore(top);
            else if (layer.index > 1) layer.moveToBeginning();
            setTrimBounds(layer, span.start, span.end);
            var edits = [];
            for (var j = 0; j < children.length; j++) objectEdit(edits, children[j], "parent", layer);
            applyEdits(edits);
            return action === "createNull" ? {applied: 1, parented: edits.length} : {applied: 1};
        }, function (count, items) {
            if (layer) layer.remove();
            if (!existing || comp.numLayers !== count || project.numItems === items) return true;
            // Solids and nulls can also create a folder. Remove their footage before the folder.
            var added = projectItems(project, existing), footage = [], folders = [];
            for (var k = 0; k < added.length; k++) (added[k] instanceof FootageItem ? footage : folders).push(added[k]);
            return removeCreated(folders.concat(footage));
        });
    }

    function reverseLayerOrder(edits, layers, comp) {
        if (layers.length < 2) fail("missing_selection", "请至少选择两个图层进行倒序排列。");
        var count = comp.numLayers, slots = [], below = [];
        // Only gaps need an unselected reference. An adjacent slot already holds its final layer.
        for (var i = layers.length - 1; i >= 0; i--) {
            slots[i] = layers[i].index;
            if (slots[i] < count && slots[i] + 1 !== slots[i + 1]) below[i] = comp.layer(slots[i] + 1);
        }
        function place(order, restoring) {
            for (var j = order.length - 1; j >= 0; j--) {
                var layer = order[j], next = below[j] || order[j + 1];
                try {
                    if (!next && layer.index !== count) layer.moveToEnd();
                    if (next && layer.index + 1 !== next.index) layer.moveBefore(next);
                } catch (error) {
                    if (!restoring) throw error;
                    $.writeln(errorText(error));
                }
            }
            for (var k = 0; k < order.length; k++)
                if (order[k].index !== slots[k]) fail("invalid_range", "AE 无法将图层移至目标槽位。");
        }
        edits.push({apply: function () { place(layers.slice(0).reverse(), false); }, restore: function () { place(layers, true); }});
    }

    function trimPrecomp(precomp, layer, start, end) {
        var previous = precomp.duration, workStart = precomp.workAreaStart, workDuration = precomp.workAreaDuration;
        var hasWorkArea = typeof workStart === "number" && typeof workDuration === "number";
        var span = end - start, count = precomp.numLayers, timings = [], i;
        for (i = 0; i <= count; i++) {
            var current = i ? precomp.layer(i) : layer;
            timings.push({layer: current, start: current.startTime, left: current.inPoint, right: current.outPoint});
        }
        try {
            precomp.duration = span;
            if (start) for (i = 1; i <= count; i++) timings[i].layer.startTime = timings[i].start - start;
            layer.startTime = start;
            setTrimBounds(layer, start, end);
            if (hasWorkArea) {
                var afterStart = precomp.workAreaStart, afterDuration = precomp.workAreaDuration;
                try { setWorkAreaBounds(precomp, 0, span); } catch (error) {
                    $.writeln("预合成工作区只读，保留原工作区范围：" + errorText(error));
                    setWorkAreaBounds(precomp, afterStart, afterDuration);
                }
            }
        } catch (error) {
            var errors = [];
            try { precomp.duration = previous; } catch (eDur) { errors.push("duration: " + eDur); }
            for (i = count; i >= 0; i--) {
                var t = timings[i];
                try {
                    if (!near(t.start, t.layer.startTime)) t.layer.startTime = t.start;
                    setTrimBounds(t.layer, t.left, t.right);
                } catch (e) { errors.push("layer[" + i + "]: " + e); }
            }
            try { if (hasWorkArea) setWorkAreaBounds(precomp, workStart, workDuration); } catch (eWa) { errors.push("workArea: " + eWa); }
            if (errors.length) fail("precompose_rollback_failed", errorText(error) + "；回滚恢复同时失败: " + errors.join("; "));
            throw error;
        }
    }

    function precomposeLayers(label, layers, comp, args) {
        var name = layerToolName(args) || (layers.length === 1 ? layers[0].name : comp.name) + " 预合成";
        var span = layerSpan(layers, comp), indices = [], precomp;
        var trim = args.trimToSelection !== false && span.end - span.start >= comp.frameDuration - epsilon;
        for (var i = 0; i < layers.length; i++) {
            if (trim && Math.abs(layers[i].startTime - span.start) > 10800) fail("invalid_range", "预合成内的图层起始时间超出 AE 范围。");
            indices.push(layers[i].index);
        }
        return changeLayers(label, layers, comp, function () {
            precomp = comp.layers.precompose(indices, name, true);
            if (!precomp) fail("host_error", "AE 未返回新建的预合成。");
            if (!trim) return;
            var count = comp.numLayers, layer = indices[0] <= count && comp.layer(indices[0]);
            for (var j = 1; j <= count && (!layer || layer.source !== precomp); j++) layer = comp.layer(j);
            if (!layer || layer.source !== precomp) fail("host_error", "未找到新建的预合成图层。");
            trimPrecomp(precomp, layer, span.start, span.end);
        }, function (count, items) {
            // Native precompose transfers the original layers. Copying back would change their IDs.
            if (precomp || comp.numLayers !== count || app.project.numItems !== items) return false;
            for (var j = 0; j < indices.length; j++) if (comp.layer(indices[j]) !== layers[j]) return false;
            return true;
        }, true);
    }

    function moveLayers(edits, layers, comp, args) {
        var move = args.action === "moveInToPlayhead", sequence = args.action === "sequenceLayers";
        var name = move ? "移动" : (sequence ? "顺序排布" : "错帧"), cursor, step, delta;
        if (move) {
            delta = comp.time - layerSpan(layers).start;
            if (near(delta, 0)) return;
        } else {
            if (layers.length < 2) fail("missing_selection", "请至少选择两个图层进行" + name + "。");
            if (sequence ? args.reverse === true : args.reverse) layers.reverse();
            var frames = sequence ? (args.overlapFrames === undefined ? 0 : args.overlapFrames) : args.frames;
            step = Math.round(numeric(frames, -10000, 10000, sequence ? "重叠帧数" : "图层间隔")) * comp.frameDuration;
            cursor = sequence ? layers[0].outPoint - step : layers[0].inPoint;
        }
        for (var i = move ? 0 : 1; i < layers.length; i++) {
            var layer = layers[i], old = layer.startTime;
            if (!move) delta = (sequence ? cursor : cursor + i * step) - layer.inPoint;
            var next = old + delta;
            if (Math.abs(next) > 10800) fail("invalid_range", name + "后的图层起始时间超出 AE 范围。");
            objectEdit(edits, layer, "startTime", next, old);
            if (sequence) cursor = layer.outPoint + delta - step;
        }
    }

    function setLayerField(edits, layers, comp, args) {
        var label = args.action === "setLabel", target = label ? layerLabel(args.label) : null, count = layers.length;
        if (args.action === "parentToLast") {
            if (count < 2) fail("missing_selection", "请至少选择两个图层，最后选中的图层将作为父级。");
            target = layers[--count];
            var slots = layerSlots(layers);
            for (var parent = target.parent; parent; parent = parent.parent)
                if (slots[parent.index]) fail("invalid_request", "目标父级已是所选子层的后代，无法循环绑定。");
        }
        for (var i = 0; i < count; i++) objectEdit(edits, layers[i], label ? "label" : "parent", target);
    }

    function renameLayers(edits, layers, comp, args) {
        if (typeof args.pattern !== "string" || !/\S/.test(args.pattern)) fail("invalid_request", "请输入名称模板。");
        var start = Math.round(numeric(args.start === undefined ? 1 : args.start, 0, 999999, "起始序号"));
        var digits = Math.round(numeric(args.digits === undefined ? 2 : args.digits, 1, 6, "序号位数"));
        function token(_, key) { return key === "name" ? name : number; }
        for (var i = 0; i < layers.length; i++) {
            var name = layers[i].name, number = String(start + i);
            while (number.length < digits) number = "0" + number;
            objectEdit(edits, layers[i], "name", args.pattern.replace(/\{(name|n)\}/g, token), name);
        }
    }

    function timelineOrder(layers) {
        var sorted = [], i;
        for (i = 0; i < layers.length; i++) sorted.push({layer: layers[i], index: layers[i].index});
        sorted.sort(function (a, b) { return a.index - b.index; });
        for (i = 0; i < sorted.length; i++) sorted[i] = sorted[i].layer;
        return sorted;
    }
    var layerTools = {
        rename: {name: "批量改名", timeline: true, edit: renameLayers}, align: {name: "对齐图层", edit: arrangeLayers},
        distribute: {name: "分布图层", edit: arrangeLayers}, centerInComp: {name: "居中合成", edit: arrangeLayers},
        anchor: {name: "定位锚点", edit: moveAnchor}, fitToComp: {name: "适应画面", edit: scaleLayers},
        mirrorX: {name: "水平镜像", edit: scaleLayers, exact: true}, mirrorY: {name: "垂直镜像", edit: scaleLayers, exact: true},
        trimIn: {name: "裁切入点", edit: trimLayers, exact: true}, trimOut: {name: "裁切出点", edit: trimLayers, exact: true},
        workAreaToLayers: {name: "适配工作区", edit: trimLayers}, reverseOrder: {name: "倒序排列", timeline: true, edit: reverseLayerOrder},
        parentToLast: {name: "绑定父级", edit: setLayerField, exact: true}, unparent: {name: "解绑父级", edit: setLayerField, exact: true},
        setLabel: {name: "设置图层颜色", edit: setLayerField, exact: true}, moveInToPlayhead: {name: "移至播放头", edit: moveLayers, exact: true},
        stagger: {name: "图层错帧", timeline: true, edit: moveLayers}, sequenceLayers: {name: "顺序排布", timeline: true, edit: moveLayers},
        splitAtPlayhead: {name: "播放头切分", timeline: true, run: splitAtPlayhead}, precompose: {name: "紧凑预合成", timeline: true, run: precomposeLayers}
    };

    function applyLayerTool(args) {
        var action = args.action;
        if (typeof action === "string" && owns(createLayerTools, action)) return createToolLayer(args, createLayerTools[action]);
        var picked = selectedLayers(args.selection, true), comp = picked.comp;
        if (typeof action !== "string" || !owns(layerTools, action)) fail("invalid_request", "未知的图层操作。");
        var tool = layerTools[action], label = "AeLocalizer " + tool.name, edits = [];
        var layers = tool.timeline ? timelineOrder(picked.layers) : picked.layers;
        if (tool.run) return tool.run(label, layers, comp, args);
        var after = tool.edit(edits, layers, comp, args);
        performEdits(label, edits, after);
        return {applied: tool.exact || !edits.length ? edits.length : layers.length};
    }

    var toolStates = {};
    // 同一属性可能同时出现在合成和图层选区。先排除同一引用，再按完整路径识别新包装对象。
    function toolProperties(snapshot, curve, track, resolve) {
        var project = app.project, comp = project.activeItem, expression = !snapshot && !curve;
        if (snapshot && (!snapshot.composition || !comp || snapshot.composition.id !== comp.id)) stale();
        if (!(comp instanceof CompItem)) fail("missing_selection", curve ?
            "请在 AE 时间线切到合成标签并选择关键帧。" : "请在 AE 时间线切到合成标签并选择属性。");
        var ids = [], layers = snapshot ? selectedLayers(snapshot, false, ids).layers : comp.selectedLayers;
        var state = {comp: comp, project: snapshot ? snapshot.project : projectInfo(project), snapshot: snapshot, targets: []};
        var seen = {}, fromComp = {};
        function append(property, owner, ownerId) {
            if (property.propertyType !== PropertyType.PROPERTY) return;
            var index = property.propertyIndex, prior = fromComp[index], i;
            if (owner && prior) for (i = 0; i < prior.length; i++) if (prior[i] === property) return;
            var depth = property.propertyDepth;
            if (!owner) {
                owner = property.propertyGroup(depth);
                if (!owner) return;
                ownerId = layerKey(owner);
                if (!prior) prior = fromComp[index] = [];
                prior.push(property);
            }
            var path = [], address = resolve && [], p = property;
            for (i = 0; p && i < depth; i++) {
                var parent = p.parentProperty, name = String(p.matchName), slot = i ? p.propertyIndex : index;
                path.push(name + ":" + slot);
                if (address) address.push(parent && parent.propertyType === PropertyType.INDEXED_GROUP ? slot : name);
                p = parent;
            }
            var id = ownerId + "/" + path.join("/");
            if (!snapshot && seen[id]) return;
            seen[id] = true;
            var keys = (property.selectedKeys || []).slice(0);
            if (curve && !keys.length) return;
            keys.sort(function (a, b) { return a - b; });
            var type = property.propertyValueType, types = PropertyValueType;
            var signed = type === types.OneD || type === types.TwoD || type === types.ThreeD;
            var numericValue = signed || type === types.TwoD_SPATIAL || type === types.ThreeD_SPATIAL;
            var express = !curve && property.canSetExpression, code = (snapshot || express) && property.expression;
            var info = {id: id, layer: String(owner.name), name: String(property.name), keys: keys, locked: !!owner.locked,
                canEase: !!(!expression && keys.length && (numericValue || type === types.COLOR) &&
                    property.isInterpolationTypeValid(KeyframeInterpolationType.BEZIER)),
                signedEase: signed, canExpress: !!express, hasExpression: !!code};
            var target = {property: property, layer: owner, layerId: ownerId, info: info, type: type, numeric: numericValue, code: code};
            if (address) target.address = address.reverse();
            if (track || info.canEase) planKeys(target, track);
            state.targets.push(target);
        }
        var selected = !snapshot && comp.selectedProperties;
        for (var i = 0; selected && i < selected.length; i++) append(selected[i]);
        for (var j = 0; j < layers.length; j++) {
            var layer = layers[j], properties = layer.selectedProperties;
            if (!snapshot && (track || (properties && properties.length))) ids[j] = layerKey(layer);
            for (var k = 0; properties && k < properties.length; k++) append(properties[k], layer, ids[j]);
        }
        if (track) state.key = selectionKey(state.project.sessionId, comp, ids);
        return state;
    }

    // 相邻手柄共用端点。时间只读一次，值在实际取样或写入缓动时才读取。
    function planKeys(target, track) {
        var p = target.property, keys = target.info.keys, points = {}, count = target.info.canEase && p.numKeys;
        var times = target.times = [], signature = target.intervals = [], edits = target.edits = [];
        function point(key) { return points[key] || (points[key] = {key: key, time: p.keyTime(key)}); }
        function interval(side, left) {
            var a = point(left), b = point(left + 1);
            if (track) signature.push(side, left, left + 1, a.time, b.time);
            return {left: a, right: b};
        }
        var single = keys.length === 1;
        for (var i = 0; i < keys.length; i++) {
            var key = keys[i];
            if (track) times.push(point(key).time);
            if (count < 2) continue;
            var outgoing = (single ? key < count : keys[i + 1] === key + 1) ? interval("out", key) : null;
            var incoming = (single ? key > 1 : keys[i - 1] === key - 1) ? interval("in", key - 1) : null;
            if (outgoing || incoming) edits.push({key: key, incoming: incoming, outgoing: outgoing});
        }
    }

    function spatial(target) {
        if (target.spatial === undefined) target.spatial = !!target.property.isSpatial;
        return target.spatial;
    }
    function keySpeed(target, interval, dimension, dimensions) {
        var a = interval.left, b = interval.right, property = target.property;
        if (a.value === undefined) a.value = property.keyValue(a.key);
        if (b.value === undefined) b.value = property.keyValue(b.key);
        var first = a.value, last = b.value, time = b.time - a.time;
        if (typeof first === "number") return (last - first) / time;
        if (!isArray(first)) return 0;
        // 二维缩放仍可能有三个缓动分量。
        if (dimensions > 1 && !spatial(target)) return dimension < first.length ? (last[dimension] - first[dimension]) / time : 0;
        var square = 0;
        for (var i = 0; i < first.length; i++) square += (last[i] - first[i]) * (last[i] - first[i]);
        return Math.sqrt(square) / time;
    }
    function curveRate(target, interval, dimensions, axisCount) {
        var axis = 0, speed = keySpeed(target, interval, axis, dimensions);
        while (!speed && axis + 1 < axisCount) speed = keySpeed(target, interval, ++axis, dimensions);
        return {axis: axis, speed: speed};
    }
    function readCurve(result, target, edit, mode) {
        // 已排序的第一个可调关键帧只在单选中间帧时同时具有两个区间。
        var p = target.property, both = edit.incoming && edit.outgoing, first = edit.outgoing || edit.incoming;
        var out = both && mode === "in" ? edit.incoming : first, inward = both && mode !== "out" ? edit.incoming : first;
        var left = out.left.key, right = inward.right.key, outgoing = p.keyOutTemporalEase(left), incoming = p.keyInTemporalEase(right);
        var axes = out === inward ? Math.min(outgoing.length, incoming.length) : outgoing.length;
        var outRate = curveRate(target, out, outgoing.length, axes), inRate = out === inward ? outRate : curveRate(target, inward, incoming.length, incoming.length);
        var outHandle = outgoing[outRate.axis], inHandle = incoming[inRate.axis], bezier = KeyframeInterpolationType.BEZIER;
        var outType = p.keyOutInterpolationType(left), inType = p.keyInInterpolationType(right), hold = KeyframeInterpolationType.HOLD;
        var x1 = outType === bezier ? outHandle.influence / 100 : 1 / 3, x2 = inType === bezier ? 1 - inHandle.influence / 100 : 2 / 3;
        result.curve = {x1: x1, y1: outType === bezier && outRate.speed ? outHandle.speed / outRate.speed * x1 : x1,
            x2: x2, y2: inType === bezier && inRate.speed ? 1 - inHandle.speed / inRate.speed * (1 - x2) : x2};
        result.projected = outgoing.length > 1 || !target.info.signedEase || !outRate.speed || !inRate.speed ||
            outType === hold || inType === hold || !!both || target.edits.length > 2;
    }

    function sameItem(a, b) { return valid(a) && (a === b || (valid(b) && a.id !== undefined && a.id === b.id)); }
    function samePropertyRef(a, b) {
        if (!valid(a)) return false;
        if (a === b) return true;
        // AE 每次查询 selectedProperties 都可能返回新的属性包装对象。
        return valid(b) && a.matchName === b.matchName && a.propertyIndex === b.propertyIndex &&
            a.propertyDepth === b.propertyDepth && a.name === b.name &&
            (a.numKeys === undefined || b.numKeys === undefined || a.numKeys === b.numKeys);
    }

    function sameSamples(a, b) {
        if (a.length !== b.length) return false;
        for (var i = 0; i < a.length; i++)
            if (a[i] !== b[i] && !(typeof a[i] === "number" && typeof b[i] === "number" && near(a[i], b[i]))) return false;
        return true;
    }
    function sameToolSelection(previous, current) {
        if (!previous || previous.key !== current.key || !sameItem(previous.comp, current.comp) ||
            previous.targets.length !== current.targets.length) return false;
        for (var i = 0; i < previous.targets.length; i++) {
            var a = previous.targets[i], b = current.targets[i];
            if (a.info.id !== b.info.id || !samePropertyRef(a.property, b.property) || !sameItem(a.layer, b.layer) ||
                !sameSamples(a.info.keys, b.info.keys) || !sameSamples(a.times, b.times) || !sameSamples(a.intervals, b.intervals)) return false;
        }
        return true;
    }

    function toolSelection(args) {
        var scope = args.scope === "curve" || args.scope === "expression" ? args.scope : "all", curve = scope === "curve";
        var snapshot = scope === "all" ? args.selection || selection({}) : null;
        var state = toolProperties(snapshot, curve, true), previous = toolStates[scope];
        state.token = !snapshot && sameToolSelection(previous, state) ? previous.token : "tool:" + nextGeneration("toolGeneration");
        var result = {token: state.token, properties: [], curve: null, projected: false};
        if (curve) { result.project = state.project; result.composition = compInfo(state.comp); }
        for (var i = 0; i < state.targets.length; i++) {
            var target = state.targets[i], info = target.info, edits = target.edits;
            result.properties.push(info);
            if (curve) { info.times = target.times; info.intervals = target.intervals; }
            if (scope === "expression" && args.includeExpression && state.targets.length === 1 && info.canExpress)
                result.expression = String(target.code || "");
            if (args.includeCurve !== false && edits.length) {
                if (result.curve) result.projected = true;
                else readCurve(result, target, edits[0], args.mode);
            }
            target.edits = target.code = null;
        }
        toolStates[scope] = state;
        return result;
    }

    function toolWriteTargets(args, curve) {
        var resolve = !curve && args.bindSliders === true;
        if (args.token === undefined && args.applyToCurrent === true) return toolProperties(null, curve, false, resolve).targets;
        var state = curve ? toolStates.curve : toolStates.expression;
        if (!state || args.token !== state.token) state = toolStates.all;
        if (!state || args.token !== state.token) stale();
        try {
            var current = toolProperties(state.snapshot, curve && !state.snapshot, true, resolve);
            if (!sameToolSelection(state, current)) stale();
            return current.targets;
        } catch (error) { stale(); }
    }

    function utf8Length(text) {
        var bytes = 0;
        for (var i = 0; i < text.length; i++) {
            var unit = text.charCodeAt(i), next = text.charCodeAt(i + 1);
            if (unit >= 0xd800 && unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i++; }
            else bytes += unit < 0x80 ? 1 : (unit < 0x800 ? 2 : 3);
        }
        return bytes;
    }

    function bounceCode(amp, freq, decay, inertial) {
        return "var a = " + amp + ", f = " + freq + ", d = " + decay + ";\n" +
            "var k = numKeys ? nearestKey(time).index : 0;\nif (k && key(k).time > time) k--;\n" +
            "var t = k ? time - key(k).time : 0;\nvar w = f * Math.PI * 2;\n" +
            "var result = value;\nif (k && t > 0 && w > 0) {\n" +
            "  var v = velocityAtTime(key(k).time - thisComp.frameDuration / 100);\n" +
            "  result = add(value, mul(v, a * Math.sin(w * t) * Math.exp(-d * t)" + (inertial ? "" : " / w") + "));\n}\nresult;";
    }

    // 每项控件依次给出参数名、界面名称、默认值、下限和上限。未给默认值的参数必须由面板传入。
    var expressions = {
        loop: {numeric: true, keys: 2},
        wiggle: {numeric: true, label: "随机抖动", controls: [["frequency", "频率", undefined, 0, 100], ["amplitude", "振幅", undefined, 0, 100000]]},
        bounce: {numeric: true, keys: 1, label: "弹性回弹", controls: [
            ["amplitude", "振幅", undefined, 0, 10], ["frequency", "频率", undefined, 0, 100], ["decay", "衰减", undefined, 0, 100]]},
        inertialBounce: {numeric: true, label: "惯性回弹", controls: [
            ["amp", "振幅", 0.06, 0, Infinity], ["freq", "频率", 2, 0, Infinity], ["decay", "衰减", 4, 0, Infinity]]},
        typewriter: {label: "打字机", controls: [["cps", "每秒字数", 12, 0, Infinity]]},
        counter: {label: "数值计数", controls: [["from", "起始值", 0, -Infinity, Infinity], ["to", "结束值", 100, -Infinity, Infinity],
            ["duration", "时长", 2, epsilon, Infinity], ["decimals", "小数位", 0, 0, 20]]},
        posterize: {label: "定格帧率", controls: [["fps", "帧率", 12, 0, Infinity]]},
        timeDrive: {numeric: true, label: "时间驱动", controls: [["speed", "速度", 90, -Infinity, Infinity]]},
        custom: {}
    };

    function expressionBuilder(args) {
        function option(key, fallback) {
            var value = args[key] === undefined ? fallback : args[key];
            if (typeof value !== typeof fallback) fail("invalid_request", "表达式预设参数无效。");
            return value;
        }
        switch (args.preset) {
        case "loop":
            var mode = args.mode || "cycle";
            if (mode !== "cycle" && mode !== "pingpong" && mode !== "offset" && mode !== "continue") fail("invalid_request", "未知的循环方式。");
            return function () { return "loopOut(\"" + mode + "\")"; };
        case "wiggle": return function (v) { return "wiggle(" + v.frequency + ", " + v.amplitude + ")"; };
        case "bounce": return function (v) { return bounceCode(v.amplitude, v.frequency, v.decay, false); };
        case "inertialBounce": return function (v) { return bounceCode(v.amp, v.freq, v.decay, true); };
        case "posterize": return function (v) { return "posterizeTime(Math.max(0, " + v.fps + "));\nvalue;"; };
        case "timeDrive": return function (v) { return "add(value, (time - inPoint) * " + v.speed + ");"; };
        case "typewriter":
            var cursor = encode(option("cursor", "|")), blink = option("blink", true);
            return function (v) {
                return "var t = Math.max(0, time - inPoint);\n" +
                    "var chars = String(value).match(/[\\ud800-\\udbff][\\udc00-\\udfff]|[\\s\\S]/g) || [];\n" +
                    "var n = Math.floor(t * Math.max(0, " + v.cps + "));\n" +
                    "chars.slice(0, n).join(\"\") + " + (blink ? "(Math.floor(t * 2) % 2 === 0 ? " + cursor + " : \"\")" : cursor) + ";";
            };
        case "counter":
            if (args.decimals !== undefined && args.decimals % 1) fail("invalid_request", "小数位必须为整数。");
            var commas = option("commas", false), prefix = option("prefix", ""), suffix = option("suffix", "");
            return function (v, text) {
                var code = "var p = Math.max(0, Math.min(1, (time - inPoint) / Math.max(0.000001, " + v.duration + ")));\n" +
                    "var n = (" + v.from + ") * (1 - p) + (" + v.to + ") * p;\n" +
                    "var digits = Math.max(0, Math.min(20, Math.round(" + v.decimals + ")));\n" +
                    "var result = n.toFixed(digits);\n";
                if (!text) return code + "Number(result);";
                if (commas) code += "var parts = result.split(\".\");\n" +
                    "parts[0] = parts[0].replace(/\\B(?=(\\d{3})+(?!\\d))/g, \",\");\nresult = parts.join(\".\");\n";
                return code + encode(prefix) + " + result + " + encode(suffix) + ";";
            };
        case "custom":
            if (typeof args.code !== "string" || !/\S/.test(args.code) || utf8Length(args.code) > 16384)
                fail("invalid_expression", "请输入非空表达式，最多 16384 字节。");
            return function () { return args.code; };
        }
    }

    // 只替换明确标出的控件引用，表达式由 AE 目标属性求值。
    var controlTypes = {slider: "ADBE Slider Control", angle: "ADBE Angle Control", checkbox: "ADBE Checkbox Control"};
    function pseudoEffectPreset(args) {
        function nameOf(value) {
            if (typeof value !== "string" || !/\S/.test(value) || value.length > 40 || /[{}\x00-\x1f]/.test(value))
                fail("invalid_expression", "效果和控件名称须为 1–40 个字符，不能含大括号或换行。");
            return value;
        }
        var title = nameOf(args.effectName), controls = [], known = {};
        if (args.bindSliders !== true || typeof args.code !== "string" || utf8Length(args.code) > 16384 ||
            !isArray(args.controls) || !args.controls.length || args.controls.length > 32)
            fail("invalid_expression", "请提供不超过 16384 字节的表达式和 1–32 个控件。");
        for (var i = 0; i < args.controls.length; i++) {
            var row = args.controls[i], name = nameOf(row && row.name), key = "$" + name;
            var match = typeof row.kind === "string" && owns(controlTypes, row.kind) && controlTypes[row.kind];
            if (known[key] || !match || !isFiniteNumber(row.value) ||
                (row.kind === "checkbox" && row.value !== 0 && row.value !== 1) ||
                args.code.indexOf("{{" + name + "}}") < 0) fail("invalid_expression", "请核对控件「" + name + "」及其引用。");
            known[key] = true;
            controls.push({key: key, name: title + " · " + name, value: row.value, match: match});
        }
        function build(values) {
            var code = args.code.replace(/\{\{([^{}]+)\}\}/g, function (_, name) {
                if (!known["$" + name]) fail("invalid_expression", "找不到控件「" + name + "」。");
                return values["$" + name];
            });
            if (utf8Length(code) > 16384) fail("invalid_expression", "展开控件后表达式超过 16384 字节。");
            return code;
        }
        return {controls: controls, build: build};
    }

    function sliderReferences(layer, controls, edits, receipt) {
        var effects = layer.property("ADBE Effect Parade"), values = {}, reserved = {};
        if (!effects) fail("unsupported_layer", "「" + layer.name + "」不支持表达式控件。");
        function bind(control) {
            var match = control.match || "ADBE Slider Control", parameter = match + "-0001", name = control.name;
            var effect = effects.property(name), suffix = 2;
            // 自定义效果每次创建独立控件，避免改动同名效果或其他表达式的输入。
            while (reserved["$" + name] || (effect && (control.match || effect.matchName !== match))) {
                name = control.name + " " + suffix++;
                effect = effects.property(name);
            }
            reserved["$" + name] = true;
            if (effect) {
                var index = effect.propertyIndex, property = effect.property(parameter);
                propertyEdit(edits, property, control.value, layer.containingComp.time, function () {
                    return layer.property("ADBE Effect Parade").property(index).property(parameter);
                });
            } else {
                if (!effects.canAddProperty(match)) fail("unsupported_layer", "「" + layer.name + "」不支持控件「" + name + "」。");
                var created = [];
                edits.push({
                    apply: function () {
                        var slider = addEffect(layer, layer.property("ADBE Effect Parade"), match, created);
                        slider.name = name;
                        if (slider.name !== name) fail("invalid_expression", "AE 无法使用控件名称「" + name + "」。");
                        slider.property(parameter).setValue(control.value);
                        receipt[control.match ? "controlsCreated" : "slidersCreated"]++;
                    },
                    restore: function () { if (created.length) removeEffect(created[0]); }
                });
            }
            return "effect(" + encode(name) + ")(\"" + parameter + "\")";
        }
        for (var i = 0; i < controls.length; i++) values[controls[i].key] = bind(controls[i]);
        return values;
    }

    function applyExpression(args) {
        var name = args.preset, pseudo = name === "pseudo", bind = args.bindSliders;
        if (pseudo && !args.token) stale();
        var targets = toolWriteTargets(args, false), edits = [], sliders = [], bindings = {}, literals = {};
        if (!pseudo && (typeof name !== "string" || !owns(expressions, name))) fail("invalid_request", "未知的表达式预设。");
        if (bind !== undefined && typeof bind !== "boolean") fail("invalid_request", "滑块绑定设置无效。");
        var preset = pseudo ? pseudoEffectPreset(args) : expressions[name], controls = pseudo ? preset.controls : [];
        for (var i = 0; !pseudo && preset.controls && i < preset.controls.length; i++) {
            var spec = preset.controls[i], key = spec[0], value = numeric(args[key] === undefined ? spec[2] : args[key], spec[3], spec[4], spec[1]);
            if (bind) controls.push({key: key, name: "AeLocalizer " + preset.label + " " + spec[1], value: value});
            else literals[key] = String(value);
        }
        var build = pseudo ? preset.build : expressionBuilder(args), receipt = {applied: 0};
        if (bind) receipt[pseudo ? "controlsCreated" : "slidersCreated"] = 0;
        for (var j = 0; j < targets.length; j++) {
            var target = targets[j], info = target.info, property = target.property, type = target.type, text = false;
            if (!info.canExpress || (preset.numeric && !target.numeric)) continue;
            if (name === "typewriter" || name === "counter") {
                text = property.matchName === "ADBE Text Document" || type === PropertyValueType.TEXT_DOCUMENT || typeof property.value === "string";
                if (!text && (name === "typewriter" || type !== PropertyValueType.OneD || args.commas || args.prefix || args.suffix))
                    fail("incompatible_expression_property", name === "typewriter" ?
                        "打字机表达式仅支持源文本或字符串属性。" : "计数表达式需要文本或单值属性，格式化选项仅支持文本。");
            }
            if (info.locked) fail("locked_layer", "请解锁「" + info.layer + "」后重试。");
            if (preset.keys && property.numKeys < preset.keys) fail("missing_keys", "「" + info.name + "」没有足够的关键帧。");
            if (info.hasExpression && args.replace !== true) fail("expression_exists", "选中属性已有表达式，请确认覆盖后再应用。");
            var id = controls.length ? target.layerId : 0;
            if (!bindings[id]) bindings[id] = {values: controls.length ? sliderReferences(target.layer, controls, sliders, receipt) : literals};
            var binding = bindings[id], kind = text ? "text" : "value";
            if (binding[kind] === undefined) binding[kind] = build(binding.values, text);
            expressionEdit(edits, target, binding[kind]);
        }
        if (!edits.length) {
            if (name === "typewriter") fail("incompatible_expression_property", "请选择支持表达式的源文本或字符串属性。");
            fail("missing_properties", "请选择支持表达式的属性。");
        }
        performEdits("AeLocalizer 应用表达式", sliders.concat(edits));
        receipt.applied = edits.length;
        return receipt;
    }

    function expressionEdit(edits, target, expression) {
        var property = target.property, previous = target.code, enabled = property.expressionEnabled;
        function resolve() {
            if (valid(property)) return property;
            // 添加效果会使索引组中的旧属性失效，沿添加前保存的路径重新定位。
            var current = target.address && propertyAt(target.layer, target.address);
            if (!valid(current)) fail("stale_selection", "所选属性已变化，请重新选择。");
            return current;
        }
        edits.push({
            apply: function () {
                var current = resolve();
                current.expression = expression;
                if (current.expressionError) fail("expression_error", current.expressionError);
            },
            restore: function () {
                var current = resolve();
                current.expression = previous;
                if (previous) current.expressionEnabled = enabled;
            }
        });
    }

    function keyframeEase(speed, influence) {
        // AE enforces a 0.1% minimum even when floating-point arithmetic falls just below it.
        return new KeyframeEase(speed, Math.min(100, Math.max(0.1, influence)));
    }
    function easeEdit(edits, target, key, incoming, outgoing, curve) {
        var p = target.property, previousIn = p.keyInTemporalEase(key), previousOut = p.keyOutTemporalEase(key);
        var oldIn = p.keyInInterpolationType(key), oldOut = p.keyOutInterpolationType(key);
        var auto = p.keyTemporalAutoBezier(key), continuous = p.keyTemporalContinuous(key), moving = false, changed = false;
        var nextIn = incoming ? KeyframeInterpolationType.BEZIER : oldIn, nextOut = outgoing ? KeyframeInterpolationType.BEZIER : oldOut;
        function build(previous, interval, x, y) {
            if (!interval) return previous;
            var result = [];
            for (var d = 0; d < previous.length; d++) {
                var speed = keySpeed(target, interval, d, previous.length);
                if (speed !== 0) moving = true;
                result.push(keyframeEase(speed * y / x, x * 100));
            }
            return result;
        }
        var inward = build(previousIn, incoming, 1 - curve.x2, 1 - curve.y2), outward = build(previousOut, outgoing, curve.x1, curve.y1);
        function apply() {
            try {
                if (nextIn !== oldIn || nextOut !== oldOut) p.setInterpolationTypeAtKey(key, nextIn, nextOut);
                changed = true;
                manualEase(p, key);
                p.setTemporalEaseAtKey(key, inward, outward);
            } catch (error) { fail("curve_write_failed", "「" + p.name + "」第 " + key + " 个关键帧无法应用曲线：" + errorText(error)); }
        }
        function restore() {
            if (!changed && p.keyInInterpolationType(key) === oldIn && p.keyOutInterpolationType(key) === oldOut) return;
            p.setTemporalEaseAtKey(key, previousIn, previousOut);
            if (p.keyInInterpolationType(key) !== oldIn || p.keyOutInterpolationType(key) !== oldOut) p.setInterpolationTypeAtKey(key, oldIn, oldOut);
            if (p.keyTemporalContinuous(key) !== continuous) p.setTemporalContinuousAtKey(key, continuous);
            if (p.keyTemporalAutoBezier(key) !== auto) p.setTemporalAutoBezierAtKey(key, auto);
        }
        edits.push({apply: apply, restore: restore});
        return moving;
    }

    function applyCurve(args) {
        var mode = args.mode === undefined ? "both" : args.mode;
        var hints = {both: "只选一个关键帧调整相邻两侧", "in": "单选有前一帧的关键帧", out: "单选有后一帧的关键帧"};
        if (typeof mode !== "string" || !owns(hints, mode)) fail("invalid_mode", "请选择缓出、缓入或出入。");
        var controls = args.curve || {}, targets = toolWriteTargets(args, true), edits = [];
        var curve = {x1: numeric(controls.x1, 0.001, 1, "出点手柄横坐标"), x2: numeric(controls.x2, 0, 0.999, "入点手柄横坐标"),
            y1: numeric(controls.y1, -10000, 10000, "出点手柄纵坐标"), y2: numeric(controls.y2, -10000, 10000, "入点手柄纵坐标")};
        if (!targets.length) fail("missing_keys", "请在 AE 时间线选择要调整的关键帧。");
        var outOvershoot = curve.y1 < 0 || curve.y1 > 1, inOvershoot = curve.y2 < 0 || curve.y2 > 1, supported = false, flat = true;
        for (var i = 0; i < targets.length; i++) {
            var target = targets[i], property = target.property, info = target.info;
            if (!info.canEase) continue;
            supported = true;
            for (var j = 0; j < target.edits.length; j++) {
                var entry = target.edits[j], incoming = mode !== "out" && entry.incoming, outgoing = mode !== "in" && entry.outgoing;
                if (!incoming && !outgoing) continue;
                if (info.locked) fail("locked_layer", "请解锁「" + info.layer + "」后重试。");
                if (!info.signedEase && ((outgoing && outOvershoot) || (incoming && inOvershoot)))
                    fail("unsupported_overshoot", "「" + info.name + "」不支持过冲，请将所用手柄的纵坐标调回 0 到 1。");
                if (spatial(target) && property.keyRoving(entry.key)) fail("roving_key", "请先停用所选关键帧的随时间漂移。");
                if (easeEdit(edits, target, entry.key, incoming, outgoing, curve) || !info.signedEase) flat = false;
            }
        }
        if (!supported) fail("unsupported_properties", "所选属性不支持贝塞尔缓动，请选择缩放、不透明度等可缓动属性的关键帧。");
        if (!edits.length) fail("missing_keys", "请选择相邻关键帧，或" + hints[mode] + "。");
        performEdits("AeLocalizer 应用曲线", edits);
        return flat ? {applied: edits.length, flat: true} : {applied: edits.length};
    }

    // 项目栏按名称排序时，编号让不同工程中的分类顺序一致。按格式整理时，同后缀的图像序列与静帧分开。
    function planProjectFolders(rows, byFormat) {
        var labels = {comp:'01 合成', video:'02 视频', image:'03 图片', sequence:'04 图像序列', audio:'05 音频', solid:'06 纯色', other:'07 其他'};
        var folders = [], seen = {}, i, row, dot, suffix, target, entry;
        for (i = 0; i < rows.length; i++) {
            row = rows[i];
            target = labels[row.kind];
            if (!target) throw new Error('无法识别素材类型 ' + row.name);
            if (byFormat && row.kind !== 'comp' && row.kind !== 'solid') {
                dot = (row.source || row.name).lastIndexOf('.');
                suffix = dot < 0 ? '' : (row.source || row.name).substring(dot + 1).toUpperCase();
                if (/^[A-Z0-9]{1,12}$/.test(suffix)) target = suffix + (row.kind === 'sequence' ? ' 序列' : '');
            }
            entry = seen['$' + target];
            if (!entry) {
                entry = {name:target, kind:row.kind, items:[]};
                folders.push(entry);
                seen['$' + target] = entry;
            }
            entry.items.push(row);
        }
        function byName(a,b) {
            var left = a.name.toLowerCase(), right = b.name.toLowerCase();
            return left === right ? a.id - b.id : (left < right ? -1 : 1);
        }
        folders.sort(byName);
        for (i = 0; i < folders.length; i++) folders[i].items.sort(byName);
        return folders;
    }
    function readRootItems(project, onlySelected) {
        var root = project.rootFolder, rows = [], i, item, kind, source, main;
        for (i=1; i<=root.numItems; i++) {
            item = root.item(i);
            if (item instanceof FolderItem || (onlySelected && !item.selected)) continue;
            source = '';
            if (item instanceof CompItem) {
                kind = 'comp';
            } else if (item instanceof FootageItem) {
                main = item.mainSource;
                if (main instanceof SolidSource) {
                    kind = 'solid';
                } else {
                    source = item.file ? item.file.name : item.name;
                    if (!item.hasVideo && item.hasAudio) kind = 'audio';
                    else if (main.isStill) kind = 'image';
                    else if (/\.(png|jpe?g|tiff?|tga|dpx|exr|iff|bmp|cin|rla|hdr|psd)$/i.test(source)) kind = 'sequence';
                    else kind = item.hasVideo ? 'video' : 'other';
                }
            } else {
                continue;
            }
            rows.push({id:item.id, name:item.name, source:source, kind:kind, item:item});
        }
        return rows;
    }
    function mapDestinations(project, groups) {
        var root=project.rootFolder, i, node, byName={}, name, target;
        for (i=1; i<=root.numItems; i++) {
            node = root.item(i);
            if (!(node instanceof FolderItem)) continue;
            name = '$'+node.name;
            byName[name] = byName[name] ? 'duplicate' : node;
        }
        for (i=0; i<groups.length; i++) {
            target=byName['$'+groups[i].name];
            if (target==='duplicate') fail('ambiguous_folder', '根目录有多个「'+groups[i].name+'」文件夹，请区分名称后再整理。');
            groups[i].folder=target || null;
        }
    }
    function applyProjectFolders(project, groups) {
        var root=project.rootFolder, i, j, row, folder, count=0;
        if (!groups.length) return 0;
        // 移动之前先检查整批引用。工程面板的位置在移动时会变化，不能再按索引寻找素材。
        for (i=0; i<groups.length; i++) {
            for (j=0; j<groups[i].items.length; j++) {
                row=groups[i].items[j];
                if (!isValid(row.item) || row.item.id!==row.id || row.item.parentFolder!==root || row.item.name!==row.name) {
                    throw new Error('项目栏内容已变化，请重新预览。');
                }
            }
        }
        app.beginUndoGroup('映 · 整理工程');
        try {
            for (i=0; i<groups.length; i++) {
                folder=groups[i].folder || project.items.addFolder(groups[i].name);
                if (folder.parentFolder!==root) folder.parentFolder=root;
                for (j=0; j<groups[i].items.length; j++) {
                    groups[i].items[j].item.parentFolder=folder;
                    count++;
                }
            }
        } catch (error) {
            throw new Error('整理中断，已移动 '+count+' 项。可在 AE 编辑菜单撤销「映 · 整理工程」。\n'+error.toString());
        } finally {
            app.endUndoGroup();
        }
        return count;
    }
    function organizeProject(args) {
        var project = app.project, selected = args.onlySelected === true, byFormat = args.byFormat === true;
        if (!project) fail("no_project", "请先打开工程。");
        var session = projectInfo(project).sessionId, rows = readRootItems(project, selected);
        var groups = planProjectFolders(rows, byFormat), preview = [], keys = [session, selected, byFormat], i, j, group, names, row;
        mapDestinations(project, groups);
        // 仅传回短列表。确认时重新扫描，并同时核对工程、范围、目标目录和每个源项。
        for (i = 0; i < groups.length; ++i) {
            group = groups[i];
            keys.push([group.name, group.folder ? group.folder.id : 0]);
            names = [];
            for (j = 0; j < group.items.length; ++j) {
                row = group.items[j];
                keys.push([row.id, row.name, row.source, row.kind]);
                if (j < 4) names.push(row.name);
            }
            preview.push({name:group.name, count:group.items.length, names:names, existing:!!group.folder});
        }
        var signature = encode(keys);
        if (args.action === "preview") {
            projectState.organize = {signature:signature, token:String(new Date().getTime()) + "-" + String(Math.random()).slice(2)};
            return {token:projectState.organize.token, count:rows.length, groups:preview};
        }
        if (args.action !== "apply" || !projectState.organize || projectState.organize.token !== args.token ||
                projectState.organize.signature !== signature) {
            fail("stale_project", "工程或项目栏内容已变化，请刷新预览。");
        }
        projectState.organize = null;
        return {moved:applyProjectFolders(project, groups)};
    }

    var methods = {
        organizeProject: organizeProject,
        hostInfo: hostInfo, projectIdentity: projectIdentity, selection: selection,
        localizationRevision: localizationRevision,
        scriptDirectories: scriptDirectories, runScript: runScript,
        quickEffect: quickEffect,
        quickEffectIds: function () { return catalogEffects(false); },
        visualEffects: function () { return catalogEffects(true); },
        locateEffect: locateEffect, auditProjectEffects: auditProjectEffects,
        prepareMedia: prepareMedia, verifyMediaSelection: verifyMediaSelection, applyMediaOutputs: applyMediaOutputs,
        renderCompositionRange: renderCompositionRange, replaceMatteLayer: replaceMatteLayer,
        applySceneCuts: applySceneCuts, applyMarkers: applyMarkers, applySubtitles: applySubtitles,
        pickFiles: pickFiles, collectProjectPackageData: collectProjectPackageData,
        importFiles: importFiles, importLayeredPsd: importLayeredPsd,
        applyPreset: applyPreset, captureLayerPreset: captureLayerPreset, applyLayerPreset: applyLayerPreset,
        checkRenderUsage: checkRenderUsage,
        saveFfxPreset: saveFfxPreset, renderPresetPreview: function (args) { return presetOutput(args, false); },
        capturePresetFrame: function (args) { return presetOutput(args, true); },
        applyLayerTool: applyLayerTool, toolSelection: toolSelection, applyExpression: applyExpression, applyCurve: applyCurve
    };

    function dispatch(input) {
        checkedLegacyRefs = null;
        try {
            var request = decode(input), method = request && request.method;
            if (typeof method !== "string" || !owns(methods, method)) fail("unknown_method", "AE 桥不支持该操作。");
            return encode({ok: true, data: methods[method](request.args || {})});
        } catch (error) {
            var detail = errorText(error), code = error && error.code;
            if (!code && error && error.line) detail += " (bridge.jsx:" + error.line + ")";
            return encode({ok: false, error: {code: code || "host_error", message: detail}});
        }
    }
    return {dispatch: dispatch};
}());
