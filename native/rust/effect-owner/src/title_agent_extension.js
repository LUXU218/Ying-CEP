// Effect-title extension for the verified production agent.
//
// It installs no hook until the guard calls aelocTitleStart. All state stays
// inside this closure so the production paint/popup globals are untouched.
// Restore runs on AE's window thread; RPCs only queue and report.
(function () {
  var INSTALLED = false;
  var REAL = {};
  var MAP = {};
  var TITLE_NAMES = {};
  var EFFECT_SCOPE = null;
  var TITLE_OWNER = null;
  var TITLE_OWNER_TEXT = '';
  var MAIN_WINDOW = NULL;
  var LOW = Object.create(null);
  var SCOPED_CAPTIONS = Object.create(null);
  var PAUSED = true;
  var IN_SET_NAME = false;
  var ACTIVE_GET_NAME = null;
  var PANEMAP = Object.create(null);
  var PENDING_PANES = Object.create(null);
  var SEEN_PANES = Object.create(null);
  var RESTORED_TITLES = [];
  var st = {nameCalls: 0, nameDisplayed: 0, namePatched: 0, nameErrors: 0, nameSample: [],
            nameErr: [], pauseSetName: 0};
  var presentedTitle = 0, readPausedTitle = 0;
  var TITLE_TABLE = null, TITLE_MODULE = null;
  var readTitleOwner = null;
  var fSetName = null;
  var UI_THREAD = 0;
  var PUMP_WINDOW = NULL;
  var PUMP_TOKEN = NULL;
  var windowEnabled = null;
  var guiThreadInfo = null;
  var guiState = NULL;
  var wakePosted = 0, wakeRead = 0, wakeWindow = NULL;
  var restoreBlock = '';
  var windowThread = null;
  var sendNotify = null;
  var windowProc = null;
  var pumpEntries = Object.create(null);
  var lastRedraw = 0;
  var ATTACHMENTS = [];

  function trimName(text) {
    return String(text).replace(/^\s+|\s+$/g, '');
  }

  function rebuildLow() {
    LOW = Object.create(null);
    SCOPED_CAPTIONS = Object.create(null);
    Object.keys(MAP).forEach(function (name) {
      if (name.indexOf('title\x1f') === 0) {
        SCOPED_CAPTIONS[name.split('\x1f')[3]] = true;
        return;
      }
      var key = trimName(name).toLowerCase();
      // The name editor resolves normalized aliases only when the key is unique.
      if (key) LOW[key] = Object.prototype.hasOwnProperty.call(LOW, key) ? null : MAP[name];
    });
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
    var suffix = /^(.*\S)\s+(\d{1,4})$/.exec(name);
    if (suffix && Object.prototype.hasOwnProperty.call(REAL, suffix[1])) {
      var base = lookupBase(suffix[1]);
      if (base || SCOPED_CAPTIONS[suffix[1]]) {
        candidates.push({name: suffix[1], translation: base, suffix: ' ' + suffix[2]});
      }
    }
    return candidates;
  }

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

  function stageDisplayTitle(pane, source) {
    var topic = paneTopic(pane);
    if (topic.isNull() || !source.equals(topic.add(TITLE_OWNER.caption.string_offset))) return null;
    var original = readTitleString(source);
    if (original === null) return null;
    st.nameCalls++;
    var candidates = translationCandidates(original);
    if (!candidates.length) return null;
    var effect = readTitleOwner(pane);
    if (!effect || PAUSED || (EFFECT_SCOPE && !EFFECT_SCOPE.has(effect))) return null;
    if (!Object.prototype.hasOwnProperty.call(TITLE_NAMES, effect)) return null;
    var registeredName = TITLE_NAMES[effect];
    var candidate = candidates.find(function (item) { return item.name === registeredName; });
    if (!candidate) return null;
    var base = candidate.translation || MAP['title\x1f' + effect + '\x1fname\x1f' + registeredName];
    if (!base) return null;
    var translation = base + candidate.suffix;
    if (translation === original || translation.length > 512 || translation.indexOf('\0') !== -1) return null;
    if (!pane.readPointer().equals(TITLE_TABLE) || !paneTopic(pane).equals(topic)
        || readTopicCaption(topic) !== original) return null;
    var topicTable = verifiedTopicTable(topic.readPointer());
    var key = pane.toString();
    var pending = PENDING_PANES[key];
    if (!pending || !pending.topic.equals(topic) || pending.original !== original
        || pending.translation !== translation || pending.effect !== effect) {
      // The guard persists this original before it authorizes SetName.
      PENDING_PANES[key] = {pane: pane, topic: topic, topicTable: topicTable, original: original,
                           translation: translation, effect: effect, approved: false};
    }
    return topicTable ? translation : null;
  }

  function verifiedTopicTable(table) {
    var module = Process.findModuleByAddress(table);
    var range = Process.findRangeByAddress(table);
    return module && module.base.equals(TITLE_MODULE.base) && range && range.protection === 'r--'
      ? table : null;
  }

  function ownsCaption(record) {
    try {
      if (!record.pane.readPointer().equals(TITLE_TABLE) || !paneTopic(record.pane).equals(record.topic)) {
        return false;
      }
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
    if (current === null) {
      restoreBlock = 'caption-unreadable';
      return;
    }
    if (current === record.translation) {
      setPaneName(record.pane, record.original);
      if (PANEMAP[key] !== record) return;
      if (ownsCaption(record)) {
        if (readTopicCaption(record.topic) !== record.original) {
          restoreBlock = 'setter-unconfirmed';
          return;
        }
        st.pauseSetName++;
        if (RESTORED_TITLES.length < 24) RESTORED_TITLES.push(record.original);
      }
      requestRedraw();
    }
    delete PANEMAP[key];
  }

  function applyPaneOnUI(key, record) {
    if (!ownsCaption(record) || readTopicCaption(record.topic) !== record.original
        || readTitleOwner(record.pane) !== record.effect) {
      delete PENDING_PANES[key];
      return;
    }
    if (PAUSED || PENDING_PANES[key] !== record) return;
    PANEMAP[key] = record;
    delete PENDING_PANES[key];
    setPaneName(record.pane, record.translation);
    st.namePatched++;
    if (st.nameSample.length < 40) st.nameSample.push(record.original + ' -> ' + record.translation);
    requestRedraw();
  }

  function wakeUI(hwnd) {
    if (hwnd.isNull() || windowThread(hwnd, NULL) !== UI_THREAD) return;
    if (!PAUSED && !windowEnabled(hwnd)) return;
    // A modal picker can own the active window on the editor thread.
    var active = guiThreadInfo(UI_THREAD, guiState) ? guiState.add(8).readPointer() : NULL;
    PUMP_WINDOW = !active.isNull() && windowThread(active, NULL) === UI_THREAD
      && windowEnabled(active) ? active : hwnd;
    if (!windowEnabled(PUMP_WINDOW)) return;
    wakeWindow = PUMP_WINDOW;
    try {
      ensureTitlePump(wakeWindow);
      if (sendNotify(wakeWindow, 0, PUMP_TOKEN, NULL)) wakePosted++;
      else PUMP_WINDOW = NULL;
    } catch (error) {
      PUMP_WINDOW = NULL;
      recordError(error);
    }
  }

  function checkedExport(module, name) {
    var address = module.findExportByName(name);
    if (!address) throw Error('effect title export unavailable: ' + name);
    return address;
  }

  function checkBytes(address, expected) {
    for (var i = 0; i < expected.length; i += 2) {
      if (address.add(i / 2).readU8() !== parseInt(expected.slice(i, i + 2), 16)) {
        throw Error('effect title ABI changed');
      }
    }
  }

  function attach(address, callbacks) {
    var attachment = Interceptor.attach(address, callbacks);
    ATTACHMENTS.push(attachment);
    return attachment;
  }

  function installTitlePump() {
    // A sent WM_NULL goes directly to this window procedure. An entry hook
    // lets idle editors unload without waiting for GetMessage on other AE threads.
    var user32 = Process.findModuleByName('user32.dll');
    windowThread = new NativeFunction(
      checkedExport(user32, 'GetWindowThreadProcessId'), 'uint', ['pointer', 'pointer']);
    windowEnabled = new NativeFunction(checkedExport(user32, 'IsWindowEnabled'), 'int', ['pointer']);
    guiThreadInfo = new NativeFunction(checkedExport(user32, 'GetGUIThreadInfo'), 'int', ['uint', 'pointer']);
    var guiSize = 24 + 6 * Process.pointerSize;
    guiState = Memory.alloc(guiSize);
    guiState.writeU32(guiSize);
    sendNotify = new NativeFunction(
      checkedExport(user32, 'SendNotifyMessageW'), 'int', ['pointer', 'uint', 'pointer', 'pointer']);
    windowProc = new NativeFunction(
      checkedExport(user32, 'GetWindowLongPtrW'), 'pointer', ['pointer', 'int']);
    UI_THREAD = windowThread(MAIN_WINDOW, NULL);
    if (!UI_THREAD) throw Error('effect title UI thread unavailable');
    PUMP_TOKEN = Memory.alloc(1);
    ensureTitlePump(MAIN_WINDOW);
  }

  function ensureTitlePump(hwnd) {
    var entry = windowProc(hwnd, -4); // GWLP_WNDPROC
    var range = entry.isNull() ? null : Process.findRangeByAddress(entry);
    if (!range || range.protection.indexOf('x') < 0) {
      throw Error('effect title window procedure is unavailable');
    }
    var key = entry.toString();
    if (pumpEntries[key]) return;
    attach(entry, {
      onEnter: function (args) {
        if (this.threadId === UI_THREAD && args[1].toUInt32() === 0
            && args[0].equals(PUMP_WINDOW) && args[2].equals(PUMP_TOKEN)) {
          handleTitleWake();
        }
      }
    });
    pumpEntries[key] = true;
  }

  function handleTitleWake() {
    if (IN_SET_NAME || PUMP_WINDOW.isNull() || !windowEnabled(PUMP_WINDOW)) return;
    PUMP_WINDOW = NULL;
    wakeRead++;
    restoreBlock = '';
    var restore = PAUSED;
    var records = restore ? PANEMAP : PENDING_PANES;
    for (var key of Object.keys(records)) {
      if (PAUSED !== restore) break;
      var record = records[key];
      if (!record) continue;
      try {
        if (restore) restorePaneOnUI(key, record);
        else if (record.approved) applyPaneOnUI(key, record);
      }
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
      reader[key] = new NativeFunction(
        address, result, key === 'component' ? ['pointer', 'uint'] : ['pointer']);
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
        var parent = nameAt(count - 2), effect = nameAt(count - 1);
        if (!st.scopedTitlePath) st.scopedTitlePath = [count, parent, effect];
        return parent === 'ADBE Effect Parade' ? effect : '';
      } finally { reader.dtor(storage); }
    };
  }

  function installTitleHook() {
    var lib = Process.findModuleByName('AfterFXLib.dll');
    var tdb = Process.findModuleByName('TDB.dll');
    if (!lib || !tdb || !TITLE_OWNER) throw Error('effect title modules are not ready');
    readTitleOwner = titleOwnerReader(lib, tdb, TITLE_OWNER);
    TITLE_MODULE = lib;
    var getName = checkedExport(lib, '?GetName@CTopicPane@@UEAA?AV?$basic_string@_WU?$char_traits@_W@std@@'
      + 'U?$STLAllocator@_W@allocator@dvacore@@@std@@XZ');
    var setName = checkedExport(lib, '?SetName@CTopicPane@@UEAAXAEBV?$basic_string@_WU?$char_traits@_W@std@@'
      + 'U?$STLAllocator@_W@allocator@dvacore@@@std@@@Z');
    var destructor = checkedExport(lib, '??1CTopicPane@@UEAA@XZ');
    var caption = TITLE_OWNER.caption;
    var reference = lib.base.add(caption.reference_rva);
    checkBytes(getName, caption.getter_bytes);
    checkBytes(setName, caption.setter_bytes);
    checkBytes(reference, caption.reference_bytes);
    fSetName = new NativeFunction(setName, 'void', ['pointer', 'pointer']);
    installTitlePump();
    attach(destructor, {onEnter: function (args) {
      var key = args[0].toString();
      delete PANEMAP[key];
      delete PENDING_PANES[key];
      delete SEEN_PANES[key];
    }});
    // The verified getter calls the string reference at byte 13, then copies
    // that reference into the caller's result using AE's own allocator.
    var referenceReturn = getName.add(18);
    attach(reference, {onLeave: function (source) {
      var call = ACTIVE_GET_NAME;
      if (this.threadId !== UI_THREAD || !call || !call.pane || PAUSED || IN_SET_NAME
          || !this.returnAddress.equals(referenceReturn)) return;
      try {
        var translation = stageDisplayTitle(call.pane, source);
        if (translation === null || PAUSED || ACTIVE_GET_NAME !== call) return;
        // Keep the borrowed string alive through the copy. The topic still holds its original.
        call.display = makeTitleString(translation);
        source.replace(call.display);
        st.nameDisplayed++;
        call.displayedMap = MAP;
      } catch (e) { recordError(e); }
    }});
    attach(getName, {
      onEnter: function (args) {
        if (IN_SET_NAME || this.threadId !== UI_THREAD) return;
        var call = {outer: ACTIVE_GET_NAME, pane: null, display: null};
        ACTIVE_GET_NAME = this.titleCall = call;
        try {
          var pane = args[0];
          if (!pane || pane.isNull() || !pane.readPointer().equals(TITLE_TABLE)) return;
          call.pane = pane;
          SEEN_PANES[pane.toString()] = true;
        } catch (e) { recordError(e); }
      },
      onLeave: function () {
        var call = this.titleCall;
        if (!call || ACTIVE_GET_NAME !== call) return;
        ACTIVE_GET_NAME = call.outer;
        if (IN_SET_NAME || !call.pane) return;
        if (!PAUSED) {
          // The native getter has finished copying the replacement caption.
          if (call.displayedMap === MAP) presentedTitle++;
          return;
        }
        readPausedTitle++;
        try {
          var key = call.pane.toString();
          var record = PANEMAP[key];
          if (record) restorePaneOnUI(key, record);
        } catch (e) { recordError(e); }
      }
    });
  }

  function resetHook() {
    for (var i = 0; i < ATTACHMENTS.length; i++) {
      try { ATTACHMENTS[i].detach(); } catch (e) {}
    }
    ATTACHMENTS = [];
    pumpEntries = Object.create(null);
    TITLE_TABLE = null;
    TITLE_MODULE = null;
    ACTIVE_GET_NAME = null;
    readTitleOwner = null;
    fSetName = null;
    UI_THREAD = 0;
    PUMP_WINDOW = NULL;
    PUMP_TOKEN = NULL;
    wakePosted = wakeRead = 0;
    wakeWindow = NULL;
    restoreBlock = '';
    PANEMAP = Object.create(null);
    PENDING_PANES = Object.create(null);
    SEEN_PANES = Object.create(null);
    INSTALLED = false;
  }

  function setMaps(real, translations, titleNames, scope) {
    REAL = real && typeof real === 'object' ? real : {};
    MAP = translations && typeof translations === 'object' ? translations : {};
    TITLE_NAMES = titleNames && typeof titleNames === 'object' ? titleNames : {};
    EFFECT_SCOPE = Array.isArray(scope) ? new Set(scope) : null;
    rebuildLow();
  }

  function queueRestore(window) {
    PAUSED = true;
    PENDING_PANES = Object.create(null);
    var pending = Object.keys(PANEMAP).length;
    var hwnd = ptr(window || '0x0');
    if (pending) wakeUI(hwnd);
    return {ok: true, restored: 0, adopted: 0, restored_panes: st.pauseSetName,
            sample: RESTORED_TITLES, pending: pending,
            panes: Object.keys(SEEN_PANES).length, presentation: readPausedTitle};
  }

  function start(profile, real, translations, titleNames, scope, window) {
    try {
      if (!profile || typeof profile !== 'object') throw Error('effect title profile missing');
      var hwnd = ptr(window || '0x0');
      if (hwnd.isNull()) throw Error('effect title window missing');
      var text = JSON.stringify(profile);
      if (INSTALLED && (!MAIN_WINDOW.equals(hwnd) || TITLE_OWNER_TEXT !== text)) {
        if (Object.keys(PANEMAP).length) throw Error('effect title restore required');
        resetHook();
      }
      setMaps(real, translations, titleNames, scope);
      MAIN_WINDOW = hwnd;
      if (!INSTALLED) {
        TITLE_OWNER = profile;
        TITLE_OWNER_TEXT = text;
        try { installTitleHook(); }
        catch (error) { resetHook(); throw error; }
        INSTALLED = true;
      }
      PAUSED = true;
      return {ok: true, installed: true, panes: Object.keys(SEEN_PANES).length};
    } catch (error) {
      return {ok: false, error: String(error)};
    }
  }

  function exportRecords(panes) {
    return Object.values(panes).map(function (record) {
      return {
        pane: record.pane.toString(),
        topic: record.topic.toString(),
        topic_table: record.topicTable ? record.topicTable.toString() : undefined,
        original: record.original,
        translation: record.translation
      };
    });
  }

  function restoreSaved(records, window) {
    try {
      if (!INSTALLED) throw Error('effect title hook not installed');
      if (!Array.isArray(records)) throw Error('effect title records missing');
      PAUSED = true;
      var adopted = 0;
      records.forEach(function (item) {
        try {
          if (!item || typeof item.pane !== 'string' || typeof item.topic !== 'string'
              || typeof item.original !== 'string' || typeof item.translation !== 'string') return;
          var pane = ptr(item.pane), topic = ptr(item.topic);
          if (pane.isNull() || topic.isNull()) return;
          var topicTable = typeof item.topic_table === 'string' ? verifiedTopicTable(ptr(item.topic_table)) : null;
          var record = {pane: pane, topic: topic, topicTable: topicTable,
                        original: item.original, translation: item.translation};
          if (!ownsCaption(record)) return;
          // The UI thread checks the current string before any restoration.
          PANEMAP[pane.toString()] = record;
          SEEN_PANES[pane.toString()] = true;
          adopted++;
        } catch (e) { recordError(e); }
      });
      var result = queueRestore(window);
      result.adopted = adopted;
      return result;
    } catch (error) {
      return {ok: false, error: String(error)};
    }
  }

  var api = {
    aelocTitleStart: function (profile, real, translations, titleNames, scope, window) {
      return start(profile, real, translations, titleNames, scope, window);
    },
    aelocTitleEnable: function (enabled) {
      try {
        if (!INSTALLED) throw Error('effect title hook not installed');
        PAUSED = !enabled;
        if (PAUSED) PENDING_PANES = Object.create(null);
        return {ok: true, paused: PAUSED, panes: Object.keys(SEEN_PANES).length,
                presentation: presentedTitle};
      } catch (error) { return {ok: false, error: String(error)}; }
    },
    aelocTitleRestore: function (window) {
      try {
        if (!INSTALLED) return {ok: true, pending: 0, restored: 0, adopted: 0,
                                restored_panes: 0, panes: 0};
        return queueRestore(window);
      } catch (error) { return {ok: false, error: String(error)}; }
    },
    aelocTitleRestoreSaved: function (records, window) {
      return restoreSaved(records, window);
    },
    aelocTitleExport: function () {
      return {ok: true, records: exportRecords(PANEMAP)};
    },
    aelocTitleJournal: function () {
      var candidates = exportRecords(PENDING_PANES);
      return {ok: true, pending: candidates.length !== 0,
              records: exportRecords(PANEMAP).concat(candidates)};
    },
    aelocTitleApprove: function (records) {
      if (!INSTALLED || PAUSED || !Array.isArray(records)) {
        return {ok: false, error: 'effect title approval unavailable'};
      }
      var approved = 0;
      records.forEach(function (item) {
        var record = PENDING_PANES[item.pane];
        if (!record || record.topic.toString() !== item.topic
            || (record.topicTable ? record.topicTable.toString() : undefined) !== item.topic_table
            || record.original !== item.original
            || record.translation !== item.translation) return;
        record.approved = true;
        approved++;
      });
      if (approved) wakeUI(MAIN_WINDOW);
      return {ok: true};
    },
    aelocTitleStats: function () {
      return {ok: true, installed: INSTALLED, paused: PAUSED,
              panes: Object.keys(SEEN_PANES).length, nameCalls: st.nameCalls, nameDisplayed: st.nameDisplayed,
              namePatched: st.namePatched, nameErrors: st.nameErrors,
              nameErr: st.nameErr, nameSample: st.nameSample,
              pending: PAUSED ? Object.keys(PANEMAP).length : Object.keys(PENDING_PANES).length,
              wake: {posted: wakePosted, read: wakeRead, window: wakeWindow.toString(),
                     restoreBlock: restoreBlock},
              pauseSetName: st.pauseSetName, scopedTitlePath: st.scopedTitlePath || null};
    },
    aelocTitlePresentation: function () {
      if (!INSTALLED) return null;
      return PAUSED ? readPausedTitle : presentedTitle;
    },
    aelocTitleStop: function () {
      PAUSED = true;
      if (Object.keys(PANEMAP).length) return {ok: false, error: 'effect title restore required'};
      resetHook();
      return {ok: true};
    }
  };
  var merged = {};
  var existing = rpc.exports;
  if (existing && typeof existing === 'object') {
    for (var key in existing) {
      if (Object.prototype.hasOwnProperty.call(existing, key)) merged[key] = existing[key];
    }
  }
  for (var name in api) {
    if (Object.prototype.hasOwnProperty.call(api, name)) merged[name] = api[name];
  }
  rpc.exports = merged;
})();
