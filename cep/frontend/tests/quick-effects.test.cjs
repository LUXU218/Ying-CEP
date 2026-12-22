"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");
const ts = require("typescript");

function transport(clock = Date) {
  const code = ts.transpileModule(fs.readFileSync(path.resolve(__dirname, "../src/quick-effects-transport.ts"), "utf8"),
    { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
  const exports = {};
  let saved = null;
  vm.runInNewContext(code, { exports, console, TextEncoder, Date: clock, window: { setTimeout, clearTimeout },
    require: () => ({ errorText: e => e.message, loadAppearance: () => ({ theme: "ice", colorMode: "dark" }),
      readJsonPreference: () => saved, writePreference: (_, json) => { saved = JSON.parse(json); } }) });
  return exports;
}

test("a forwarded press predating the open or targeting a pending edit cannot dismiss the picker", async () => {
  let now = 10;
  const { startEffectShortcut } = transport({ now: () => now });
  const lines = new EventEmitter(), messages = [];
  lines.close = () => {};
  const child = Object.assign(new EventEmitter(), { exitCode: 0, stdin: Object.assign(new EventEmitter(),
    { writable: true, write: s => messages.push(JSON.parse(s)), end() {} }) });
  const shortcut = startEffectShortcut({ require: name => name === "child_process"
    ? { spawn: () => child } : { createInterface: () => lines } }, "exe", "root", "profile", 123,
    async () => ({}), async () => ({}), message => assert.fail(message));
  const emit = data => lines.emit("line", JSON.stringify(data));
  emit({ type: "opened", session: 1 });
  now = 20;
  shortcut.outside(11);
  emit({ type: "closed", session: 1 });
  emit({ type: "opened", session: 2 });
  now = 30;
  shortcut.outside(16);
  shortcut.outside(31);
  emit({ type: "request", session: 2, id: "1", command: { action: "add", id: "fx" }, deadline: 500 });
  shortcut.outside(21);
  await new Promise(resolve => setImmediate(resolve));
  shortcut.outside(29);
  assert.deepEqual(messages.filter(row => row.type === "dismiss"),
    [{ type: "dismiss", session: 1 }, { type: "dismiss", session: 2 }]);
  shortcut.stop();
});

test("panel shortcut respects text input, IME composition and other modifiers", () => {
  const { isQuickShortcut } = transport();
  const event = { ctrlKey: true, code: "Space" };
  assert.ok(isQuickShortcut(event));
  for (const extra of [{ repeat: true }, { altKey: true }, { shiftKey: true }, { metaKey: true }, { ctrlKey: false },
    { isComposing: true }, { target: { isContentEditable: true } }, { target: { closest: () => ({}) } }]) {
    assert.equal(isQuickShortcut({ ...event, ...extra }), false);
  }
});

test("summon is acknowledged, coalesces repeated clicks, resolves script by ID and reports process exit", async () => {
  const { startEffectShortcut, loadPreference } = transport();
  const lines = new EventEmitter(), messages = [], calls = [], errors = [];
  const emit = data => lines.emit("line", JSON.stringify(data));
  lines.close = () => {};
  const child = Object.assign(new EventEmitter(), { exitCode: 1, stdin: Object.assign(new EventEmitter(),
    { writable: true, write: s => messages.push(JSON.parse(s)), end() {} }) });
  const shortcut = startEffectShortcut({ require: name => name === "child_process" ? { spawn(exe, args, options) {
    assert.deepEqual([...args], ["123", "root", "profile"]);
    assert.equal(options.cwd, "root");
    return child;
  } } : { createInterface: () => lines } }, "exe", "root", "profile", 123,
  async (route, method, data) => { calls.push([route, method, data.id]); return { path: "C:/Scripts/test.jsx" }; },
  async (method, data) => { calls.push([method, data.path]); return { opened: "file" }; }, text => errors.push(text));
  const first = shortcut.summon();
  assert.equal(first, shortcut.summon());
  assert.deepEqual(messages, [{ type: "summon", session: 0 }]);
  emit({ type: "opened", session: 1 });
  await first;
  assert.deepEqual([...loadPreference().dock.visible], ["effects", "scripts", "favorites"]);
  emit({ type: "preference", session: 1, preference: {
    favorites: ["fx:1"], recent: [], dock: { side: "left", visible: ["favorites"] }
  } });
  emit({ type: "request", session: 1, deadline: Date.now() + 12000, id: "1", command: { action: "runScript", id: "script:1", path: "C:/outside.jsx" } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [["/quick-effects/resolve-script", "POST", "script:1"], ["runScript", "C:/Scripts/test.jsx"]]);
  assert.deepEqual(messages.at(-1), { type: "reply", session: 1, id: "1", result: { applied: "script:1" } });
  assert.equal(loadPreference().recent[0], "script:1");
  assert.equal(loadPreference().favorites[0], "fx:1");
  assert.equal(loadPreference().dock.side, "left");
  assert.deepEqual([...loadPreference().dock.visible], ["favorites"]);
  const pending = shortcut.summon();
  child.emit("exit", 1);
  await assert.rejects(pending, /退出码 1/);
  assert.equal(shortcut.closed, true);
  assert.deepEqual(errors, []);
});

test("native React picker keeps focus without layers, filters and runs scripts, and records successful effect edits", t => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || os.tmpdir(), "picker-browser-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = [process.env.AELOC_CEP_TEST_BROWSER, ...[process.env["ProgramFiles(x86)"], process.env.ProgramFiles]
    .filter(Boolean).flatMap(dir => ["Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"]
      .map(file => path.join(dir, file))), "/usr/bin/chromium", "/usr/bin/google-chrome"].find(file => file && fs.existsSync(file));
  assert.ok(browser, "A local Edge or Chromium installation is required");
  require("esbuild").buildSync({ bundle: true, jsx: "automatic", outfile: path.join(root, "test.js"),
    stdin: { resolveDir: path.resolve(__dirname, "../src"), contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {flushSync} from 'react-dom';
      import {NativeQuickEffectWindow,QuickEffectPreview,searchPicker} from './quick-effects';
      const view=new EventTarget(), commands=[], saved=[], checks=[];
      const check=(ok,what)=>{ if(!ok)throw Error(what);checks.push(what) };
      const send=data=>view.dispatchEvent(new MessageEvent('message',{data}));
      let canApply=false, applied, fail=true, closed=0, active=0, delayed, cancelId;
      const originalTimeout=window.setTimeout.bind(window);
      let expire;
      window.setTimeout=(fn,ms,...args)=>{
        if(ms===12000)expire=fn;
        return originalTimeout(fn,ms,...args);
      };
      const fx={match:'ADBE Gaussian Blur 2',zh:'高斯模糊',en:'Gaussian Blur',detail:'Blur & Sharpen 测试',pinYin:'gaosimohu',initials:'gsmh'};
      const scripts=[{id:'script:x',category:'scriptui',fileName:'曲线.jsxbin',name:'曲线',source:'测试安装目录',initials:'qx',pinYin:'quxian'},
        {id:'script:y',category:'script',fileName:'Demo.jsx',name:'Demo',source:'测试用户目录'}];
      const composition=[];
      view.postMessage=m=>{
        if(m.session!==active)throw Error('missing sender session: '+m.type);
        if(m.type==='cancel')cancelId=m.id;
        if(m.type==='close')closed++;
        if(m.type==='composition')composition.push(m.composing);
        if(m.type==='preference')saved.push(m.preference);
        if(m.type!=='request')return;
        const c=m.command;commands.push(c);
        if(c.action==='add'){
          if(!Number.isSafeInteger(m.deadline))throw Error('missing deadline');
          applied=c.id; delayed=m; return;
        }
        const error=c.action==='runScript' && fail?'执行异常':active===5 && c.action==='catalog'?'效果目录读取失败':undefined;
        const result={scripts,catalog:[fx],view:{canApply,busy:false,results:[],applied},runScript:{applied:c.id}}[c.action]||{};
        send({type:'reply',session:m.session,id:m.id,result,error});
      };
      const root=createRoot(document.querySelector('main'));
      flushSync(()=>root.render(React.createElement(NativeQuickEffectWindow,{view})));
      const settle=()=>new Promise(resolve=>setTimeout(resolve,80));
      const open=async session=>{
        active=session;
        send({type:'open',session,preference:{favorites:[],recent:[]},colorMode:'light'});
        await settle();
      };
      const input=()=>document.querySelector('input');
      const search=async value=>{
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input(),value);
        input().dispatchEvent(new Event('input',{bubbles:true}));
        await settle();
      };
      const key=key=>input().dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true}));
      const buttons=()=>[...document.querySelectorAll('.quick-effect-result')];
      const tabs=()=>document.querySelectorAll('.quick-effect-tabs button');
      (async()=>{
        await open(1);
        check(input()===document.activeElement && closed===0,'focus');
        const compact=()=>buttons().length===0 && !document.querySelector('.quick-effect-drawer,.quick-effect-tabs,.quick-effect-error,.quick-effect-clear')
          && document.querySelector('.quick-effect-dock').offsetHeight===0
          && document.querySelector('.quick-effects').offsetHeight===document.querySelector('.quick-effect-search-wrap').offsetHeight;
        check(compact(),'empty picker');
        const bareSearch=()=>!document.querySelector('.quick-effect-search-wrap button:not(.quick-lens),.quick-dismiss,.quick-effect-clear') &&
          !document.querySelector('.quick-effects').innerText.includes('Esc') && !input().nextElementSibling;
        check(bareSearch(),'empty search has no trailing controls or escape legend');
        await search('   ');key('Enter');await settle();
        check(compact() && !commands.some(c=>['add','runScript'].includes(c.action)),'space cannot trigger first match');
        await search('测试');
        check(bareSearch(),'filled search has no trailing controls or escape legend');
        check(buttons().length===1 && buttons()[0].textContent.includes('高斯模糊') && tabs()[1].dataset.tip==='脚本 · 2','scripts collapsed');
        const dock=document.querySelector('.quick-effect-dock');
        const gear=dock.querySelector('[aria-label="底栏设置"]');
        function checkDock(side,labels,count){
          const icons=[...dock.querySelectorAll('button')].map(b=>b.getBoundingClientRect()).sort((a,b)=>a.left-b.left);
          const bounds=dock.getBoundingClientRect();
          const left=icons[0].left-bounds.left, right=bounds.right-icons.at(-1).right;
          check([...tabs()].map(b=>b.ariaLabel).join(',')===labels &&
            [...dock.querySelectorAll('button')].every(b=>b.querySelector('svg') && !b.innerText.includes(b.ariaLabel)) &&
            dock.innerText.trim()==='' && icons.length===count && gear &&
            icons.every((r,i)=>r.top===icons[0].top && (!i || icons[i-1].right<=r.left)) &&
            left>=0 && right>=0 && (side==='right'?right<left:left<right) &&
            bounds.top>=document.querySelector('.quick-effect-results').getBoundingClientRect().bottom,'icon filters below results '+side);
        }
        checkDock('right','效果,脚本,收藏',4);
        const press=button=>flushSync(()=>button.click());
        const configure=name=>{
          const button=[...document.querySelectorAll('.quick-dock-settings button')].find(b=>b.innerText===name);
          check(!!button,'settings option '+name);
          press(button);
        };
        press(gear);
        for(const name of ['靠左','效果','脚本','收藏'])configure(name);
        checkDock('left','',1);
        check(saved.at(-1).dock.visible.length===0 && saved.at(-1).dock.side==='left','settings alone remains accessible');
        for(const name of ['全部','效果','脚本','收藏','当前图层','已选插件'])configure(name);
        press(gear);
        checkDock('left','全部,效果,脚本,收藏,当前图层',7);
        check(document.activeElement===input() && !document.querySelector('.quick-dock-settings'),'settings closed');
        const plugin=dock.querySelector('.quick-plugin-filter');
        plugin.click();await settle();
        check(plugin.ariaPressed==='true' && commands.at(-1).selected===true,'plugin filter remains available');
        plugin.click();await settle();
        check(plugin.ariaPressed==='false' && commands.at(-1).selected===false,'reset plugin filter');
        press(tabs()[4]);
        check(!buttons().length && tabs()[4].ariaPressed==='true','layer filter active');
        press(gear);
        configure('当前图层');
        check(buttons().length===1 && tabs()[1].ariaPressed==='true','hiding active scope clears it');
        press(gear);
        press(document.querySelector('.quick-effect-results .icon-button'));
        check(saved.at(-1).favorites[0]===fx.match && saved.at(-1).dock.side==='left','bookmark retains layout');
        tabs()[0].click();await settle();
        check(buttons().length===3,'browse');
        for(const query of ['ADBE Gaussian','Blur','Sharpen','高斯','gsmh','gaosimohu','gb'])
          check(searchPicker([fx],query,'all',{favorites:[],recent:[]}).length===1,query);
        check(searchPicker([fx],'','all',{favorites:[fx.match],recent:[]}).length===0,'empty favorite');
        check(searchPicker([fx,{...fx,match:'b'}],'Blur','all',{favorites:['b'],recent:[fx.match]})[0].match==='b','priority');
        document.querySelector('.quick-lens[aria-label="清空输入"]').click();await settle();
        check(compact() && document.activeElement===input(),'clear');
        await search('测试');
        check(buttons().length===1 && tabs()[1].ariaPressed==='true','effects after clear');
        buttons()[0].click();await settle();
        check(document.body.textContent.includes('请先在 AE 中选中至少一个图层') && closed===0,'no layer');
        send({type:'focus',session:1});await settle();
        check(compact() && input().value==='' && document.activeElement===input(),'summon clears query and warning');
        await search('测试');
        tabs()[1].click();await settle();
        check(buttons().length===1,'effect filter');
        tabs()[2].click();await settle();
        check(buttons().length===2 && buttons()[0].textContent.includes('面板脚本'),'scripts');
        key('ArrowDown');await settle();key('Enter');await settle();
        check(commands.at(-1).id==='script:y' && document.body.textContent.includes('执行异常') && closed===0,'error');
        fail=false;key('ArrowUp');await settle();key('Enter');await settle();
        check(commands.at(-1).id==='script:x' && closed===1 && saved.at(-1).recent[0]==='script:x','open panel');
        canApply=true;await open(2);await search('Blur');buttons()[0].click();await settle();
        expire();await settle();
        check(delayed && cancelId===delayed.id && document.body.textContent.includes('待确认'),'write pending');
        send({type:'reply',session:1,id:delayed.id,result:{}});
        send({type:'close',session:1});
        await settle();
        check(input() && buttons()[0].disabled && closed===1,'ignore stale reply and close');
        key('Enter');buttons()[0].click();await settle();
        check(commands.filter(c=>c.action==='add').length===1,'no duplicate');
        send({type:'reply',session:2,id:delayed.id,result:{}});
        await settle();
        check(closed===2 && saved.at(-1).recent[0]===fx.match,'effect');
        applied=undefined;
        await open(3);await search('高斯');
        input().dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
        key('Escape');
        input().dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));
        input().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,isComposing:true}));
        input().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,keyCode:229}));
        check(closed===2 && composition.join(',')==='true,false','IME keeps picker open');
        key('Escape');
        check(closed===3,'escape from input');
        await open(4);
        check(compact() && !input().value,'reopen compact');
        input().blur();
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        check(closed===4,'escape from document');
        send({type:'close',session:4});
        document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
        check(closed===4,'ignore escape when hidden');
        await open(5);
        check(compact(),'no warning drawer before input');
        await search('模糊');
        check(document.body.textContent.includes('效果目录读取失败'),'warning while querying');
        await search('');
        check(compact(),'clear hides persistent warning');
        const previewActions=[];
        const adapter={request:async (path,method,body)=>{
          previewActions.push(body.action);
          return {results:[fx],busy:false,error:false,canApply:true};
        }};
        flushSync(()=>root.render(React.createElement(QuickEffectPreview,{adapter})));
        const summon=()=>flushSync(()=>window.dispatchEvent(new KeyboardEvent('keydown',{code:'Space',key:' ',ctrlKey:true})));
        summon();
        check(compact(),'preview starts compact');
        await search('Blur');
        check(buttons().length===1,'preview query');
        flushSync(()=>key('Escape'));
        check(previewActions.includes('dismiss') && !input(),'preview dismisses immediately');
        summon();
        check(compact() && !input().value,'rapid preview reopen');
        document.body.dataset.checks='passed';
      })().catch(error=>document.body.dataset.error=error.message+' after '+checks.join(','));
    ` } });
  fs.writeFileSync(path.join(root, "index.html"), '<meta charset="utf-8"><link rel="stylesheet" href="test.css"><main></main><script src="test.js"></script>');
  const dom = execFileSync(browser, ["--headless=new", "--no-first-run", "--disable-gpu", "--disable-background-networking",
    "--virtual-time-budget=3000", "--user-data-dir=" + path.join(root, "profile"), "--dump-dom", pathToFileURL(path.join(root, "index.html")).href],
  { encoding: "utf8", timeout: 20000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  assert.match(dom, /data-checks="passed"/);
});

test("queued writes expire or cancel before dispatch and stale sessions cannot execute or update preferences", async () => {
  let now = Date.now();
  const { startEffectShortcut, loadPreference } = transport({ now: () => now });
  const lines = new EventEmitter(), messages = [], calls = [], reports = [];
  const emit = data => lines.emit("line", JSON.stringify(data));
  lines.close = () => {};
  const child = Object.assign(new EventEmitter(), { exitCode: 0, stdin: Object.assign(new EventEmitter(),
    { writable: true, write: s => messages.push(JSON.parse(s)), end() {} }) });
  let release;
  const turn = () => new Promise(resolve => setImmediate(resolve));
  const shortcut = startEffectShortcut({ require: name => name === "child_process" ? { spawn: () => child } :
    { createInterface: () => lines } }, "exe", "root", "profile", 123, async (route, method, body) => {
    calls.push(body.action || route);
    if (route.endsWith("catalog") || route.endsWith("resolve-script") || body.action === "add")
      return new Promise(resolve => { release = resolve; });
    return {};
  }, async () => { calls.push("host"); return {}; }, text => reports.push(text));
  const request = (id, action, session, deadline = Date.now() + 12000) =>
    emit({ type: "request", session, id, deadline, command: { action, id: "script:x" } });
  const pending = shortcut.summon();
  emit({ type: "activationFailed", session: 1 });
  await assert.rejects(pending, /前台焦点/);
  assert.equal(shortcut.closed, false);
  emit({ type: "opened", session: 2 });
  request("catalog", "catalog", 2);
  await turn();
  request("cancel", "remove", 2);
  emit({ type: "cancel", session: 2, id: "cancel" });
  assert.match(messages.at(-1).error, /未执行/);
  request("late", "add", 2, now + 500);
  now += 501;
  release([]);
  await turn();
  assert.match(messages.at(-1).error, /过期/);
  assert.deepEqual(calls, ["/quick-effects/catalog"]);
  request("script", "runScript", 2);
  await turn();
  emit({ type: "closed", session: 2 });
  emit({ type: "opened", session: 3 });
  emit({ type: "closed", session: 2 });
  emit({ type: "opened", session: 2 });
  release({ path: "C:/Scripts/old.jsx", menuUnique: true });
  for (const session of [undefined, 2]) {
    request("old", "remove", session);
    emit({ type: "preference", session, preference: { favorites: ["stale"] } });
  }
  await turn();
  assert.deepEqual(calls, ["/quick-effects/catalog", "/quick-effects/resolve-script"]);
  assert.equal(loadPreference().favorites.length, 0);
  assert.equal(loadPreference().recent.length, 0);
  request("sent", "add", 3);
  await turn();
  emit({ type: "cancel", session: 3, id: "sent" });
  request("again", "add", 3);
  assert.match(messages.at(-1).error, /待确认/);
  release({});
  await turn();
  assert.equal(calls.filter(id => id === "add").length, 1);
  assert.deepEqual(messages.at(-1), { type: "reply", session: 3, id: "sent", result: {} });
  assert.deepEqual(reports, []);
  shortcut.stop();
});
