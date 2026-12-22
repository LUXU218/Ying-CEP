"use strict";

// Each action names the Rust command followed by the only body fields it accepts.
const actions = {
  plugins: {
    scan: ["start-plugin-scan"],
    toggle: ["plugin-selection", "id"],
    "select-third-party": ["plugin-selection"],
    clear: ["plugin-selection"],
    channels: ["set-plugin-channels", "id", "effect", "language"],
  },
  channels: {
    set: ["set-channels", "effect", "language"],
    toggle: ["set-channel-auto", "kind", "on"],
  },
  dictionary: {
    save: ["save-word", "key", "zh"],
    "save-scoped": ["save-scoped-word", "key", "zh"],
    "preview-pack": ["preview-pack", "path"],
    "import-pack": ["import-pack", "path"],
    "export-pack": ["export-pack", "path"],
    "import-backup": ["import-dictionary-backup", "path"],
    "export-backup": ["export-dictionary-backup", "path"],
    clear: ["clear-dictionary"],
    undo: ["undo-clear-dictionary"],
  },
  names: { save: ["save-name", "key", "zh"] },
  "effect-options": { save: ["save-effect-option", "effect", "parameter", "en", "zh"] },
  translation: {
    start: ["translate", "names"],
    cancel: ["cancel-translation"],
    edit: ["edit-draft", "key", "zh"],
    accept: ["accept-draft"],
    discard: ["discard-draft"],
  },
  "translation-settings": {
    bundled: ["configure-cep-bundled"],
    save: ["save-translation-settings", "config", "key"],
    test: ["test-translation-connection"],
    connection: ["translation-connection-state"],
    "restore-key": ["restore-translation-key"],
  },
  capture: {
    configure: ["set-auto-translation", "enabled"],
    translate: ["translate-composition"],
    lock: ["lock-auto-translation", "batchId", "kind", "effect", "parameter", "en", "zh"],
    undo: ["undo-auto-translation", "batchId"],
  },
  panels: {
    scan: ["panel", "path"], select: ["panel", "index"], extract: ["panel"],
    translate: ["panel", "labels"], save: ["panel", "words"], "choose-signer": ["panel", "path"],
    preview: ["panel", "selected", "words", "output"],
    commit: ["panel"], "cancel-review": ["panel"], restore: ["panel"],
  },
  migration: {
    dictionary: ["import-dictionary-backup", "path"],
    translation: ["import-translation-profile", "path"],
  },
  effects: {
    catalog: ["picker-catalog", "effects"],
    open: ["picker-open"], dismiss: ["picker-dismiss"],
    view: ["picker-view", "query", "selected", "favorites_only", "layer", "favorites", "recent"],
    add: ["picker-add", "id"], remove: ["picker-remove", "index"],
  },
};

const prefix = "/localization/";
const routes = new Map([["/dictionary", ["GET"]]]);
for (const name of ["status", "coverage"]) routes.set(prefix + name, ["GET"]);
for (const name of ["start", "stop", "resolve-terms", "visual-effects", "explain", "audit"]) routes.set(prefix + name, ["POST"]);
for (const name of Object.keys(actions)) {
  routes.set(prefix + name, name === "channels" || name === "migration" ? ["POST"] : ["GET", "POST"]);
}
const searchRoutes = new Set(["/dictionary", "/localization/dictionary", "/localization/names",
  "/localization/effect-options", "/localization/effects", "/localization/capture"]);
const routeFor = pathname => routes.get(pathname) || [];
const allowsQuery = pathname => searchRoutes.has(pathname);
const failure = (status, code, message) => Object.assign(new Error(message), { status, code });
const modelFailure = message => failure(503, "bundled_translation_unavailable", message);
const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function invalid(message = "汉化操作或参数无效。") {
  throw failure(400, "invalid_localization_request", message);
}

function pickerFields(query = "") {
  return { query, selected: false, favorites_only: false, layer: false, favorites: [], recent: [] };
}

const trimmed = value => typeof value === "string" ? value.trim() : "";
const termKey = value => trimmed(value).toLowerCase();
const scopeOf = (match, name) => [termKey(match), termKey(name)].filter(Boolean);
const matchesScope = (row, ids, param) => !row.owner || !ids.length ||
  ids.includes(row.owner) && (!param || row.parameter === param);

function indexDictionary(rows, { wanted, titles, excludeParams } = {}) {
  const words = new Map();
  function add(index, key, pair) {
    const matches = index.get(key);
    if (matches) matches.push(pair);
    else index.set(key, [pair]);
  }
  for (const row of rows) {
    if (excludeParams && row.scopeKey?.startsWith("param\x1f")) continue;
    const original = row.key.trim(), translation = row.zh.trim();
    if (!original || !translation || original === translation) continue;
    const source = original.toLowerCase(), target = translation.toLowerCase();
    if (wanted && !wanted.has(source) && !wanted.has(target)) continue;
    const [kind, owner, parameter] = row.scopeKey?.split("\x1f") || [];
    const title = kind === "title" || row.kind === "内置效果";
    if (title ? !titles || source === target : kind && kind !== "param") continue;
    const index = title ? titles : words;
    const pair = { original, translation, owner: termKey(owner || (title ? row.scopeLabel : "")), parameter: termKey(parameter) };
    add(index, source, pair);
    if (target !== source) add(index, target, pair);
  }
  return words;
}

function resolveTerm(index, term, effectIds = [], parameter) {
  const key = termKey(term);
  let best = -1, pair;
  for (const row of index.get(key) || []) {
    if (!matchesScope(row, effectIds, parameter)) continue;
    // Prefer a scoped match over a general one, then the source over the translation.
    const scope = row.owner ? (effectIds.length ? 2 : 0) : 1;
    const rank = scope * 2 + Number(row.original.toLowerCase() === key);
    if (rank > best) {
      best = rank;
      pair = { original: row.original, translation: row.translation };
    } else if (rank === best && pair && (pair.original !== row.original || pair.translation !== row.translation)) {
      pair = undefined;
    }
  }
  return pair;
}

function indexCatalogTitles(rows, dictionaryRows, wanted) {
  const matchNames = new Map(), english = new Map(), localized = new Map();
  const fallbacks = [], titles = new Map();
  function add(matchName, original, translation) {
    const pair = { original, translation };
    const en = termKey(original), zh = termKey(translation);
    if (matchName && !matchNames.has(matchName)) matchNames.set(matchName, pair);
    if (!english.has(en)) english.set(en, pair);
    if (!localized.has(zh)) localized.set(zh, pair);
  }
  for (const row of rows) {
    const en = trimmed(row?.en);
    if (!en) continue;
    const zh = trimmed(row.zh), matchName = termKey(row.matchName);
    if (zh && termKey(en) !== termKey(zh)) add(matchName, en, zh);
    else {
      wanted.add(termKey(en));
      fallbacks.push({ en, matchName });
    }
  }
  // Populate aliases after explicit catalog translations so the latter always win.
  const dictionary = indexDictionary(dictionaryRows, { wanted, titles });
  for (const { en, matchName } of fallbacks) {
    const name = termKey(en);
    const scope = [matchName, name].filter(Boolean);
    const pair = resolveTerm(titles, en, scope) || resolveTerm(dictionary, en, scope);
    if (pair && termKey(pair.original) === name && termKey(pair.translation) !== name) {
      add(matchName, en, pair.translation);
    }
  }
  return { matchNames, english, localized, dictionary };
}

function auditRows(effects, wanted) {
  if (!Array.isArray(effects)) invalid("请提供工程效果清单。");
  const rows = new Map();
  for (const effect of effects) {
    const { name, matchName, missing, parameters } = effect || {};
    if (!termKey(name) || typeof matchName !== "string" || typeof missing !== "boolean" ||
        !Array.isArray(parameters)) invalid("工程效果清单格式无效。");
    const key = matchName.trim() || name.trim();
    if (!rows.has(key)) rows.set(key, { name, matchName, missing, parameters: new Map() });
    const row = rows.get(key);
    row.missing &&= missing;
    for (const term of parameters) {
      if (typeof term !== "string") invalid("工程效果清单格式无效。");
      const normalized = termKey(term);
      if (!normalized || row.parameters.has(normalized)) continue;
      row.parameters.set(normalized, term.trim());
      wanted.add(normalized);
    }
  }
  return rows;
}

function indexEffectTitles(rows) {
  const titles = new Set();
  for (const row of rows) {
    const original = termKey(row.key), translation = termKey(row.zh);
    if (!original || !translation || original === translation) continue;
    const [kind, owner] = row.scopeKey?.split("\x1f") || [];
    if (kind === "title" || row.kind === "内置效果") {
      titles.add(termKey(owner || row.scopeLabel) + "\x1f" + original);
    }
  }
  return titles;
}

function suiteCoverage(effects, titles) {
  const uniqueEffects = new Map(), suites = new Map();
  let translatedEffects = 0;
  for (const row of effects) {
    const name = termKey(row.en), matchName = termKey(row.matchName);
    if (!name || row.nameVerified === false) continue;
    const identity = matchName || name;
    let effect = uniqueEffects.get(identity);
    if (!effect) {
      const label = row.suite?.trim() || row.vendor?.trim() || "未分组";
      const adobe = label === "Adobe 内置" || label === "Adobe 原生效果";
      const id = adobe ? "adobe" : termKey(label).replace(/\s+/g, "-");
      if (!suites.has(id)) suites.set(id, { id, label: adobe ? "Adobe 原生效果" : label, total: 0, translated: 0 });
      effect = { suite: suites.get(id), translated: false };
      uniqueEffects.set(identity, effect);
      effect.suite.total++;
    }
    if (effect.translated) continue;
    const zh = termKey(row.zh);
    if (zh && zh !== name || [matchName, name, ""].some(owner => titles.has(owner + "\x1f" + name))) {
      effect.translated = true;
      effect.suite.translated++;
      translatedEffects++;
    }
  }
  const summaries = [...suites.values()].sort((a, b) => a.id.localeCompare(b.id, "en"))
    .map(suite => ({ ...suite, coverage: suite.translated / suite.total }));
  return { totalEffects: uniqueEffects.size, translatedEffects, suites: summaries };
}

function createRoutes(request, state, model, notes, background = task => { void task(); }) {
  let version, configuring, configured, modelError;
  let autoEnabled = false, nextModelCheck = 0;
  const settings = data => ({ ...data, bundledAvailable: Boolean(model) });
  const fullRows = async command => (await request({ command, query: "" })).rows;
  const dictionaryIndex = async wanted => indexDictionary(await fullRows("dictionary"), { wanted });

  async function plugins() {
    const completed = await request({ command: "poll-plugin-scan" });
    const result = completed.scanned ? completed : await request({ command: "plugin-groups" });
    version = result.aeVersion;
    return result;
  }

  async function catalog() {
    // Plugin names may not be ready during the startup scan. The dictionary remains usable.
    const words = await fullRows("dictionary");
    try {
      const names = await fullRows("names");
      if (!Array.isArray(names)) throw new Error("插件清单格式无效。");
      return { words, names };
    } catch (error) {
      console.warn("AeLocalizer effect catalog unavailable, using dictionary terms", error.message);
      return { words, names: [] };
    }
  }

  async function resolveTerms(terms, effects) {
    if ((terms !== undefined || effects === undefined) && !Array.isArray(terms)) invalid("请提供待查询的词条列表。");
    if (effects !== undefined && !Array.isArray(effects)) invalid("请提供待查询的效果列表。");
    const requested = new Set(terms?.slice(0, 200).filter(termKey));
    const selected = (effects ?? []).slice(0, 200).filter((effect) => {
      if (!effect || typeof effect !== "object" || Array.isArray(effect) ||
          (effect.name !== undefined && typeof effect.name !== "string") ||
          (effect.matchName !== undefined && typeof effect.matchName !== "string")) invalid("效果名称格式无效。");
      return termKey(effect.name) || termKey(effect.matchName);
    });
    if (!requested.size && !selected.length) return { map: {} };

    const { words, names } = await catalog();
    const wanted = new Set([...requested].map(termKey));
    for (const effect of selected) wanted.add(termKey(effect.name));
    const { matchNames, english, localized, dictionary } = indexCatalogTitles(names, words, wanted);
    const catalogPair = key => matchNames.get(key) || english.get(key) || localized.get(key);
    const entries = new Map();
    for (const term of requested) {
      const key = termKey(term);
      const pair = matchNames.get(key) || english.get(key) || resolveTerm(dictionary, term) || localized.get(key);
      if (pair) entries.set(term, pair);
    }
    for (const { name, matchName } of selected) {
      const nameKey = termKey(name), matchKey = termKey(matchName);
      const pair = catalogPair(matchKey) || catalogPair(nameKey) ||
        resolveTerm(dictionary, name, [matchKey, nameKey].filter(Boolean));
      if (pair) {
        if (nameKey) entries.set(name, pair);
        if (matchKey) entries.set(matchName, pair);
      }
    }
    return { map: Object.fromEntries(entries) };
  }

  async function visualEffectTitles(effects) {
    if (!Array.isArray(effects) || effects.some(row => !termKey(row?.match) || !termKey(row.displayName))) {
      invalid("无法读取 AE 中的效果名称。");
    }
    const { words, names } = await catalog();
    const byMatch = new Map(), wanted = new Set(), titles = new Map();
    for (const row of names) {
      if (row.nameVerified !== false && termKey(row.en)) byMatch.set(termKey(row.matchName), row);
    }
    for (const { match, displayName } of effects) {
      wanted.add(termKey(displayName));
      wanted.add(termKey(match));
      wanted.add(termKey(byMatch.get(termKey(match))?.en));
    }
    // 同名插件只用自身和通用词条，避免其他插件的同名效果或参数串译。
    const shared = indexDictionary(words, { wanted, titles, excludeParams: true });
    return effects.map(({ match, displayName }) => {
      const row = byMatch.get(termKey(match));
      const original = row?.en || displayName;
      const scope = [termKey(match), termKey(original)];
      const pair = resolveTerm(titles, original, scope) ||
        (row?.zh && termKey(row.zh) !== termKey(original) ? { original, translation: row.zh } : undefined) ||
        resolveTerm(shared, original, scope);
      const en = pair?.original || original;
      const zh = pair?.translation || resolveTerm(shared, match, scope)?.translation ||
        (/[\u3400-\u9fff]/.test(displayName) && displayName !== en ? displayName : "");
      return { match, en, zh };
    });
  }

  async function auditProject(effects) {
    const wanted = new Set(), rows = auditRows(effects, wanted);
    const index = rows.size ? await dictionaryIndex(wanted) : new Map();
    const missingEffects = [], untranslated = [];
    let totalTerms = 0;
    for (const { name, matchName, missing, parameters } of rows.values()) {
      if (missing) missingEffects.push(name);
      totalTerms += parameters.size;
      const effectIds = scopeOf(matchName, name);
      for (const [key, term] of parameters) {
        if (!index.get(key)?.some(row => matchesScope(row, effectIds))) untranslated.push({ effect: name, matchName, term });
      }
    }
    const translatedTerms = totalTerms - untranslated.length;
    return { totalEffects: rows.size, missingEffects, totalTerms, translatedTerms,
      coverage: totalTerms ? translatedTerms / totalTerms : 0, untranslated };
  }

  async function coverage() {
    // Polling loads the completed startup scan into the Rust service's inventory.
    const scan = await request({ command: "poll-plugin-scan" });
    if (scan.pending && !scan.scanned) throw failure(503, "coverage_scan_pending", "插件清单正在扫描，请稍后刷新覆盖率。");
    return suiteCoverage(await fullRows("names"), indexEffectTitles(await fullRows("dictionary")));
  }

  async function configureBundled(attempt) {
    if (!model) throw modelFailure("未配置随包的本地翻译模型。");
    const { baseUrl, model: modelName, apiKey = "" } = await model();
    if (typeof baseUrl !== "string" || typeof modelName !== "string") throw modelFailure("本地翻译模型未启动。");
    const endpoint = new URL(baseUrl);
    if (endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1" || !endpoint.port) {
      throw modelFailure("本地翻译服务地址无效。");
    }
    // The model runtime can return a new endpoint and key after its process exits.
    if (configured?.baseUrl === baseUrl && configured.model === modelName && configured.apiKey === apiKey) return;
    await request({ command: "configure-cep-bundled", base_url: baseUrl, model: modelName, key: apiKey }, () => {
      attempt.writeDispatched = true;
    });
    configured = { baseUrl, model: modelName, apiKey };
  }

  async function useBundled(operation) {
    if (!configuring) {
      modelError = undefined;
      const attempt = { writeDispatched: false };
      attempt.result = configureBundled(attempt).catch((error) => {
        modelError = error.message || "本地翻译模型启动失败。";
        throw Object.assign(modelFailure(modelError), { cause: error });
      }).finally(() => { configuring = undefined; });
      configuring = attempt;
    }
    const attempt = configuring;
    try { await attempt.result; }
    finally {
      // All waiters must know whether the shared attempt reached the pipe.
      if (operation) operation.sharedWriteDispatched ||= attempt.writeDispatched;
    }
  }

  async function prepareBundled(operation) {
    const config = await request({ command: "translation-settings" });
    if (config.bundledSelected) await useBundled(operation);
  }

  function prepareAutomaticModel() {
    if (!autoEnabled || Date.now() < nextModelCheck) return;
    // Keep localization responsive while a local model is loading or restarting.
    nextModelCheck = Date.now() + 10_000;
    background(() => prepareBundled().catch(error => {
      console.warn("AeLocalizer cannot start automatic translation", error.code || error.name);
    }));
  }

  async function refreshCapture() {
    try {
      const capture = await request({ command: "capture-poll", history: false });
      autoEnabled = capture.enabled;
      nextModelCheck = 0;
      prepareAutomaticModel();
    } catch (error) {
      console.warn("AeLocalizer cannot read automatic translation status", error.code || error.name);
    }
  }

  async function read(pathname, query) {
    const params = query instanceof URLSearchParams ? query : allowsQuery(pathname) ? new URLSearchParams(query) : undefined;
    const term = params?.get("q") || "";
    switch (pathname) {
      case "/dictionary": {
        const { rows } = await request({ command: "cep-dictionary", query: term });
        return rows.slice(0, 100).map(({ key, zh, scopeLabel, kind }) => ({
          original: key, translation: zh, ...(scopeLabel || kind ? { kind: scopeLabel || kind } : {}),
        }));
      }
      case "/localization/status": {
        const status = await state();
        if (status.state === "running" && model) prepareAutomaticModel();
        return status;
      }
      case "/localization/coverage": return coverage();
      case "/localization/plugins": return plugins();
      case "/localization/dictionary": return request({ command: "cep-dictionary", query: term });
      case "/localization/names": return request({ command: "names", query: term,
        ...(params.has("suite") ? { suite: params.get("suite") } : {}) });
      case "/localization/effect-options": {
        const result = await request({ command: "effect-options", includeVerified: true });
        const search = term.toLowerCase(), options = [];
        let total = 0;
        for (const option of result.options) {
          if (!(option.label + " " + option.zh).toLowerCase().includes(search)) continue;
          if (++total <= 100) options.push(option);
        }
        return { ...result, options, total };
      }
      case "/localization/translation": return request({ command: "poll-translation" });
      case "/localization/translation-settings": return settings(await request({ command: "translation-settings" }));
      case "/localization/capture": {
        const data = await request({ command: "capture-poll", history: params.get("view") !== "summary" });
        autoEnabled = data.enabled;
        return { ...data, modelError };
      }
      case "/localization/panels": return request({ command: "panel", action: "state" });
      case "/localization/effects": return request({ command: "picker-view", ...pickerFields(term) });
    }
  }

  async function write(resource, body, operation) {
    const action = body?.action, permitted = actions[resource];
    if (typeof action !== "string" || !own(permitted, action)) invalid();
    const [command, ...keys] = permitted[action];
    if (command === "configure-cep-bundled") {
      await useBundled(operation);
      return settings(await request({ command: "translation-settings" }));
    }
    if (command === "save-translation-settings" || command === "import-translation-profile") {
      if (configuring) await configuring.result.catch(error => {
        console.warn("Previous local translation setup failed before a settings change", error.code || error.name);
      });
      configured = modelError = undefined;
    }
    if (command === "translate" || command === "test-translation-connection" || action === "translate" ||
        command === "set-auto-translation" && body.enabled) await prepareBundled(operation);

    const fields = command === "picker-view" ? { command, ...pickerFields() } : { command };
    for (const key of keys) if (own(body, key)) fields[key] = body[key];
    if (command === "panel" || command === "plugin-selection") fields.action = action;
    if (command === "start-plugin-scan") {
      if (!version) await plugins();
      fields.version = version;
    }
    if (command === "set-channel-auto" &&
        (fields.kind !== "effect" && fields.kind !== "lang" || typeof fields.on !== "boolean")) invalid();
    const deadline = command === "picker-add" || command === "picker-remove" ? body.deadline : undefined;
    const data = await request(fields, undefined, deadline);
    if (command === "set-auto-translation") autoEnabled = data.enabled;
    if (command === "set-channel-auto") return state();
    if (resource === "plugins" || resource === "channels") return plugins();
    return command === "save-translation-settings" ? settings(data) : data;
  }

  return async function handle(method, pathname, body, query, operation) {
    const methods = routeFor(pathname);
    if (!methods.length) return undefined;
    if (!methods.includes(method)) throw failure(405, "method_not_allowed", "此接口不支持该请求方式。");
    if (method === "GET") return read(pathname, query);
    const resource = pathname.slice(prefix.length);
    switch (resource) {
      case "start": {
        const status = await state("start", body?.project);
        // capture-poll can write a completed batch. Only schedule it after start was acknowledged.
        if (status.state === "starting" || status.state === "running") background(refreshCapture);
        return status;
      }
      case "stop": return state("stop", body?.project);
      case "resolve-terms": return resolveTerms(body?.terms, body?.effects);
      case "visual-effects": return visualEffectTitles(body?.effects);
      case "audit": return auditProject(body?.effects);
      case "explain": return notes.explain(body, async details => resolveTerm(
        await dictionaryIndex(new Set([termKey(details.parameterName)])), details.parameterName,
        scopeOf(details.effectMatchName, details.effectName), termKey(details.parameterMatchName),
      ));
      default: return write(resource, body, operation);
    }
  };
}

module.exports = { routeFor, allowsQuery, createRoutes };
