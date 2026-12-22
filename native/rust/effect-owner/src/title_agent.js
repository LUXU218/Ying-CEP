
var MAP = config.map.translations;
var EFFECT_SCOPE = config.scope === null ? null : new Set(config.scope);
var REAL = Object.create(null);
config.map.real_names.forEach(function (name) { REAL[name] = true; });
var TITLE_NAMES = config.map.title_names;
var TITLE_OWNER = config.owner;
var MAIN_WINDOW = ptr(config.window);
config = null;
var LOW = Object.create(null);
var SCOPED_CAPTIONS = Object.create(null);
Object.keys(MAP).forEach(function (name) {
    if (name.indexOf('title\x1f') === 0) {
        SCOPED_CAPTIONS[name.split('\x1f')[3]] = true;
        return;
    }
    var key = trimName(name).toLowerCase();
    // The name editor resolves normalized aliases only when the source key is unique.
    if (key) LOW[key] = Object.prototype.hasOwnProperty.call(LOW, key) ? null : MAP[name];
});

function trimName(text) {
    return String(text).replace(/^\s+|\s+$/g, '');
}

function lookupBase(name) {
    if (Object.prototype.hasOwnProperty.call(MAP, name)) return MAP[name];
    var lower = name.toLowerCase();
    return Object.prototype.hasOwnProperty.call(LOW, lower) ? LOW[lower] : null;
}

function translationCandidates(caption) {
    var name = trimName(caption);
    var candidates = [];
    if (Object.prototype.hasOwnProperty.call(REAL, name)) {
        var exact = lookupBase(name);
        if (exact || SCOPED_CAPTIONS[name]) candidates.push({name: name, translation: exact, suffix: ''});
    }
    // A full registered title can also be the caption of another effect's second instance.
    var suffix = /^(.*\S)\s+(\d{1,4})$/.exec(name);
    if (suffix && Object.prototype.hasOwnProperty.call(REAL, suffix[1])) {
        var base = lookupBase(suffix[1]);
        if (base || SCOPED_CAPTIONS[suffix[1]]) {
            candidates.push({name: suffix[1], translation: base, suffix: ' ' + suffix[2]});
        }
    }
    return candidates;
}


var INSTALLED = false;
var PAUSED = true;
var IN_SET_NAME = false;
var PANEMAP = Object.create(null);
var SEEN_PANES = Object.create(null);
var RESTORED_TITLES = [];
var st = {nameCalls: 0, namePatched: 0, nameErrors: 0, nameSample: [],
          nameErr: [], pauseSetName: 0};
var TITLE_TABLE = null, TITLE_MODULE = null;
var readTitleOwner = null, fSetName = null;
var UI_THREAD = 0, RESTORE_WINDOW = NULL, windowThread = null, postMessage = null;
var RESTORE_TOKEN = NULL, windowEnabled = null;
var guiThreadInfo = null, guiState = NULL;
var lastRedraw = 0;

function recordError(error) {
    st.nameErrors++;
    if (st.nameErr.length < 8) st.nameErr.push(String(error).slice(0, 160));
}

function requestRedraw() {
    var now = Date.now();
    if (now - lastRedraw < 100) return;
    lastRedraw = now;
    send({k: 'patched'});
}

// MSVC std::wstring, with inline storage for at most seven UTF-16 code units.
function readTitleString(pointer) {
    var size = pointer.add(0x10).readU64().toNumber();
    var capacity = pointer.add(0x18).readU64().toNumber();
    if (size < 0 || size > 512 || size > capacity || capacity > 4096) return null;
    var data = capacity < 8 ? pointer : pointer.readPointer();
    return size ? data.readUtf16String(size) : '';
}

function makeTitleString(text) {
    var capacity = Math.max(7, text.length);
    var buffer = Memory.alloc(0x20 + (capacity + 1) * 2);
    var data = capacity < 8 ? buffer : buffer.add(0x20);
    data.writeUtf16String(text);
    if (capacity >= 8) buffer.writePointer(data);
    buffer.add(0x10).writeU64(text.length);
    buffer.add(0x18).writeU64(capacity);
    return buffer;
}

function setPaneName(pane, text) {
    IN_SET_NAME = true;
    try { fSetName(pane, makeTitleString(text)); }
    finally { IN_SET_NAME = false; }
}

function paneTopic(pane) {
    return pane.add(TITLE_OWNER.caption.topic_offset).readPointer();
}

function readTopicCaption(topic) {
    return readTitleString(topic.add(TITLE_OWNER.caption.string_offset));
}

function captureTopicTable(topic) {
    var table = topic.readPointer();
    var module = Process.findModuleByAddress(table);
    var range = Process.findRangeByAddress(table);
    return module && module.base.equals(TITLE_MODULE.base) && range && range.protection === 'r--'
        ? table : null;
}

function ownsCaption(record) {
    try {
        if (!record.pane.readPointer().equals(TITLE_TABLE) || !paneTopic(record.pane).equals(record.topic))
            return false;
    } catch (e) {
        return false;
    }
    // A surviving pane can still point at the former topic's reused storage.
    return !record.topicTable || record.topic.readPointer().equals(record.topicTable);
}

function restorePaneOnUI(key, record) {
    if (!ownsCaption(record)) {
        delete PANEMAP[key];
        return;
    }
    var current = readTopicCaption(record.topic);
    if (current === null) return;
    if (current === record.translation) {
        setPaneName(record.pane, record.original);
        if (PANEMAP[key] !== record) return;
        if (ownsCaption(record)) {
            // Verify the cache directly. Hidden panes may never call GetName
            // again, including after SetName has already restored the string.
            if (readTopicCaption(record.topic) !== record.original) return;
            st.pauseSetName++;
            if (RESTORED_TITLES.length < 24) RESTORED_TITLES.push(record.original);
        }
        requestRedraw();
    }
    delete PANEMAP[key];
}

function checkedExport(module, name) {
    var address = module.findExportByName(name);
    if (!address) throw Error('effect title export unavailable: ' + name);
    return address;
}

function checkBytes(address, expected) {
    for (var i = 0; i < expected.length; i += 2) {
        if (address.add(i / 2).readU8() !== parseInt(expected.slice(i, i + 2), 16))
            throw Error('effect title ABI changed');
    }
}

function installRestorePump() {
    // AE can take WM_NULL out of the queue without dispatching it. Restore
    // on removal of our private wake, on the verified window thread.
    var user32 = Process.findModuleByName('user32.dll');
    windowThread = new NativeFunction(checkedExport(user32, 'GetWindowThreadProcessId'), 'uint', ['pointer', 'pointer']);
    windowEnabled = new NativeFunction(checkedExport(user32, 'IsWindowEnabled'), 'int', ['pointer']);
    guiThreadInfo = new NativeFunction(checkedExport(user32, 'GetGUIThreadInfo'), 'int', ['uint', 'pointer']);
    var guiSize = 24 + 6 * Process.pointerSize;
    guiState = Memory.alloc(guiSize);
    guiState.writeU32(guiSize);
    postMessage = new NativeFunction(checkedExport(user32, 'PostMessageW'), 'int', ['pointer', 'uint', 'pointer', 'pointer']);
    UI_THREAD = windowThread(MAIN_WINDOW, NULL);
    if (!UI_THREAD) throw Error('effect title UI thread unavailable');
    RESTORE_TOKEN = Memory.alloc(1);
    ['GetMessageW', 'GetMessageA', 'PeekMessageW', 'PeekMessageA'].forEach(function (name) {
        var peek = name.indexOf('Peek') === 0;
        Interceptor.attach(checkedExport(user32, name), {
            onEnter: function (args) {
                if (this.threadId === UI_THREAD && (!peek || (args[4].toUInt32() & 1))) {
                    this.titleMessage = args[0];
                }
            },
            onLeave: function (result) {
                if (this.titleMessage && result.toInt32() > 0) handleRestoreWake(this.titleMessage);
            }
        });
    });
}

function handleRestoreWake(message) {
    if (!PAUSED || IN_SET_NAME || RESTORE_WINDOW.isNull()
            || message.add(Process.pointerSize).readU32() !== 0
            || !message.readPointer().equals(RESTORE_WINDOW)
            || !message.add(2 * Process.pointerSize).readPointer().equals(RESTORE_TOKEN)
            || !windowEnabled(RESTORE_WINDOW)) return;
    RESTORE_WINDOW = NULL;
    for (var key of Object.keys(PANEMAP)) {
        if (!PAUSED) break;
        var record = PANEMAP[key];
        if (!record) continue;
        try { restorePaneOnUI(key, record); }
        catch (e) { recordError(e); }
    }
}

function titleOwnerReader(lib, tdb, profile) {
    var table = lib.base.add(profile.table);
    var path = table.add(profile.path_slot).readPointer();
    if (!path.equals(lib.base.add(profile.path_rva))) throw Error('effect title stream path changed');
    checkBytes(path, profile.path_bytes);
    var readPath = new NativeFunction(path, 'pointer', ['pointer', 'pointer']);
    var reader = {};
    Object.keys(profile.helpers).forEach(function (key) {
        var helper = profile.helpers[key];
        var address = checkedExport(tdb, helper.name);
        checkBytes(address, helper.bytes);
        var result = key === 'dtor' ? 'void' : key === 'length' ? 'uint' : 'pointer';
        reader[key] = new NativeFunction(address, result, key === 'component' ? ['pointer', 'uint'] : ['pointer']);
    });
    TITLE_TABLE = table;
    return function (pane) {
        var storage = Memory.alloc(32);
        if (!readPath(pane, storage).equals(storage)) return '';
        try {
            var count = reader.length(storage);
            if (count < 2 || count > 64) return '';
            function nameAt(index) {
                var value = reader.name(reader.match(reader.component(storage, index)));
                return value.isNull() ? '' : value.readUtf8String();
            }
            // The path must end at an effect instance in the Effect Parade.
            var parent = nameAt(count - 2), effect = nameAt(count - 1);
            if (!st.scopedTitlePath) st.scopedTitlePath = [count, parent, effect];
            return parent === 'ADBE Effect Parade' ? effect : '';
        } finally { reader.dtor(storage); }
    };
}

function installTitleHook() {
    var lib = Process.findModuleByName('AfterFXLib.dll');
    var tdb = Process.findModuleByName('TDB.dll');
    if (!lib || !tdb || !TITLE_OWNER) {
        send({k: 'err', code: 'title-host-not-ready', msg: 'effect title modules are not ready'});
        return;
    }
    try {
        readTitleOwner = titleOwnerReader(lib, tdb, TITLE_OWNER);
        TITLE_MODULE = lib;
        var getName = checkedExport(lib, '?GetName@CTopicPane@@UEAA?AV?$basic_string@_WU?$char_traits@_W@std@@'
            + 'U?$STLAllocator@_W@allocator@dvacore@@@std@@XZ');
        var setName = checkedExport(lib, '?SetName@CTopicPane@@UEAAXAEBV?$basic_string@_WU?$char_traits@_W@std@@'
            + 'U?$STLAllocator@_W@allocator@dvacore@@@std@@@Z');
        var destructor = checkedExport(lib, '??1CTopicPane@@UEAA@XZ');
        var caption = TITLE_OWNER.caption;
        checkBytes(getName, caption.getter_bytes);
        checkBytes(setName, caption.setter_bytes);
        checkBytes(lib.base.add(caption.reference_rva), caption.reference_bytes);
        fSetName = new NativeFunction(setName, 'void', ['pointer', 'pointer']);
        installRestorePump();
        Interceptor.attach(destructor, {onEnter: function (args) {
            var key = args[0].toString();
            delete PANEMAP[key];
            delete SEEN_PANES[key];
        }});
        Interceptor.attach(getName,
{
    onEnter: function (args) {
        if (IN_SET_NAME || this.threadId !== UI_THREAD) return;
        try {
            var pane = args[0];
            if (!pane || pane.isNull() || !pane.readPointer().equals(TITLE_TABLE)) return;
            this.pane = pane;
            this.output = args[1];
        } catch (e) { recordError(e); }
    },
    onLeave: function () {
        if (IN_SET_NAME || !this.pane || !this.output) return;
        try {
            if (this.output.isNull() || !this.pane.readPointer().equals(TITLE_TABLE)) return;
            // GetName constructs a caller-owned wstring. Its value is usable
            // only onLeave. Leave the output untouched for other native readers.
            var original = readTitleString(this.output);
            if (original === null) return;
            var pane = this.pane;
            var key = pane.toString();
            SEEN_PANES[key] = true;
            if (PAUSED) {
                var record = PANEMAP[key];
                if (record) restorePaneOnUI(key, record);
                return;
            }

            st.nameCalls++;
            var registry = REAL;
            var candidates = translationCandidates(original);
            if (!candidates.length) return;
            var effect = readTitleOwner(pane);
            if (!effect || PAUSED || (EFFECT_SCOPE && !EFFECT_SCOPE.has(effect))) return;
            if (!Object.prototype.hasOwnProperty.call(TITLE_NAMES, effect)) return;
            var registeredName = TITLE_NAMES[effect];
            if (registry !== REAL) candidates = translationCandidates(original);
            var candidate = candidates.find(function (item) { return item.name === registeredName; });
            if (!candidate) return;
            var base = candidate.translation || MAP['title\x1f' + effect + '\x1fname\x1f' + registeredName];
            if (!base) return;
            var translation = base + candidate.suffix;
            if (translation === original || translation.length > 512 || translation.indexOf('\0') !== -1) return;
            var topic = paneTopic(pane);
            if (topic.isNull() || readTopicCaption(topic) !== original) return;

            // Record the exact caption before calling a native function. The
            // restore RPC can run while SetName has released the JS lock.
            PANEMAP[key] = {pane: pane, topic: topic, topicTable: captureTopicTable(topic),
                            original: original, translation: translation};
            setPaneName(pane, translation);
            st.namePatched++;
            if (st.nameSample.length < 40) st.nameSample.push(original + ' -> ' + translation);
            requestRedraw();
        } catch (e) { recordError(e); }
    }
}
);
    } catch (e) {
        send({k: 'err', code: 'title-layout-unsupported', msg: String(e)});
        return;
    }
    INSTALLED = true;
    send({k: 'ready'});
}

rpc.exports = {
    ready: function () { return INSTALLED; },
    stats: function () {
        return Object.assign({}, st, {panes: Object.keys(SEEN_PANES).length});
    },
    setreal: function (real, titles) {
        if (!real || !Object.keys(real).length || (titles && !Object.keys(titles).length)) return false;
        REAL = real;
        if (titles) TITLE_NAMES = titles;
        return true;
    },
    setpaused: function (paused) {
        PAUSED = !!paused;
        return Object.keys(SEEN_PANES).length;
    },
    restoreTitles: function (window) {
        PAUSED = true;
        var pending = Object.keys(PANEMAP).length;
        var hwnd = ptr(window || '0x0');
        if (pending && !hwnd.isNull() && windowThread(hwnd, NULL) === UI_THREAD && windowEnabled(hwnd)) {
            // A script picker can run its own loop and filter by its active HWND.
            var active = guiThreadInfo(UI_THREAD, guiState) ? guiState.add(8).readPointer() : NULL;
            RESTORE_WINDOW = !active.isNull() && windowThread(active, NULL) === UI_THREAD
                && windowEnabled(active) ? active : hwnd;
            if (!postMessage(RESTORE_WINDOW, 0, RESTORE_TOKEN, NULL)) RESTORE_WINDOW = NULL;
        }
        return {restored: 0, restored_panes: st.pauseSetName, sample: RESTORED_TITLES,
                pending: pending, panes: Object.keys(SEEN_PANES).length};
    },
    invalidate: function () {
        // The runtime owner queues the Win32 redraw from outside the AE UI thread.
        return Object.keys(SEEN_PANES).length;
    }
};
installTitleHook();
