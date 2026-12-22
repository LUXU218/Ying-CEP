"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { execFileSync } = require("node:child_process");

test("library batches preview samples, stops after the current item and applies only the selected effect", t => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || process.env.TEMP || require("node:os").tmpdir(), "library-browser-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = [process.env.AELOC_CEP_TEST_BROWSER, ...[process.env["ProgramFiles(x86)"], process.env.ProgramFiles]
    .filter(Boolean).flatMap(dir => ["Microsoft/Edge/Application/msedge.exe", "Google/Chrome/Application/chrome.exe"]
      .map(file => path.join(dir, file))), "/usr/bin/chromium", "/usr/bin/google-chrome"].find(file => file && fs.existsSync(file));
  assert.ok(browser, "A local Edge or Chromium installation is required");
  require("esbuild").buildSync({ bundle: true, jsx: "automatic", outfile: path.join(root, "test.js"),
    stdin: { resolveDir: path.resolve(__dirname, "../src"), loader: "jsx", contents: `
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import './styles.css'
      import { Library } from './library'
      const calls = [], checks = []
      const rows = ['A.ffx','B.aelocpreset'].map(name => ({ id:name, kind:'preset', path:'E:/'+name, name, tags:[] }))
      const effects = ['Blur','Glow'].map(name => ({ id:name, effectMatch:name, kind:'preset', path:'', name, tags:[] }))
      const selection = { layers:[{ id:1, name:'目标' }] }
      let pause, first = true
      const adapter = {
        assetUrl: path => path, selection: async () => selection,
        async host(method, args) {
          calls.push({ method, ...args })
          if (method === 'visualEffects') return effects.map(({effectMatch:match}) => ({ match, displayName:match, category:'FX' }))
          if (method === 'pickFiles') return { paths:[args.kind === 'image' ? 'E:/bg.jpg' : 'E:/clip.mov'] }
          if (method === 'applyLayerPreset') return { applied:1 }
          if (method === 'renderPresetPreview' && first) {
            first = false
            await new Promise(resolve => { pause = resolve })
          }
          return { path: args.outputPath }
        },
        async request(route, method, body) {
          if (route === '/library') return { items:rows, directories:{} }
          if (route === '/library/effects') return effects.filter(item => body.matches.includes(item.effectMatch))
          if (route === '/localization/visual-effects') return [{match:'Blur',zh:'模糊',en:'Blur'}, {match:'Glow',zh:'发光',en:'Glow'}]
          if (route === '/library/preview-source') return body
          if (route === '/library/presets/read') return { preset:{version:1, effects:[{matchName:'FX'}], transforms:[]} }
          if (route === '/workspace/paths') return { paths:['tmp1','tmp2'] }
          if (route === '/library/thumbnail') return { path:null }
          if (route === '/library/preview') return { kind:'preset', mediaKind:'image', path:'data:,' }
          if (route === '/library/render-preset-preview' || route === '/library/save-preset-image') {
            const item = [...rows,...effects].find(row => row.id === body.id)
            if (item.effectMatch !== body.effectMatch) throw Error('identity')
            return { item:{ ...item, ...body.source, presetImagePath:'data:,' } }
          }
          throw Error(route)
        }
      }
      const main = document.querySelector('main')
      const root = createRoot(main)
      const settle = () => new Promise(resolve => setTimeout(resolve, 38))
      const check = (ok, name) => { if (!ok) throw Error(name); checks.push(name) }
      async function click(target) {
        const node = typeof target === 'string' ? [...main.querySelectorAll('button')].find(node => node.textContent.trim() === target) : target
        if (!node || node.disabled) throw Error('无法点击 ' + target)
        flushSync(() => node.click())
        await settle()
      }
      const cards = () => main.querySelectorAll('.library-asset-button')
      const renders = () => calls.filter(c => c.method === 'renderPresetPreview')
      ;(async () => {
        flushSync(() => root.render(<Library adapter={adapter} ready selection={selection} canRenderPresetPreview />))
        await settle()
        await click('预设')
        await click('批量渲染')
        await click('全选当前结果')
        await click('换素材')
        await click('加背景')
        check(main.scrollWidth <= main.clientWidth, '窄面板')
        await click('渲染动效')
        check(renders()[0].presetPath === 'E:/A.ffx' && renders()[0].backgroundPath === 'E:/bg.jpg' && renders()[0].samplePath === 'E:/clip.mov', '原生预设与素材')
        await click('停止')
        pause()
        await settle()
        check(renders().length === 1 && main.querySelectorAll('.preview-check:checked').length === 1, '保留未渲染项')
        await click('渲染动效')
        check(renders()[1].preset.effects[0].matchName === 'FX', '图层预设')
        await click('退出多选')
        await click(main.querySelector('.library-zoom'))
        check(main.textContent.includes('bg.jpg') && main.querySelector('[aria-label="示例素材类型"]').value === 'video:E:/clip.mov', '重新打开素材')
        await click('效果')
        check(cards().length === 2 && [...cards()].some(card => card.textContent.includes('发光Glow')), '双语效果')
        await click('批量渲染')
        await click(main.querySelector('.preview-check'))
        await click(cards()[1])
        await click('截参考图')
        const frames = calls.filter(c => c.method === 'capturePresetFrame')
        check(frames.length === 2 && frames.every(c => c.effectMatch && !c.presetPath && !c.preset), '效果批量预览')
        check(!calls.some(c => c.method.startsWith('apply')), '渲染不应用')
        await click('退出多选')
        await click(main.querySelector('.library-zoom'))
        await click('对比前后')
        const [before, after] = calls.slice(-2)
        check(before.beforePreset && !after.beforePreset && before.effectMatch === after.effectMatch, '同帧效果对比')
        await click('应用效果')
        const applied = calls.at(-1)
        check(applied.method === 'applyLayerPreset' && applied.selection === selection && applied.preset.effects[0].matchName === after.effectMatch && !applied.backgroundPath, '应用效果')
        const appliedCount = calls.filter(c => c.method.startsWith('apply')).length
        await click(main.querySelector('.library-detail-close'))
        await click(cards()[1])
        const direct = calls.filter(c => c.method.startsWith('apply'))
        check(direct.length === appliedCount + 1 && direct.at(-1).preset.effects[0].matchName !== after.effectMatch, '单击其他效果只应用一次')
        await click('预设')
        for (let index=0; index<505; index++) {
          const name='Vendor FX '+index
          effects.push({ id:name, name, kind:'preset', path:'', tags:[], effectMatch:name })
        }
        await click('效果')
        check(cards().length < effects.length && main.textContent.includes('507 个效果'), '完整清单按需展示')
        const search = main.querySelector('input[type=search]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search,'vendor fx 504')
        search.dispatchEvent(new Event('input',{ bubbles:true }))
        await settle()
        check(cards().length === 1 && cards()[0].textContent.includes('Vendor FX 504'), '未翻译的后续分批效果仍可搜索')
        document.body.dataset.checks = 'passed'
      })().catch(error => document.body.dataset.error = error.message + ' after ' + checks.join(','))
    ` } })
  const file = path.join(root, "index.html");
  fs.writeFileSync(file, '<meta charset="utf-8"><link rel="stylesheet" href="test.css"><main style="width:290px;height:600px"></main><script src="test.js"></script>');
  const dom = execFileSync(browser, ["--headless=new", "--no-first-run", "--disable-gpu", "--disable-background-networking",
    "--virtual-time-budget=3000", "--user-data-dir=" + path.join(root, "profile"), "--dump-dom", pathToFileURL(file).href],
  { encoding: "utf8", timeout: 20000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  assert.match(dom, /data-checks="passed"/, dom.match(/data-error="([^"]*)"/)?.[1] || dom.slice(0, 500));
});
