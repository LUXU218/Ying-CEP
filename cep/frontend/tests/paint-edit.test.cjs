'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

test('智能点选跨区域预览与保存、容差撤销和高倍缩放下的单区域轮廓编辑', t => {
  const root = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || require('node:os').tmpdir(), 'paint-edit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const browser = [process.env.AELOC_CEP_TEST_BROWSER, ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .filter(Boolean).flatMap(dir => ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']
      .map(file => path.join(dir, file))), '/usr/bin/chromium', '/usr/bin/google-chrome'].find(file => file && fs.existsSync(file));
  assert.ok(browser, '需要本机 Edge 或 Chromium');
  require('esbuild').buildSync({ bundle: true, jsx: 'automatic', outfile: path.join(root, 'paint.js'),
    stdin: { resolveDir: path.resolve(__dirname, '../src'), loader: 'jsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { flushSync } from 'react-dom'
      import './styles.css'
      import './media.css'
      import '../../media/matte-coverage.cjs'
      import { brushSurface } from './matte-editor'
      import { blank, change, paintPlan } from './paint-track'

      const main = document.querySelector('main'), root = createRoot(main)
      const input = document.createElement('canvas')
      input.width = 1920; input.height = 1080
      const ctx = input.getContext('2d')
      ctx.fillStyle = '#f8dada'; ctx.fillRect(0, 0, 960, 1080)
      ctx.fillStyle = '#f8e0e0'; ctx.fillRect(960, 0, 960, 1080)
      ctx.fillStyle = '#301b21'; ctx.fillRect(955, 0, 10, 1080)
      const src = input.toDataURL()
      const events = [], checks = []
      let history = blank, index = 8
      function render() {
        const { visible, selection, items, annotated } = paintPlan(history, index)
        const view = { total: 15, index, src, title: '第 9 帧', annotated, canUndo: !!history.past.length,
          canRedo: !!history.future.length, paint: { width: 1920, height: 1080, items, selection, strokes: visible } }
        root.render(brushSurface(view, act))
      }
      function act(event) {
        events.push(event)
        if (event.type === 'pick') index = event.index
        if (event.type === 'region') {
          const r = rect()
          const area = stage().getBoundingClientRect()
          const path = [[-40,-48],[40,-48],[40,48],[-40,48]].map(([x,y]) =>
            [(area.left+area.width/2+x-r.left)/r.width, (area.top+area.height/2+y-r.top)/r.height])
          event = { type: 'tracked', frames: Array.from({ length: 15 }, (_, index) => ({ index, path })) }
        }
        history = change(history, event, index, 15)
        render()
      }
      const check = (ok, label) => { if (!ok) throw Error(label); checks.push(label) }
      const stage = () => main.querySelector('.mask-stage')
      const rect = () => main.querySelector('.mask-picture').getBoundingClientRect()
      const nodes = () => [...main.querySelectorAll('.paint-outline circle')].map(c => {
        const r = c.getBoundingClientRect(), b = stage().getBoundingClientRect()
        return [(r.left + r.right - b.left - b.right) / 2, (r.top + r.bottom - b.top - b.bottom) / 2]
      })
      const close = (a, b) => Math.abs(a - b) <= 0.1
      const at = (i, x, y) => close(nodes()[i][0], x) && close(nodes()[i][1], y)
      const button = name => [...main.querySelectorAll('button')].find(b => b.textContent.trim() === name || b.ariaLabel === name)
      const click = name => {
        const item = button(name)
        if (!item || item.disabled) throw Error('不可点 ' + name)
        flushSync(() => item.click())
      }
      const send = event => flushSync(() => stage().dispatchEvent(event))
      function pointer(type, x, y, button = 0) {
        const r = stage().getBoundingClientRect()
        send(new PointerEvent(type, { bubbles: true, pointerId: 1, button,
          clientX: r.left + r.width / 2 + x, clientY: r.top + r.height / 2 + y }))
      }
      function drag(x, y, toX = x, toY = y, button = 0) {
        pointer('pointerdown', x, y, button)
        pointer('pointermove', toX, toY, button)
        pointer('pointerup', toX, toY, button)
      }
      function key(key, ctrlKey = false) {
        send(new KeyboardEvent('keydown', { bubbles: true, key, ctrlKey }))
      }
      function exercise() {
        const cross = main.querySelector('input[type="checkbox"]')
        check(cross.checked && main.querySelector('[aria-label="智能点选"]'), '默认智能点选跨区域')
        check(!['− 擦除','+ 补回','多边形擦除','调关键帧','平移','自动跟踪'].some(button), '只保留智能点选')
        check(button('全段').getAttribute('aria-pressed') === 'true', '默认应用全段')
        const alpha = x => main.querySelector('canvas').getContext('2d').getImageData(x,540,1,1).data[3]
        const pick = () => drag(-rect().width / 4,0)
        pick()
        const first = events.at(-1)
        check(first.type === 'paint' && first.range.join(',') === '0,14' && close(first.stroke.path[0][0],.25), '点选上报全段和归一化位置')
        check(alpha(100)===0 && alpha(1819)===0 && alpha(960)===255, '两侧相近色消失，前景细线保留')
        pick()
        check(history.page.tracks.length===1 && main.textContent.includes('已经透明'), '重复点击透明处不追加空选区')
        click('修补前')
        check(alpha(100)===255 && alpha(1819)===255, '修补前显示原帧')
        click('修补后')
        const slider = main.querySelector('[aria-label="点选容差"]')
        function tune(value) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,String(value))
          flushSync(() => slider.dispatchEvent(new Event('input',{bubbles:true})))
        }
        tune(12); tune(0)
        check(alpha(100)===0 && alpha(1819)===255 && history.past.length===1, '拖动中实时预览，不堆积撤销记录')
        flushSync(() => slider.dispatchEvent(new PointerEvent('pointerup',{bubbles:true})))
        const saved = paintPlan(history,8).strokes
        check(saved.length===15 && saved.every(s=>s.colorKey.tolerance===0), '全段保存使用松手后的容差')
        key('z',true)
        check(alpha(1819)===0 && history.past.length===1 && slider.value==='40', '撤销一次恢复整次拖动前的容差')
        key('y',true)
        check(alpha(1819)===255, '重做容差')
        key('z',true); key('z',true)
        check(!history.page.tracks.length && alpha(100)===255, '撤销整段智能点选')
        click('当前帧'); pick()
        check(paintPlan(history,8).strokes.map(s=>s.index).join(',')==='8','仅应用当前帧')
        key('z',true)
        click('指定范围')
        for (const [i,value] of ['8','11'].entries()) {
          const field = main.querySelectorAll('.paint-row input[type="number"]')[i]
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,value)
          flushSync(() => field.dispatchEvent(new Event('input',{bubbles:true})))
        }
        pick()
        check(paintPlan(history,8).strokes.map(s=>s.index).join(',')==='7,8,9,10','指定范围含起止帧')
        key('z',true)
        click('全段')
        flushSync(() => cross.click())
        const r = stage().getBoundingClientRect()
        for (let i=0;i<16;i++) send(new WheelEvent('wheel', { deltaY: -1, bubbles: true,
          clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }))
        check(button('适合 · 1849%'), '缩放到 1849%')
        drag(0,0)
        check(nodes().length===4 && at(0,-40,-48) && history.page.tracks.length===1, '单区域点选得到闭合轮廓')
        drag(-40,-48,-44,-38)
        check(at(0,-44,-38), '按住起点拖动')
        key('z',true)
        check(at(0,-40,-48), '撤销顶点拖动')
        key('y',true)
        check(at(0,-44,-38), '重做顶点拖动')
        drag(0,0,8,5)
        check(at(0,-36,-33) && at(2,48,53), '点选轮廓整体拖动')
        drag(48,0,57,0)
        check(nodes().length===5 && at(2,57,0), '轮廓插点拖动')
        drag(57,0,57,0,2)
        check(nodes().length===4 && at(2,48,53), '删除指定顶点')
        drag(48,53,60,44)
        check(at(2,60,44) && nodes().length===4 && history.page.tracks.length===1, '闭合后直接拖顶点')
        drag(0,0,-7,10)
        check(at(2,53,54) && at(0,-43,-23), '闭合后整体拖动')
        drag(-41,16,-51,19)
        check(at(4,-51,19) && nodes().length===5, '在末边加点并拖动')
        drag(-51,19,-51,19,2)
        check(nodes().length===4, '闭合后右键删点')
        key('z',true)
        check(nodes().length===5 && at(4,-51,19), '撤销删点')
        key('y',true)
        check(nodes().length===4, '重做删点')
        pointer('pointerdown',53,54); pointer('pointermove',75,44); key('Escape'); pointer('pointerup',75,44)
        check(at(2,53,54), '取消拖动不改形状')
        const x = rect().left
        drag(0,0,14,0,1)
        check(close(rect().left-x,14) && nodes().length===4, '中键平移')
        drag(-80,10)
        check(history.page.tracks.length===2, '再次点选增加轮廓')
        const action = events.at(-1)
        check(action.type==='region' && action.range.join(',')==='0,14' && action.point[0]<.5, '点选上报全段和归一化位置')
        const [vx,vy] = nodes()[0]
        drag(vx,vy,vx+10,vy+5)
        check(at(0,vx+10,vy+5) && events.at(-1).type==='setKey', '跟踪轮廓可直接拖动')
        const before = nodes()
        drag(0,0,0,0,1)
        check(before.every(([x,y],i)=>at(i,x,y)), '中键不改变选区')
        check(main.scrollWidth <= main.clientWidth, '窄面板无横向溢出')
        document.body.dataset.checks = 'passed'
      }
      flushSync(render)
      const run = () => { if (!rect().width) return setTimeout(run, 10)
        try { exercise() } catch(error) { document.body.dataset.error = String(error) + ' after ' + checks.join(',') } }
      setTimeout(run, 50)
    ` } });
  const page = path.join(root, 'index.html');
  fs.writeFileSync(page, '<meta charset="utf-8"><link rel="stylesheet" href="paint.css"><main class="workspace-media mask-editor" style="width:298px"></main><script src="paint.js"></script>');
  const dom = execFileSync(browser, ['--headless=new', '--no-first-run', '--disable-gpu', '--disable-background-networking',
    '--virtual-time-budget=3000', '--user-data-dir=' + path.join(root, 'profile'), '--dump-dom', pathToFileURL(page).href],
  { encoding: 'utf8', timeout: 20000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  assert.match(dom, /data-checks="passed"/, dom.match(/data-error="([^"]*)"/)?.[1] || dom.slice(0, 500));
});
