const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const ts = require('typescript')

const transport = fs.readFileSync(path.join(__dirname, '../src/quick-effects-transport.ts'), 'utf8')
const { outputText } = ts.transpileModule(transport, {
  compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS },
})
const api = {}
vm.runInNewContext(outputText, { exports: api, require: () => ({}) })
const source = fs.readFileSync(path.join(__dirname, '../../host/bridge.jsx'), 'utf8')

function fixture(count = 2) {
  class CompItem {}
  function makeLayer(index) {
    const items = []
    const stack = {
      items, get numProperties() { return items.length },
      property(i) { return items[i - 1] },
      canAddProperty: id => id.startsWith('fx'),
      addProperty(matchName) {
        const item = {
          matchName, name: matchName, get propertyIndex() { return items.indexOf(item) + 1 },
          remove() { items.splice(items.indexOf(item), 1); item.invalid = true },
        }
        items.push(item)
        if (stack.fail) throw Error('模拟插入后失败')
        return item
      },
    }
    return { name: '图层' + index, index, stack, property: () => stack }
  }
  const layers = [makeLayer(1), makeLayer(2)]
  const comp = Object.assign(new CompItem(), { selectedLayers: [layers[0]] })
  let depth = 0
  const app = {
    project: { rootFolder: {}, activeItem: comp, file: null },
    effects: Array.from({ length: count }, (_, i) => ({ matchName: 'fx' + i, displayName: 'Glow ' + i, category: 'Light' })),
    beginUndoGroup() { depth++ }, endUndoGroup() { depth-- },
  }
  const $ = { writeln: console.warn }
  vm.runInNewContext(source, { $, app, CompItem, isValid: obj => !!obj && !obj.invalid })
  const calls = [], batches = []
  const host = async (method, args) => {
    assert.equal(method, 'quickEffect')
    calls.push(args.action)
    const reply = JSON.parse($._aelocCep.dispatch(JSON.stringify({ method, args })))
    assert.equal(depth, 0)
    if (!reply.ok) throw Object.assign(new Error(reply.error.message), { code: reply.error.code })
    return reply.data
  }
  const picker = api.createPanelPicker(host, async (route, method, body, options) => {
    assert.equal(route, '/quick-effects/catalog')
    assert.equal(method, 'POST')
    assert.equal(options.retryable, true)
    assert.deepEqual(Object.keys(body), ['effects'])
    batches.push(body.effects.length)
    return body.effects.map(row => ({ match: row.match, zh: '光晕', selected: row.match === 'fx1' }))
  })
  const command = (action, opts) => picker(api.effectPickerPath, 'POST', { action, deadline: Date.now() + 12000, ...opts })
  const catalog = selected => picker('/quick-effects/catalog', 'POST', { selected })
  return { app, comp, layers, command, catalog, calls, batches, host, makeLayer }
}

test('bound picker reads one catalog per open, filters locally and keeps the selection token inside CEP', async () => {
  const { command, catalog, comp, layers, app, calls, batches } = fixture(1444)
  comp.selectedLayers = []
  await command('open')
  const view = await command('view')
  assert.equal(view.canApply, false)
  assert.equal('token' in view, false)
  assert.equal((await catalog(false)).length, 1444)
  assert.equal((await catalog(true))[0].match, 'fx1')
  assert.equal((await catalog(true)).length, 1)
  assert.deepEqual(batches, [500, 500, 444])
  await assert.rejects(command('add', { id: 'fx1' }), /选择图层/)
  await command('dismiss')
  await assert.rejects(command('view'), /选区已失效/)
  comp.selectedLayers = layers
  app.effects.pop()
  await command('open')
  assert.equal((await catalog(false)).length, 1443)
  assert.deepEqual(calls, ['open', 'dismiss', 'open'])
  await assert.rejects(command('add', { id: 'fx0', deadline: Date.now() - 1 }), /过期/)
  await assert.rejects(command('add', { id: 'fx1443' }), /不可用/)
  await command('add', { id: 'fx1' })
  assert.equal((await command('view')).applied, 'fx1')
  assert.deepEqual(layers.map(row => row.stack.items.length), [1, 1])
  await assert.rejects(command('add', { id: 'fx1' }), /工程或合成/)
  assert.deepEqual(layers.map(row => row.stack.items.length), [1, 1])
})

test('bound picker rejects a replaced layer, changed project, locked layer and expired or replayed host request', async () => {
  const { app, command, comp, layers, host, makeLayer } = fixture()
  await command('open')
  comp.selectedLayers = [makeLayer(1)]
  await assert.rejects(command('add', { id: 'fx0' }), /图层已变化/)
  assert.equal(comp.selectedLayers[0].stack.numProperties, 0)
  comp.selectedLayers = [layers[0]]
  await command('open')
  app.project.rootFolder = {}
  await assert.rejects(command('add', { id: 'fx0' }), /工程或合成/)
  await command('open')
  layers[0].locked = true
  await assert.rejects(command('add', { id: 'fx0' }), /解锁/)
  layers[0].locked = false
  const open = { action: 'open', deadline: Date.now() + 10000 }
  const { token } = await host('quickEffect', open)
  const edit = { action: 'add', token, id: 'fx0', deadline: Date.now() - 10 }
  await assert.rejects(host('quickEffect', edit), /过期/)
  await host('quickEffect', open)
  await assert.rejects(host('quickEffect', { ...edit, deadline: open.deadline }), /工程或合成/)
  assert.equal(layers[0].stack.numProperties, 0)
})

test('bound picker rolls back all inserted effects when the second layer throws after insertion', async () => {
  const { comp, layers, command } = fixture()
  comp.selectedLayers = layers
  layers[0].stack.addProperty('fx1')
  layers[1].stack.fail = true
  await command('open')
  await assert.rejects(command('add', { id: 'fx0' }), /模拟插入后失败/)
  assert.deepEqual(layers.map(l => l.stack.items.map(i => i.matchName)), [['fx1'], []])
})

test('bound picker verifies effect identities, refuses duplicates and reads new indices after removal', async () => {
  const { layers, command } = fixture()
  const stack = layers[0].stack
  const original = stack.addProperty('fx0')
  await command('open')
  original.remove()
  stack.addProperty('fx0')
  await assert.rejects(command('remove', { index: 0 }), /效果已变化/)
  stack.addProperty('fx0')
  await command('open')
  await assert.rejects(command('remove', { index: 0 }), /重名/)
  assert.equal(stack.numProperties, 2)
  stack.items[1].name = '光晕副本'
  await command('open')
  await command('remove', { index: 0 })
  const rows = (await command('view')).results
  assert.equal(rows.length, 1)
  assert.equal(rows[0].instance, 0)
  assert.equal(rows[0].zh, '光晕副本')
  await command('remove', { index: 0 })
  assert.equal(stack.numProperties, 0)
  assert.equal((await command('view')).results.length, 0)
})
