const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { test } = require('node:test')
const { runInNewContext } = require('node:vm')

const script = readFileSync(join(__dirname, 'bridge.jsx'), 'utf8')

test('bridge.jsx parses as strict ES3 and contains no trailing commas', () => {
  const { spawnSync } = require('node:child_process')
  const gate = String.raw`
    const assert = require('node:assert/strict');
    let acorn;
    try { acorn = require('internal/deps/acorn/acorn/dist/acorn'); }
    catch { assert.fail('Node bundled Acorn is required for the bridge ES3 gate'); }
    const options = { ecmaVersion: 3, allowReserved: false };
    assert.throws(() => acorn.parse('var short = 1;', options), /reserved/);
    assert.throws(() => acorn.parse('const modern = () => 1;', options));
    const source = require('node:fs').readFileSync(process.argv[1], 'utf8');
    const tokens = [];
    const tree = acorn.parse(source, { ...options, preserveParens: true, onToken: tokens });
    function checkSyntax(node) {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'Literal' && node.regex) {
        let inClass = false, escaped = false;
        for (const ch of node.regex.pattern) {
          if (inClass && ch === '/') {
            assert.fail('Use \\x2f in regex character classes: ' + node.raw + ' at offset ' + node.start);
          }
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
        }
      }
      if (node.type === 'ConditionalExpression') {
        for (const child of [node.test, node.consequent, node.alternate]) {
          assert.notEqual(child.type, 'ConditionalExpression', 'Unparenthesized conditional at ' + child.start);
        }
      }
      for (const child of Object.values(node)) checkSyntax(child);
    }
    checkSyntax(tree);
    for (let i = 1; i < tokens.length; i++) {
      assert.ok(tokens[i - 1].type.label !== ',' || !['}', ']', ')'].includes(tokens[i].type.label),
        'Trailing comma at offset ' + tokens[i - 1].start);
    }
  `
  const result = spawnSync(process.execPath, ['--expose-internals', '-e', gate, join(__dirname, 'bridge.jsx')], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr || result.error?.message)
})

function group(children) {
  return {
    numProperties: Object.values(children).length,
    property(index) {
      return typeof index === 'number' ? Object.values(children)[index - 1] : children[index]
    },
  }
}

function pngBytes(length) {
  const png = Buffer.alloc(length)
  png.write('89504e470d0a1a0a', 'hex')
  png.write('0000000049454e44ae426082', length - 12, 'hex')
  return png
}

function fixture({ openDialog } = {}) {
  class CompItem {}
  class FootageItem {}
  class AVLayer {}
  class CameraLayer {}
  const files = new Map()
  class File {
    constructor(path) { this.fsName = path; this.name = this.displayName = path.split(/[\\/]/).pop() }
    get exists() { return files.has(this.fsName) }
    get length() { return files.get(this.fsName)?.length || 0 }
    get parent() {
      const dir = this.fsName.slice(0, Math.max(0, this.fsName.length - this.name.length)).replace(/[\\/]+$/, '')
      return {
        exists: true,
        fsName: dir,
        getFiles(filter) {
          const prefix = dir ? dir + '/' : ''
          const out = []
          for (const key of files.keys()) {
            const norm = key.replace(/\\/g, '/')
            if (prefix && !norm.startsWith(prefix.replace(/\\/g, '/'))) continue
            const rest = prefix ? norm.slice(prefix.replace(/\\/g, '/').length) : norm
            if (rest.includes('/')) continue
            const candidate = new File(key)
            if (typeof filter !== 'function' || filter(candidate)) out.push(candidate)
          }
          return out
        },
      }
    }
    open(mode) { assert.equal(mode, 'r'); assert.equal(this.encoding, 'BINARY'); return this.exists }
    seek(offset, mode) { assert.equal(mode, 0); this.offset = offset; return true }
    read(count) { return files.get(this.fsName).toString('latin1', this.offset, this.offset + count) }
    close() { return true }
    remove() { return files.delete(this.fsName) }
    rename(name) {
      const target = this.fsName.slice(0, -this.name.length) + name
      if (!this.exists || files.has(target)) return false
      files.set(target, files.get(this.fsName))
      return files.delete(this.fsName)
    }
  }
  File.openDialog = openDialog
  class ImportOptions {
    constructor(file) { this.file = file }
    canImportAs() { return this.file.exists }
  }

  const comp = Object.assign(new CompItem(), {
    id: 1, name: '镜头 "A"', frameDuration: 0.04, displayStartTime: 320, duration: 15,
    width: 1920, height: 1080, pixelAspect: 1, time: 2, workAreaStart: 3, workAreaDuration: 4,
    get frameRate() { return 1 / this.frameDuration },
  })
  const otherComp = Object.assign(new CompItem(), { ...comp, id: 2 })
  const ViewerType = { VIEWER_COMPOSITION: 'comp', VIEWER_LAYER: 'layer', VIEWER_FOOTAGE: 'footage' }
  const source = Object.assign(new FootageItem(), {
    id: 7, width: 1920, height: 1080, pixelAspect: 1, duration: 18, hasVideo: true,
    frameRate: 25, frameDuration: 0.04,
    file: { fsName: 'E:\\素材\\镜头 A.mp4', name: '镜头 A.mp4', exists: true, length: 1234, modified: new Date(1) },
    mainSource: { loop: 1, nativeFrameRate: 25, fieldSeparationType: 0, removePulldown: 0 },
  })
  const startValues = {
    'ADBE Anchor Point': [960, 540], 'ADBE Position': [960, 540], 'ADBE Scale': [100, 100],
    'ADBE Rotate Z': 0, 'ADBE Opacity': 100,
  }
  const layers = []
  const projectItems = [comp, otherComp, source]
  let nextId = 30
  function addProjectItem(item) {
    projectItems.push(item)
    app.project.numItems++
    return item
  }
  function removeProjectItem(item) {
    assert.ok(projectItems.includes(item))
    projectItems.splice(projectItems.indexOf(item), 1)
    app.project.numItems--
  }
  function layersIn(item) {
    return layers.filter(layer => layer.containingComp === item)
  }
  function layerAccessors(layer) {
    let { startTime } = layer
    Object.defineProperties(layer, {
      index: { get: () => layersIn(layer.containingComp).indexOf(layer) + 1 },
      startTime: {
        configurable: true, enumerable: true, get: () => startTime,
        set(time) {
          const delta = time - startTime
          layer.inPoint += delta
          layer.outPoint += delta
          startTime = time
        },
      },
    })
  }
  function pixelTransform(layer) {
    const transform = layer.property('ADBE Transform Group')
    const anchor = transform.property('ADBE Anchor Point').value
    const position = transform.property('ADBE Position')
    const [px, py] = position.dimensionsSeparated
      ? [position.getSeparationFollower(0).value, position.getSeparationFollower(1).value]
      : position.value
    const [sx, sy] = transform.property('ADBE Scale').value
    const angle = transform.property('ADBE Rotate Z').value * Math.PI / 180
    const compAspect = layer.containingComp.pixelAspect
    const aspect = (layer.source?.pixelAspect || compAspect) / compAspect
    return { anchor, px, py, sx: sx * aspect / 100, sy: sy / 100, cos: Math.cos(angle), sin: Math.sin(angle) }
  }
  function addLayer(item, values, LayerType = AVLayer) {
    const properties = { 'ADBE Transform Group': group(Object.fromEntries(
      Object.entries(startValues).map(([key, initial]) => [key, {
        matchName: key, propertyType: 1, value: Array.isArray(initial) ? initial.slice() : initial,
        setValue(value) { this.value = value },
      }]),
    )) }
    const layer = Object.assign(new LayerType(), {
      containingComp: item, id: nextId++, selected: true, source, parent: null, enabled: true, blendingMode: 0, label: 8,
      stretch: 100, name: '裁剪图层', inPoint: 2, outPoint: 9, startTime: 1.25,
      property(key) { return this.properties[key] },
      properties,
      duplicate() {
        const copy = Object.assign(new this.constructor(), this, { id: nextId++, selected: false })
        layerAccessors(copy)
        layers.splice(layers.indexOf(this), 0, copy)
        return copy
      },
      remove() {
        assert.ok(layers.includes(this))
        layers.splice(layers.indexOf(this), 1)
      },
      moveBefore(target) { this.remove(); layers.splice(layers.indexOf(target), 0, this) },
      moveToBeginning() {
        this.remove()
        const first = layers.findIndex(candidate => candidate.containingComp === this.containingComp)
        layers.splice(first < 0 ? layers.length : first, 0, this)
      },
      moveToEnd() { this.remove(); layers.push(this) },
      activeAtTime(time) {
        return this.enabled && time >= this.inPoint && time < this.outPoint &&
          (this.solo || !layersIn(this.containingComp).some(candidate => candidate.solo))
      },
      replaceSource(next) { this.source = next },
      sourceRectAtTime() { return { left: 0, top: 0, width: 1920, height: 1080 } },
      sourcePointToComp(point) {
        const { anchor, px, py, sx, sy, cos, sin } = pixelTransform(this)
        const x = (point[0] - anchor[0]) * sx, y = (point[1] - anchor[1]) * sy
        const position = [px + x * cos - y * sin, py + x * sin + y * cos]
        return this.parent ? this.parent.sourcePointToComp(position) : position
      },
      compPointToSource(point) {
        const { anchor, px, py, sx, sy, cos, sin } = pixelTransform(this)
        const [x, y] = this.parent ? this.parent.compPointToSource(point) : point
        return [anchor[0] + ((x - px) * cos + (y - py) * sin) / sx,
          anchor[1] + (-(x - px) * sin + (y - py) * cos) / sy]
      },
    }, values)
    layerAccessors(layer)
    layers.push(layer)
    return layer
  }
  function addNewLayer(item, values, LayerType) {
    const selected = item.selectedLayers
    const layer = addLayer(item, { source: null, startTime: item.time, inPoint: item.time,
      outPoint: item.time + item.frameDuration, ...values }, LayerType)
    let { inPoint, outPoint } = layer
    Object.defineProperties(layer, {
      inPoint: {
        configurable: true, enumerable: true, get: () => inPoint,
        set(value) { assert.ok(value < outPoint, 'In point must precede the Out point'); inPoint = value },
      },
      outPoint: {
        configurable: true, enumerable: true, get: () => outPoint,
        set(value) { assert.ok(value > inPoint, 'Out point must follow the In point'); outPoint = value },
      },
    })
    if (selected.length) layer.moveBefore(selected[0])
    else layer.moveToBeginning()
    for (const current of selected) current.selected = false
    return layer
  }
  function solidFootage(name, width, height, pixelAspect, color, values = {}) {
    const folder = projectItems.find(item => item.solidsFolder) || addProjectItem({
      id: nextId++, name: 'Solids', solidsFolder: true,
      remove() {
        assert.ok(projectItems.every(item => item.parentFolder !== this))
        removeProjectItem(this)
      },
    })
    return addProjectItem(Object.assign(new FootageItem(), {
      id: nextId++, name, width, height, pixelAspect, color: Array.from(color), parentFolder: folder,
      remove() {
        assert.ok(layers.every(layer => layer.source !== this))
        removeProjectItem(this)
      },
    }, values))
  }
  function configureComp(item) {
    item.openInViewer = () => (app.activeViewer = { type: ViewerType.VIEWER_COMPOSITION, item })
    let { workAreaStart, workAreaDuration } = item
    Object.defineProperties(item, {
      selectedLayers: { configurable: true, get: () => layersIn(item).filter(layer => layer.selected) },
      workAreaStart: {
        configurable: true, enumerable: true, get: () => workAreaStart,
        set(start) {
          assert.ok(start >= 0 && start + workAreaDuration <= item.duration + 1e-9, 'invalid work area start')
          workAreaStart = start
        },
      },
      workAreaDuration: {
        configurable: true, enumerable: true, get: () => workAreaDuration,
        set(duration) {
          assert.ok(duration >= 0 && workAreaStart + duration <= item.duration + 1e-9, 'invalid work area duration')
          workAreaDuration = duration
        },
      },
    })
    item.layers = {
      add: (source) => addLayer(item, { source, selected: false }),
      addNull: (duration) => {
        const source = projectItems.find(item => item.nullSource) ||
          solidFootage('Null', 100, 100, 1, [1, 1, 1], { nullSource: true })
        return addNewLayer(item, { source, nullLayer: true, requestedDuration: duration })
      },
      addSolid: (color, name, width, height, pixelAspect, duration) => addNewLayer(item, {
        name, source: solidFootage(name, width, height, pixelAspect, color), requestedDuration: duration,
      }),
      addText: (text) => {
        const textDocument = { value: { text }, setValue(value) { this.value = value } }
        const layer = addNewLayer(item, {
          name: text,
          sourceRectAtTime() {
            const { text, fontSize } = textDocument.value
            return { left: -text.length * fontSize / 4, top: -fontSize, width: text.length * fontSize / 2,
              height: text.length ? fontSize : 0 }
          },
        })
        layer.properties['ADBE Text Properties'] = group({ 'ADBE Text Document': textDocument })
        return layer
      },
      addShape: () => {
        const layer = addNewLayer(item)
        const vectors = {}
        const controls = {
          'ADBE Vector Shape - Rect': ['ADBE Vector Rect Size', 'ADBE Vector Rect Roundness'],
          'ADBE Vector Shape - Ellipse': ['ADBE Vector Ellipse Size'],
          'ADBE Vector Graphic - Fill': ['ADBE Vector Fill Color'],
        }
        layer.properties['ADBE Root Vectors Group'] = Object.assign(group(vectors), {
          addProperty(name) {
            const properties = controls[name].map(key => [key, { setValue(value) { this.value = value } }])
            return vectors[name] = group(Object.fromEntries(properties))
          },
        })
        return layer
      },
      addCamera: (name, center) => addNewLayer(item, {
        name, cameraCenter: Array.from(center), threeDLayer: true, sourceRectAtTime: undefined,
      }, CameraLayer),
      precompose(indices, name, moveAllAttributes) {
        assert.equal(moveAllAttributes, true)
        const indicesList = Array.from(indices)
        assert.deepEqual(indicesList, indicesList.slice().sort((a, b) => a - b))
        const members = indicesList.map(index => item.layer(index))
        const precomp = addProjectItem(Object.assign(new CompItem(), {
          id: nextId++, name, duration: item.duration, width: item.width, height: item.height,
          pixelAspect: item.pixelAspect, frameDuration: item.frameDuration, time: 0,
          displayStartTime: 0, workAreaStart: 0, workAreaDuration: item.frameDuration,
        }))
        configureComp(precomp)
        const nested = addLayer(item, { source: precomp, name, inPoint: 0, outPoint: item.duration, startTime: 0 })
        nested.moveBefore(members[0])
        for (const member of members) member.containingComp = precomp
        return precomp
      },
      addBoxText: (size) => {
        const layer = addLayer(item, {
          source: null, selected: false, boxSize: Array.from(size),
          sourceRectAtTime() {
            const style = this.property('ADBE Text Properties').property('ADBE Text Document').value
            const textWidth = style.text.length * style.fontSize
            const width = Math.min(this.boxSize[0], textWidth)
            return { left: 0, top: 0, width, height: Math.ceil(textWidth / width) * style.fontSize }
          },
        })
        layer.properties['ADBE Text Properties'] = group({ 'ADBE Text Document': {
          value: { text: '', resetCharStyle() {}, resetParagraphStyle() {} }, setValue(value) { this.value = value },
        } })
        layer.moveToBeginning()
        return layer
      },
    }
    item.layer = (index) => layersIn(item)[index - 1]
    Object.defineProperty(item, 'numLayers', { get: () => layersIn(item).length })
  }
  for (const item of [comp, otherComp]) configureComp(item)
  const writes = []
  const imports = []
  let undoDepth = 0
  const app = {
    version: '25.5.0x4', buildNumber: 4,
    activeViewer: { type: ViewerType.VIEWER_COMPOSITION, item: comp },
    fonts: { getFontsByPostScriptName: (name) => ['MicrosoftYaHei-Bold', 'YuGothic-Bold'].includes(name) ? [name] : [] },
    project: {
      file: { fsName: 'E:\\测试\\临时工程.aep' }, rootFolder: {}, activeItem: comp,
      numItems: projectItems.length, item: index => projectItems[index - 1],
      itemByID: id => projectItems.find(item => item.id === id),
      layerByID: (id) => layers.find((layer) => layer.id === id),
      importFile(options) {
        const data = files.get(options.file.fsName)
        const item = Object.assign(new FootageItem(), source, {
          id: nextId++, file: options.file, sequence: options.sequence, mainSource: { ...source.mainSource },
          remove() { imports.splice(imports.indexOf(this), 1) }, ...data,
        })
        imports.push(item)
        return item
      },
    },
    get undoDepth() { return undoDepth },
    beginUndoGroup(name) {
      writes.push(name)
      undoDepth++
      assert.equal(undoDepth, 1, 'nested undo group: ' + name)
    },
    endUndoGroup() {
      writes.push('end')
      undoDepth--
      assert.ok(undoDepth >= 0, 'endUndoGroup without beginUndoGroup')
    },
  }
  const diagnostics = []
  const $ = { writeln: message => diagnostics.push(message) }
  const context = {
    $, app, CompItem, FootageItem, AVLayer, File, ImportOptions, ViewerType, isValid: (reference) => reference.invalid !== true,
    PropertyType: { PROPERTY: 1, INDEXED_GROUP: 2, NAMED_GROUP: 3 }, BlendingMode: { NORMAL: 0 },
    FieldSeparationType: { OFF: 0 }, PulldownPhase: { OFF: 0 }, ImportAsType: { FOOTAGE: 1 },
    ParagraphJustification: { CENTER_JUSTIFY: 1 }, PostRenderAction: { NONE: 0 }, RQItemStatus: { DONE: 1 },
    GetSettingsFormat: { STRING: 1, NUMBER: 2 },
    MarkerValue: class { constructor(comment) { this.comment = comment } },
    PropertyValueType: { OneD: 1, TwoD: 2, TwoD_SPATIAL: 3, ThreeD: 4, ThreeD_SPATIAL: 5, COLOR: 6, TEXT_DOCUMENT: 7,
      NO_VALUE: 8, CUSTOM_VALUE: 9 },
    KeyframeInterpolationType: { LINEAR: 1, BEZIER: 2, HOLD: 3 },
    KeyframeEase: class {
      constructor(speed, influence) {
        assert.ok(influence >= 0.1 && influence <= 100)
        Object.assign(this, { speed, influence })
      }
    }, JSON: undefined,
  }
  const loadBridge = () => runInNewContext(script, context, { filename: 'bridge.jsx' })
  loadBridge()
  const dispatchRequest = (input) => {
    const response = JSON.parse($._aelocCep.dispatch(input))
    assert.equal(undoDepth, 0, 'unbalanced undo groups after dispatch')
    return response
  }
  const dispatch = (method, args) => dispatchRequest(JSON.stringify({ method, args }))
  function select(args) {
    const response = dispatch('selection', args)
    assert.equal(response.ok, true, JSON.stringify(response))
    return response.data
  }
  function apply(selection, results) {
    return dispatch('applySceneCuts', { selection, results })
  }
  return { app, comp, otherComp, source, layers, layersIn, projectItems, context, diagnostics,
    addLayer, select, apply, dispatch, dispatchRequest, writes, loadBridge, files, imports, ViewerType }
}

test('menu discovery keeps live layers across trims and rejects replacement and hidden copies', () => {
  const { app, comp, addLayer, select, dispatch, writes } = fixture()
  const project = app.project
  project.revision = 61
  const layer = addLayer(comp)
  let fx = { propertyIndex: 1, matchName: 'Blur', name: 'Blur' }
  const effect = () => ({ ...fx, get invalid() { return this.source.invalid }, source: fx })
  layer.properties['ADBE Effect Parade'] = { numProperties: 1, property: effect }
  const sample = () => {
    const result = dispatch('localizationRevision', {})
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.data
  }
  const initial = sample()
  assert.equal(initial.revision, 61)
  assert.deepEqual(select().host.menuProject, initial)
  layer.inPoint += 0.1
  project.revision += 4
  assert.deepEqual(sample(), initial)
  const prior = fx
  fx = { ...fx }
  prior.invalid = true
  project.revision += 2
  layer.name = 'Changed'
  assert.equal(sample().revision, 67)
  layer.inPoint += 0.1
  project.revision += 11
  assert.equal(sample().revision, 78)
  project.revision++
  assert.equal(sample().revision, 79)
  project.rootFolder = {}
  assert.notEqual(sample().session, initial.session)
  assert.deepEqual(writes, [])
})

test('selection captures per-layer source seconds and the full AE build', () => {
  const { app, comp, source, addLayer, select } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp, { inPoint: 4, startTime: 3.5, outPoint: 12 })
  const selection = select()
  assert.equal(selection.composition.name, '镜头 "A"')
  assert.equal(selection.composition.displayStartTime, 320)
  assert.equal(selection.host.build, '25.5.0.4')
  assert.deepEqual(selection.layers.map((row) => [
    row.id, row.sourceId, row.sourcePath, row.sourceIn, row.sourceOut, row.eligible,
  ]), [
    [first.id, source.id, source.file.fsName, 0.75, 7.75, true],
    [second.id, source.id, source.file.fsName, 0.5, 8.5, true],
  ])
  app.version = '24.1x78'
  assert.equal(select().host.build, '24.1.0.78')
  app.version = '26.3.0'
  app.buildNumber = 87
  assert.equal(select().host.build, '26.3.0.87')
})

test('100 legacy layers validate once each and selection polling reads each file field once', t => {
  const { app, context, comp, addLayer, files, source, select, dispatch } = fixture()
  delete app.project.layerByID
  app.version = '17.1.4x37'
  let valid = 0, exists = 0, modified = 0, ids = 0
  source.hasAudio = true
  Object.defineProperties(source.file, {
    exists: { get() { exists++; return true } },
    modified: { get() { modified++; return new Date(1) } },
  })
  const first = addLayer(comp, { id: undefined, applyPreset() {} })
  select()
  assert.deepEqual([exists, modified], [1, 1])
  const all = [first]
  while (all.length < 100) all.push(addLayer(comp, { id: undefined }))
  const selection = select(), path = 'E:/预设.ffx'
  files.set(path, {})
  for (const layer of all) Object.defineProperty(layer, 'id', { get() { ids++; return undefined } })
  context.isValid = item => { valid++; return !item.invalid }
  assert.deepEqual(dispatch('applyPreset', { selection, path }), { ok: true, data: { applied: 100 } })
  assert.ok(valid <= 4950)
  assert.equal(ids, 100)
  t.diagnostic('100 layers, isValid=' + valid + ', id=' + ids)
  selection.layers[0].id = selection.layers[1].id
  assert.equal(dispatch('applyPreset', { selection, path }).error.code, 'stale_selection')
})

test('legacy tool sessions stay stable and 100 curve keys are sampled once per query', t => {
  for (const version of ['17.1.4x37', '18.2.0x37']) {
    const { app, comp, addLayer, dispatch } = fixture()
    app.version = version
    delete app.project.layerByID
    addLayer(comp, { id: undefined })
    const layer = addLayer(comp, { id: undefined })
    const keys = Array.from({ length: 100 }, (_, i) => i + 1)
    let depth = 0, selections = 0, parents = 0, times = 0, offset = 0
    const prop = expressionProperty({ numKeys: 100, keyTime(key) { times++; return offset + key / 25 },
      propertyGroup(d) { assert.equal(d, 1); return layer }, isInterpolationTypeValid: () => true })
    Object.defineProperties(prop, {
      propertyDepth: { get() { depth++; return 1 } },
      selectedKeys: { get() { selections++; return keys } },
      parentProperty: { get() { parents++; return layer } },
    })
    comp.selectedProperties = layer.selectedProperties = [prop]
    const query = () => dispatch('toolSelection', { scope: 'curve', includeCurve: false }).data
    const first = query()
    assert.deepEqual([times, depth, selections, parents, first.properties.length], [100, 1, 1, 1, 1])
    t.diagnostic(version + ' keyTime=' + times + ', propertyDepth=' + depth + ', selectedKeys=' + selections)
    assert.deepEqual(query(), first)
    offset = 1
    assert.notEqual(query().token, first.token)
  }
})

test('AE style NO_VALUE placeholders preserve media delivery and still guard adjacent values and changed sources', () => {
  const { addLayer, comp, dispatch, select } = fixture()
  const layer = addLayer(comp, { selected: true })
  let reads = 0
  const strength = { propertyType: 1, propertyValueType: 1, matchName: 'outerGlow/opacity', value: 70 }
  const styles = ['outerGlow', 'innerGlow', 'gradientFill'].map(name => {
    const empty = { propertyType: 1, propertyValueType: 8, matchName: name + '/gradient', numKeys: 0,
      valueAtTime() { reads++; throw new Error('NO_VALUE') } }
    return { ...group(name === 'outerGlow' ? [empty, strength] : [empty]), matchName: name + '/enabled', enabled: false }
  })
  layer.properties['ADBE Layer Styles'] = { ...group(styles), matchName: 'ADBE Layer Styles' }
  const snapshot = () => dispatch('prepareMedia', { selection: select() }).data.selection
  const verify = selection => dispatch('verifyMediaSelection', { selection })
  const frozen = snapshot()
  assert.equal(frozen.layers[0].mediaFingerprintComplete, true)
  assert.equal(verify(frozen).data.verified, true)
  assert.equal(reads, 0)
  strength.value = 32
  assert.equal(verify(frozen).error.code, 'stale_selection')
  strength.value = 70
  styles[1].enabled = true
  assert.equal(verify(frozen).error.code, 'stale_selection')
  styles[1].enabled = false
  assert.equal(verify(frozen).data.verified, true)
  strength.valueAtTime = () => { throw new Error('unreadable numeric value') }
  assert.equal(snapshot().layers[0].mediaFingerprintComplete, false)
  assert.equal(verify(frozen).error.code, 'stale_selection')
  delete strength.valueAtTime
  layer.inPoint += 0.5
  assert.equal(verify(frozen).error.code, 'stale_selection')
  assert.equal(reads, 0)
})

test('2D fingerprints skip root enumeration and retain independent channels on ease failure', t => {
  const { addLayer, comp, dispatch, select } = fixture()
  const layers = Array.from({ length: 100 }, (_, i) => addLayer(comp, { selected: i < 10 }))
  const layer = comp.layer
  let calls = 0, interpolations = 0, tangents = 0
  comp.layer = i => { calls++; return layer(i) }
  const prepare = () => dispatch('prepareMedia', { selection: select() }).data.selection
  const first = prepare()
  assert.equal(first.layers.length, 10)
  assert.equal(calls, 0)
  t.diagnostic('10 2D targets in 100 layers, comp.layer=' + calls)
  assert.ok(first.layers.every(row => row.mediaFingerprintComplete))
  const prop = presetLeaf('marker', 4, { rows: [{ time: 1, value: 4 }] })
  Object.assign(prop, {
    isSpatial: true, keyInTemporalEase() { throw new Error('ease unavailable') },
    keyInInterpolationType() { interpolations++; return 2 }, keyOutInterpolationType: () => 1,
    keyInSpatialTangent() { tangents++; return [1, 2] }, keyOutSpatialTangent: () => [3, 4], keyRoving: () => false,
  })
  layers[0].properties['ADBE Marker'] = prop
  const incomplete = prepare()
  assert.equal(incomplete.layers[0].mediaFingerprintComplete, false)
  assert.deepEqual([interpolations, tangents], [1, 1])
  assert.equal(dispatch('verifyMediaSelection', { selection: incomplete }).error.code, 'stale_selection')
  assert.deepEqual([interpolations, tangents], [2, 2])
})

test('project effect audit flags parameter and depth limits and keeps siblings after read failure', () => {
  const { addLayer, comp, app, dispatch } = fixture()
  app.effects = []
  const target = addLayer(comp)
  const audit = effect => {
    target.properties['ADBE Effect Parade'] = group([{ name: '灯光', matchName: 'Lamp', ...effect }])
    const answer = dispatch('auditProjectEffects', { scope: 'activeComp' })
    assert.equal(answer.ok, true)
    assert.equal(answer.data.truncated, true)
    return answer.data.effects[0].parameters
  }
  const leaf = i => ({ propertyType: 1, name: 'p' + i, get matchName() { throw new Error('unneeded') } })
  assert.equal(audit({ numProperties: 2001, property: leaf }).length, 2000)
  let reads = 0
  assert.deepEqual(audit({ numProperties: 2001, property() { reads++; return leaf(1) } }), ['p1'])
  assert.equal(reads, 2000)
  let nested = leaf(0)
  for (let i = 0; i < 20; i++) nested = group([nested])
  assert.deepEqual(audit(group([nested])), [])
  assert.deepEqual(audit({ numProperties: 3, property(i) {
    if (i === 2) throw new Error('hidden')
    return leaf(i)
  } }), ['p1', 'p3'])
})

test('preset capture diagnoses unreadable keys, ease, interpolation and expressions', () => {
  for (const method of ['keyValue', 'keyInTemporalEase', 'keyOutInterpolationType', 'expression']) {
    const { addLayer, comp, dispatch } = fixture()
    const layer = addLayer(comp, { name: '主体' })
    const ease = [{ speed: 5, influence: 20 }]
    const prop = presetLeaf('Amount', 5, { rows: [1, 2, 3].map(time =>
      ({ time, value: time, inType: 2, outType: 2, inEase: ease, outEase: ease })) })
    const original = prop[method]
    if (method === 'expression') Object.defineProperty(prop, method, { get() { throw new Error(method) } })
    else prop[method] = function (key) {
      if (key === 2) throw new Error(method)
      return original.call(this, key)
    }
    layer.properties['ADBE Effect Parade'] = group([presetPropertyGroup([prop], { name: '模糊', matchName: 'Blur' })])
    const result = dispatch('captureLayerPreset')
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'preset_read_failed')
    assert.match(result.error.message, /主体.*模糊.*Amount/)
    assert.ok(result.error.message.includes(method))
    if (method !== 'expression') assert.match(result.error.message, /第 2 个关键帧/)
  }
})

test('preset failures undo new effects in reverse order and FFX tries every selected property', () => {
  const { addLayer, comp, app, dispatch } = fixture()
  const order = []
  const groups = [1, 2].map(id => {
    const layer = addLayer(comp)
    const stack = mockEffectParade(layer, ['A', 'B'])
    const add = stack.parade.addProperty
    stack.parade.addProperty = name => {
      const instance = add.call(stack.parade, name), remove = instance.remove
      instance.remove = () => { order.push(id + name); remove.call(instance) }
      return instance
    }
    if (id === 2) {
      const property = layer.property
      layer.property = function (key) {
        if (key === 'ADBE Transform Group') throw new Error('lost group')
        return property.call(this, key)
      }
    }
    return stack
  })
  const preset = { version: 1, effects: ['A', 'B'].map(matchName => ({ matchName, properties: [] })), transforms: [] }
  const result = dispatch('applyLayerPreset', { applyToCurrent: true, preset })
  assert.match(result.error.message, /lost group/)
  assert.deepEqual(order, ['2B', '2A', '1B', '1A'])
  assert.deepEqual(groups.map(group => group.entries.length), [0, 0])
  const first = groups[0].makeEffect('A', 'A')
  Object.defineProperty(first, 'selected', { get: () => false, set(value) { if (!value) throw new Error('restore one') } })
  const last = groups[1].makeEffect('B', 'B')
  last.selected = false
  app.executeCommand = () => { throw new Error('save command') }
  const failure = dispatch('saveFfxPreset')
  assert.match(failure.error.message, /save command.*restore one/)
  assert.equal(last.selected, false)
})

test('dynamic subject stills keep their full span and straight alpha requires final confirmation', () => {
  const f = quickRenderFixture({})
  const { comp, otherComp, addLayer, select, dispatch, renders } = f
  const layer = addLayer(comp, { inPoint: 0, outPoint: 10, startTime: 0 })
  layer.source.mainSource.isStill = true
  const scale = layer.property('ADBE Transform Group').property('ADBE Scale')
  Object.assign(scale, { numKeys: 2, keyTime: i => i, keyValue: i => [100 * i, 100 * i], value: [80, 80] })
  comp.duplicate = () => {
    const copy = addLayer(otherComp)
    otherComp.remove = () => copy.remove()
    return otherComp
  }
  function sample(name) {
    return dispatch('prepareMedia', { selection: select(), kinds: ['image'], matteStill: 'subject',
      outputs: [{ layerId: layer.id, path: 'E:/工作/' + name + '.avi' }] })
  }
  const dynamic = sample('animated')
  assert.equal(dynamic.ok, true, JSON.stringify(dynamic))
  assert.equal(renders[0].duration, 10)
  assert.equal(dynamic.data.selection.layers[0].matteStillFrame, undefined)
  comp.openInViewer()
  scale.numKeys = 0
  const add = f.app.project.renderQueue.items.add
  f.app.project.renderQueue.items.add = item => {
    const entry = add(item)
    entry.output.getSettings = () => ({ Channels: 'Alpha' })
    return entry
  }
  assert.equal(sample('still').error.code, 'render_template')
  assert.equal(renders.length, 1)
  for (const mode of ['unknown', 'changed']) {
    const q = quickRenderFixture({ 'Lossless with Alpha': { Channels: 'RGB + Alpha', Color: 'Straight (Unmatted)' } })
    const items = q.app.project.renderQueue.items, create = items.add
    items.add = item => {
      const entry = create(item), output = entry.output, read = output.getSettings
      output.getSettings = format => ({ ...read(format),
        Color: mode === 'unknown' || output.file.fsName ? 'Unknown' : 'Straight (Unmatted)' })
      return entry
    }
    const result = q.dispatch('renderCompositionRange', {
      selection: q.select(), scope: 'workArea', withAlpha: true, outputPath: 'E:/工作/test.mov',
    })
    assert.equal(result.error.code, 'alpha_straight_failed')
    assert.equal(q.renders.length, 0)
    q.assertQueueRestored()
  }
})

test('17.x and 18.x session layer references survive reordering and reject replaced layers', () => {
  for (const version of ['17.1.4x37', '18.2.0x37']) {
    const { comp, app, layers, addLayer, select, apply } = fixture()
    app.version = version
    delete app.project.layerByID
    const first = addLayer(comp, { id: undefined, name: '同名' })
    const second = addLayer(comp, { id: undefined, name: '同名' })
    const frozen = select()
    const [a, b] = frozen.layers.map(layer => layer.id)
    assert.ok(Number.isSafeInteger(a) && Number.isSafeInteger(b) && a !== b)
    layers.reverse()
    assert.deepEqual(select().layers.map(layer => layer.id), [b, a])
    assert.equal(apply(frozen, [{ layerId: a, cuts: [4] }]).ok, true)
    assert.equal(first.outPoint, 4)
    assert.equal(second.outPoint, 9)
    second.invalid = true
    second.remove()
    const replacement = addLayer(comp, { id: undefined, name: '同名' })
    assert.equal(apply(frozen, [{ layerId: b, cuts: [5] }]).ok, false)
    assert.equal(replacement.outPoint, 9)
  }
})

test('decodes escaped slashes and Unicode in a captured source path', () => {
  const { comp, source, addLayer, select, dispatchRequest } = fixture()
  source.file.fsName = 'E:/素材/镜头🎬/测试\u2028\\文件.mp4'
  const layer = addLayer(comp)
  const selection = select()
  assert.equal(selection.layers[0].sourcePath, source.file.fsName)
  const input = JSON.stringify({
    method: 'applySceneCuts', args: { selection, results: [{ layerId: layer.id, cuts: [4] }] },
  }).replace(/\//g, '\\/').replace(/[^\x00-\x7f]/g, (character) =>
    '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'))
  assert.deepEqual(dispatchRequest(input), { ok: true, data: { applied: 1, segments: 2 } })
})

test('applies frame-aligned cuts to the original layers after comp, selection, CTI and work area change', () => {
  const { app, comp, otherComp, addLayer, layers, select, apply, writes } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp, { inPoint: 4, startTime: 3.5, outPoint: 12 })
  const active = addLayer(otherComp)
  const selection = select({ range: 'workArea' })
  assert.deepEqual(selection.layers.map((row) => [row.rangeStart, row.rangeEnd]), [[3, 7], [4, 7]])

  app.project.activeItem = otherComp
  first.selected = second.selected = false
  comp.time = 10
  comp.workAreaStart = 10
  comp.workAreaDuration = 4
  const response = apply(selection, [
    { layerId: first.id, cuts: [6, 4.015] },
    { layerId: second.id, cuts: [5] },
  ])
  assert.deepEqual(response, { ok: true, data: { applied: 2, segments: 5 } })
  assert.deepEqual(writes, ['AeLocalizer 分段', 'end'])
  const intervals = (startTime) => layers.filter((layer) =>
    layer.containingComp === comp && layer.startTime === startTime)
    .map((layer) => [layer.inPoint, layer.outPoint]).sort((a, b) => a[0] - b[0])
  assert.deepEqual(intervals(1.25), [[2, 4], [4, 6], [6, 9]])
  assert.deepEqual(intervals(3.5), [[4, 5], [5, 12]])
  assert.equal(first.outPoint, 4)
  assert.equal(second.outPoint, 5)
  assert.deepEqual([active.inPoint, active.outPoint, active.selected], [2, 9, true])
  assert.equal(app.project.activeItem, otherComp)
  assert.equal(comp.time, 10)
})

test('accepts the precision of ExtendScript JSON while preserving the original layer endpoints', () => {
  const { comp, source, layers, addLayer, select, apply } = fixture()
  comp.frameDuration = source.frameDuration = 1 / 24
  comp.displayStartTime = -46 / 24
  comp.duration = 361 / 24
  source.duration = 430 / 24
  const layer = addLayer(comp, { startTime: 31 / 24, inPoint: 48 / 24, outPoint: 217 / 24 })
  const originalOutPoint = layer.outPoint
  const selection = JSON.parse(JSON.stringify(select(), (_, value) =>
    typeof value === 'number' && !Number.isInteger(value) ? Number(value.toPrecision(13)) : value))
  assert.notEqual(selection.composition.frameDuration, comp.frameDuration)
  assert.notEqual(selection.layers[0].outPoint, originalOutPoint)
  assert.deepEqual(apply(selection, [{ layerId: layer.id, cuts: [4.25] }]), {
    ok: true, data: { applied: 1, segments: 2 },
  })
  const tail = layers.find((item) => item.id !== layer.id)
  assert.equal(layer.outPoint, 4.25)
  assert.equal(tail.outPoint, originalOutPoint)
  assert.equal(tail.startTime, layer.startTime)
})

function markerTrack(entries, beforeWrite = () => {}) {
  const keys = new Map(entries.map(([time, comment]) => [time, { comment, duration: 0.2 }]))
  const times = () => [...keys.keys()].sort((a, b) => a - b)
  return {
    get numKeys() { return keys.size },
    keyTime(index) { return times()[index - 1] },
    keyValue(index) { return keys.get(this.keyTime(index)) },
    nearestKeyIndex(time) {
      return times().reduce((best, value, index, list) =>
        Math.abs(value - time) < Math.abs(list[best - 1] - time) ? index + 1 : best, 1)
    },
    setValueAtTime(time, value) { beforeWrite(time, value); keys.set(time, value) },
    removeKey(index) { assert.ok(keys.delete(this.keyTime(index))) },
    entries() { return times().map(time => [time, keys.get(time).comment]) },
  }
}

test('writes beats in composition seconds to the captured layers and comp, clearing only frozen ranges', () => {
  const { app, comp, otherComp, addLayer, select, dispatch, writes } = fixture()
  const first = addLayer(comp, { outPoint: 4.8 })
  const second = addLayer(comp, { inPoint: 5.2 })
  first.marker = markerTrack([[2, 'before'], [3, 'existing'], [4, 'keep this note'], [4.8, 'end']])
  second.marker = markerTrack([[5.6, 'layer two']])
  comp.markerProperty = markerTrack([[1, 'before'], [3, 'clear'], [4.5, 'clear'], [5, 'between ranges'], [7, 'end']])
  const selected = select({ range: 'workArea' })
  app.project.activeItem = otherComp
  comp.workAreaStart = 9
  const results = [
    { layerId: first.id, markers: [{ time: 4 }, { time: 4.4, comment: '重音' }] },
    { layerId: second.id, markers: [{ time: 5.6 }, { time: 6 }] },
  ]
  const apply = args => dispatch('applyMarkers', { selection: selected, results, ...args })
  assert.deepEqual(apply({ target: 'layer', clearExisting: false, labelPrefix: '拍' }), { ok: true, data: { applied: 2 } })
  assert.deepEqual(first.marker.entries(), [[2, 'before'], [3, 'existing'], [4, 'keep this note'], [4.4, '拍 重音'], [4.8, 'end']])
  assert.deepEqual(second.marker.entries(), [[5.6, 'layer two'], [6, '拍 1']])
  assert.deepEqual(apply({ target: 'layer', clearExisting: true, labelPrefix: '' }), { ok: true, data: { applied: 4 } })
  assert.deepEqual(first.marker.entries(), [[2, 'before'], [4, ''], [4.4, ''], [4.8, 'end']])
  assert.deepEqual(second.marker.entries(), [[5.6, ''], [6, '']])
  assert.deepEqual(apply({ target: 'comp', clearExisting: true }), { ok: true, data: { applied: 4 } })
  assert.deepEqual(comp.markerProperty.entries(), [[1, 'before'], [4, ''], [4.4, '重音'], [5, 'between ranges'],
    [5.6, ''], [6, ''], [7, 'end']])
  assert.equal(app.project.activeItem, otherComp)
  assert.deepEqual(writes, Array(3).fill(['AeLocalizer 写入节拍标记', 'end']).flat())
})

test('comp beats at the same time are counted once and restore all earlier edits when a write fails', () => {
  const { comp, addLayer, select, dispatch, writes } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp)
  const selected = select()
  comp.markerProperty = markerTrack([])
  const results = [{ layerId: first.id, markers: [{ time: 4 }] },
    { layerId: second.id, markers: [{ time: 4 }, { time: 6 }] }]
  const apply = target => dispatch('applyMarkers', { selection: selected, target, clearExisting: true, results })
  assert.deepEqual(apply('comp'), { ok: true, data: { applied: 2 } })
  assert.deepEqual(comp.markerProperty.entries(), [[4, ''], [6, '']])
  first.marker = markerTrack([[3, 'first']])
  second.marker = markerTrack([[5, 'second']], (time) => {
    if (time === 6) throw new Error('test marker write failure')
  })
  assert.equal(apply('layer').error.code, 'host_error')
  assert.deepEqual(first.marker.entries(), [[3, 'first']])
  assert.deepEqual(second.marker.entries(), [[5, 'second']])
  assert.equal(first.marker.keyValue(1).duration, 0.2)
  assert.equal(second.marker.keyValue(1).duration, 0.2)
  assert.deepEqual(writes, ['AeLocalizer 写入节拍标记', 'end', 'AeLocalizer 写入节拍标记', 'end'])
  second.inPoint = 3
  assert.equal(apply('layer').error.code, 'stale_selection')
  assert.equal(writes.length, 4)
})

test('validates all affected layers before creating an undo group', () => {
  for (const mutate of [
    ({ second }) => { second.inPoint = 2.04 },
    ({ second }) => { second.startTime = 1 },
    ({ second }) => { second.timeRemapEnabled = true },
    ({ second }) => { second.remove() },
    ({ source }) => { source.id += 1 },
    ({ source }) => { source.file.fsName += '.mp4' },
    ({ source }) => { source.file.modified = new Date(2) },
    ({ comp }) => { comp.frameDuration = 1 / 30 },
    ({ app }) => { app.project.rootFolder = {} },
  ]) {
    const f = fixture()
    const first = f.addLayer(f.comp)
    const second = f.addLayer(f.comp)
    const selection = f.select()
    mutate({ ...f, second })
    const response = f.apply(selection, [
      { layerId: first.id, cuts: [4] }, { layerId: second.id, cuts: [5] },
    ])
    assert.equal(response.error?.code, 'stale_selection', JSON.stringify(response))
    assert.equal(first.outPoint, 9)
    assert.deepEqual(f.writes, [])
  }
})

test('keeps the open project session when CEP reloads the bridge in the same engine', () => {
  const { app, comp, addLayer, select, apply, loadBridge, writes } = fixture()
  const layer = addLayer(comp)
  const selection = select()
  const results = [{ layerId: layer.id, cuts: [4] }]
  loadBridge()
  assert.deepEqual(select().project, selection.project)
  assert.deepEqual(apply(selection, results), { ok: true, data: { applied: 1, segments: 2 } })

  const freshSelection = select()
  app.project.rootFolder = {}
  loadBridge()
  assert.notEqual(select().project.sessionId, freshSelection.project.sessionId)
  assert.equal(apply(freshSelection, [{ layerId: layer.id, cuts: [3] }]).error?.code, 'stale_selection')
  assert.deepEqual(writes, ['AeLocalizer 分段', 'end'])
})

test('closing a project retires invalid AE references before polling the empty project', () => {
  const { app, comp, context, addLayer, select, dispatch, writes } = fixture()
  const first = addLayer(comp)
  first.properties['ADBE Effect Parade'] = group([{ ...group([]), propertyIndex: 1, matchName: 'Blur', name: 'Blur' }])
  const before = select()
  const oldRoot = app.project.rootFolder
  oldRoot.invalid = comp.invalid = true
  app.project.rootFolder = {}
  app.project.file = app.project.activeItem = null
  // Node 对失效对象做严格比较不会抛出 AE 的异常，单独记录旧引用的有效性检查。
  const checked = new Set()
  context.isValid = item => { checked.add(item); return !item.invalid }
  assert.equal(dispatch('locateEffect', before.effects[0]).error?.code, 'stale_selection')
  assert.ok(checked.has(comp))
  const after = select()
  assert.ok(checked.has(oldRoot))
  assert.equal(after.composition, null)
  assert.deepEqual(after.layers, [])
  assert.notEqual(after.project.sessionId, before.project.sessionId)
  assert.notEqual(after.selectionToken, before.selectionToken)
  assert.deepEqual(dispatch('projectIdentity', {}).data.project, after.project)
  assert.equal(select().selectionToken, after.selectionToken)
  assert.equal(dispatch('verifyMediaSelection', { selection: before }).error?.code, 'stale_selection')
  assert.deepEqual(writes, [])
})

test('lightweight project identity shares the selection session without inspecting selected layers', () => {
  const { app, comp, select, dispatch } = fixture()
  const before = select().project
  Object.defineProperty(comp, 'selectedLayers', { get() { throw new Error('identity read must not inspect selection') } })
  const identity = () => dispatch('projectIdentity', {}).data
  assert.deepEqual(identity(), { project: before, compName: comp.name })
  app.project.file = { fsName: 'E:/saved.aep' }
  assert.deepEqual(identity().project, { path: 'E:/saved.aep', sessionId: before.sessionId })
  app.project.rootFolder = {}
  const reopened = identity()
  assert.equal(reopened.project.path, 'E:/saved.aep')
  assert.notEqual(reopened.project.sessionId, before.sessionId)
  assert.equal(reopened.compName, comp.name)
})

test('rejects boundary and duplicate cuts and keeps an empty cut list read-only', () => {
  const { comp, addLayer, select, apply, writes } = fixture()
  const layer = addLayer(comp)
  const selection = select()
  for (const cuts of [[2], [2.001], [9], [3, 3.001], ['4']]) {
    assert.equal(apply(selection, [{ layerId: layer.id, cuts }]).error?.code, 'invalid_cut')
  }
  assert.deepEqual(apply(selection, [{ layerId: layer.id, cuts: [] }]), {
    ok: true, data: { applied: 0, segments: 0 },
  })
  assert.deepEqual(writes, [])
})

test('rolls back earlier layer edits and removes duplicates after a later AE write throws', () => {
  const { comp, addLayer, layers, select, apply, writes } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp)
  const selection = select()
  const duplicate = second.duplicate
  second.duplicate = function () {
    const copy = duplicate.call(this)
    Object.defineProperty(copy, 'inPoint', { set() { throw new Error('Test AE trim failure') } })
    return copy
  }
  const response = apply(selection, [
    { layerId: first.id, cuts: [4] }, { layerId: second.id, cuts: [5] },
  ])
  assert.equal(response.error?.code, 'host_error')
  assert.deepEqual(layers.map((layer) => [layer.id, layer.inPoint, layer.outPoint]), [
    [first.id, 2, 9], [second.id, 2, 9],
  ])
  assert.deepEqual(writes, ['AeLocalizer 分段', 'end'])
})

test('distinguishes source-read video from layers that require an AE render', () => {
  const { comp, otherComp, addLayer, select } = fixture()
  addLayer(comp)
  addLayer(comp, { source: otherComp })
  addLayer(comp, { timeRemapEnabled: true })
  addLayer(comp, { stretch: 75 })
  addLayer(comp, { locked: true })
  addLayer(comp, { threeDLayer: true })
  const masked = addLayer(comp)
  masked.properties['ADBE Mask Parade'] = group([{ name: 'Mask 1' }])
  assert.deepEqual(select().layers.map((layer) => layer.eligible), [true, false, false, false, false, false, false])
  for (const layer of select().layers.slice(1)) {
    assert.equal(typeof layer.reason, 'string')
    assert.equal(layer.sourceIn, null)
    assert.equal(layer.sourceOut, null)
  }
})

test('checks the enabled styles in AE layer style groups', () => {
  const { comp, addLayer, select } = fixture()
  const layer = addLayer(comp)
  const base = { matchName: 'ADBE Blend Options Group', enabled: true }
  const dropShadow = { matchName: 'dropShadow/enabled', enabled: false }
  layer.properties['ADBE Layer Styles'] = group([base, dropShadow])
  assert.equal(select().layers[0].eligible, true)
  dropShadow.enabled = true
  const styled = select().layers[0]
  assert.equal(styled.eligible, false)
  assert.match(styled.reason, /图层样式/)
})

test('accepts neutral third transform coordinates on 2D footage', () => {
  const { comp, addLayer, select } = fixture()
  const transform = addLayer(comp).property('ADBE Transform Group')
  const anchor = transform.property('ADBE Anchor Point')
  const position = transform.property('ADBE Position')
  const scale = transform.property('ADBE Scale')
  anchor.value = [960, 540, 0]
  position.value = [960, 540, 0]
  scale.value = [100, 100, 100]
  assert.equal(select().layers[0].eligible, true)

  scale.value = [100, 100, 90]
  assert.equal(select().layers[0].eligible, false)
  scale.value = [100, 100, 100]
  position.value = [960, 540, 1]
  assert.equal(select().layers[0].eligible, false)
})

test('locates the selected effect or a nested parameter and rejects AE-invalidated references', () => {
  const { comp, addLayer, select, dispatch, writes } = fixture()
  const layer = addLayer(comp)
  const parameter = {
    propertyType: 1, propertyIndex: 1, matchName: 'ADBE Gaussian Blur 2-0001', name: 'Blurriness',
  }
  const effect = {
    ...group([group([parameter])]), propertyIndex: 1, matchName: 'ADBE Gaussian Blur 2', name: 'Gaussian Blur',
  }
  layer.properties['ADBE Effect Parade'] = group([effect])
  const snapshot = select({ includeParameters: true })
  assert.deepEqual(snapshot.effects[0].parameters, [{
    name: 'Blurriness', matchName: 'ADBE Gaussian Blur 2-0001', path: [1, 1],
  }])
  const args = snapshot.effects[0]
  const parameterArgs = { ...args, parameterPath: [1, 1], parameterMatchName: parameter.matchName }
  assert.deepEqual(dispatch('locateEffect', args), { ok: true, data: { selected: true } })
  assert.equal(effect.selected, true)
  assert.equal(dispatch('locateEffect', parameterArgs).ok, true)
  assert.equal(parameter.selected, true)
  parameter.invalid = true
  assert.equal(dispatch('locateEffect', parameterArgs).error?.code, 'stale_selection')
  effect.invalid = true
  assert.equal(dispatch('locateEffect', args).error?.code, 'stale_selection')
  assert.deepEqual(writes, [])
})

test('a sibling panel polling without parameters preserves the rich selection references only while the stack matches', () => {
  const { comp, addLayer, select, dispatch } = fixture()
  const layer = addLayer(comp)
  const parameter = { propertyType: 1, propertyIndex: 1, matchName: 'AE Blur-0001', name: 'Blurriness' }
  const effect = { ...group([parameter]), propertyIndex: 1, matchName: 'AE Blur', name: 'Blur' }
  layer.properties['ADBE Effect Parade'] = group([effect])
  const rich = select({ includeParameters: true })
  assert.equal(rich.effects[0].parameters.length, 1)
  const lean = select({ includeParameters: false, range: 'workArea' })
  assert.equal(lean.effects[0].parameters, undefined)
  assert.equal(lean.selectionToken, rich.selectionToken)
  assert.equal(lean.effects[0].refId, rich.effects[0].refId)
  const path = { parameterPath: [1], parameterMatchName: parameter.matchName }
  const args = { ...rich.effects[0], ...path }
  assert.deepEqual(dispatch('locateEffect', args), { ok: true, data: { selected: true } })
  assert.equal(parameter.selected, true)
  effect.name = 'Renamed Blur'
  select({ includeParameters: false })
  assert.equal(dispatch('locateEffect', args).error?.code, 'stale_selection')
  const refreshed = select({ includeParameters: true })
  assert.equal(dispatch('locateEffect', { ...refreshed.effects[0], ...path }).ok, true)
});

test('audits installed and missing effects across all layers without changing the selected effect references', () => {
  const { app, comp, otherComp, source, addLayer, select, dispatch, writes } = fixture()
  const active = addLayer(comp)
  const unselected = addLayer(comp, { selected: false })
  const elsewhere = addLayer(otherComp, { selected: false })
  const blur = 'ADBE Gaussian Blur 2', glow = 'Sapphire Glow', hidden = 'Synthetic Control'
  let valueReads = 0
  function effect(matchName, name, terms, nested = false) {
    const parameters = terms.map((term, index) => ({
      propertyType: 1, propertyIndex: index + 1, matchName: `${matchName}-${index + 1}`, name: term,
      get value() { valueReads++; return 0 },
    }))
    return { ...group(nested ? [group(parameters)] : parameters), propertyIndex: 1, matchName, name }
  }
  const selectedEffect = effect(blur, '自定义模糊名称', ['Blurriness'], true)
  active.properties['ADBE Effect Parade'] = group([selectedEffect])
  unselected.properties['ADBE Effect Parade'] = group([effect(blur, 'Gaussian Blur', ['Blurriness', 'Blur Dimensions'])])
  elsewhere.properties['ADBE Effect Parade'] = group([
    effect(glow, 'S_Glow', ['Threshold']), effect(hidden, 'Hidden Control', []),
  ])
  app.effects = [
    { matchName: blur, displayName: 'Gaussian Blur', category: 'Blur' },
    { matchName: glow, displayName: 'S_Glow', category: '', version: '0.0x0' },
    { matchName: hidden, displayName: 'Hidden Control', category: '', version: '1.0x1' },
  ]
  const items = [source, comp, otherComp]
  Object.assign(app.project, { numItems: items.length, item: index => items[index - 1] })
  const selection = select({ includeParameters: true })
  const blurRow = {
    name: 'Gaussian Blur', matchName: blur, count: 2, missing: false, parameters: ['Blurriness', 'Blur Dimensions'],
  }
  assert.deepEqual(dispatch('auditProjectEffects', { scope: 'activeComp' }), {
    ok: true, data: { scope: 'activeComp', compCount: 1, layerCount: 2, truncated: false, effects: [blurRow] },
  })
  assert.deepEqual(dispatch('auditProjectEffects', { scope: 'project' }), {
    ok: true, data: { scope: 'project', compCount: 2, layerCount: 3, truncated: false, effects: [
      blurRow,
      { name: 'S_Glow', matchName: glow, count: 1, missing: true, parameters: ['Threshold'] },
      { name: 'Hidden Control', matchName: hidden, count: 1, missing: false, parameters: [] },
    ] },
  })
  assert.equal(app.project.activeItem, comp)
  assert.equal(active.selected, true)
  assert.equal(unselected.selected, false)
  assert.equal(valueReads, 0)
  assert.deepEqual(writes, [])
  const parameter = selection.effects[0].parameters[0]
  assert.deepEqual(dispatch('locateEffect', {
    ...selection.effects[0], parameterPath: parameter.path, parameterMatchName: parameter.matchName,
  }), { ok: true, data: { selected: true } })

  app.project.activeItem = source
  assert.deepEqual(dispatch('auditProjectEffects', { scope: 'activeComp' }), {
    ok: true, data: { scope: 'activeComp', compCount: 0, layerCount: 0, truncated: false, effects: [] },
  })
  assert.equal(dispatch('auditProjectEffects', { scope: 'selection' }).error.code, 'invalid_request')
})

test('project audit stops at 200 compositions and 2000 layers and flags omitted items', () => {
  const { app, comp, dispatch } = fixture()
  app.effects = []
  const project = app.project
  project.item = () => comp
  project.numItems = 200
  const audit = scope => {
    const response = dispatch('auditProjectEffects', { scope })
    assert.equal(response.ok, true, JSON.stringify(response))
    return response.data
  }
  assert.deepEqual(audit('project'), { scope: 'project', compCount: 200, layerCount: 0, truncated: false, effects: [] })
  project.numItems++
  assert.deepEqual(audit('project'), { scope: 'project', compCount: 200, layerCount: 0, truncated: true, effects: [] })

  let visited = 0
  const layer = { property: () => null }
  const large = Object.assign(Object.create(Object.getPrototypeOf(comp)), {
    numLayers: 2000, layer() { visited++; return layer },
  })
  project.activeItem = large
  assert.deepEqual(audit('activeComp'), { scope: 'activeComp', compCount: 1, layerCount: 2000, truncated: false, effects: [] })
  large.numLayers++
  assert.deepEqual(audit('activeComp'), { scope: 'activeComp', compCount: 1, layerCount: 2000, truncated: true, effects: [] })
  assert.equal(visited, 4000)

  large.numLayers = 1500
  project.numItems = 2
  project.item = () => large
  visited = 0
  assert.deepEqual(audit('project'), { scope: 'project', compCount: 2, layerCount: 2000, truncated: true, effects: [] })
  assert.equal(visited, 2000)
})

test('imports overlays and editable captions into the captured composition and range after switching selection', () => {
  const { comp, otherComp, app, addLayer, select, dispatch, files, layers, writes } = fixture()
  const target = addLayer(comp)
  const name = 'E:\\素材\\结果.mov'
  files.set(name, { duration: 2, width: 3840, height: 2160 })
  comp.workAreaStart = 3
  const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
  assert.equal(prepared.ok, true, JSON.stringify(prepared))
  assert.equal(typeof prepared.data.selection.layers[0].mediaFingerprint, 'string')
  assert.deepEqual(prepared.data.inputs, [])
  target.selected = false
  comp.time = 9
  app.project.activeItem = otherComp
  const first = dispatch('applyMediaOutputs', {
    selection: prepared.data.selection, results: [{ layerId: target.id, artifacts: [
      { path: name, name: '增强', start: 4, duration: 2, mediaType: 'video' },
    ] }],
  })
  assert.deepEqual(first, { ok: true, data: { applied: 1, layers: 1 } })
  const overlay = layers[0]
  assert.deepEqual([overlay.inPoint, overlay.outPoint, overlay.name, overlay.containingComp], [4, 6, '增强', comp])
  assert.deepEqual(Array.from(overlay.property('ADBE Transform Group').property('ADBE Scale').value), [50, 50])
  const second = dispatch('applySubtitles', {
    selection: prepared.data.selection, results: [{ layerId: target.id, language: 'ja',
      captions: [{ start: 0.5, end: 1.5, text: '映像' }] }],
  })
  assert.deepEqual(second, { ok: true, data: { applied: 1, layers: 1 } })
  const caption = layers[0]
  assert.equal(caption.property('ADBE Text Properties').property('ADBE Text Document').value.text, '映像')
  assert.deepEqual([caption.inPoint, caption.outPoint, layers[1], layers[2]], [3.5, 4.5, overlay, target])
  assert.equal(comp.time, 9)
  assert.deepEqual(writes, ['AeLocalizer 导入处理结果', 'end', 'AeLocalizer 创建字幕层', 'end'])
})

test('aligns unrepresentable ASR times to the same visible frames when creating and correcting text', () => {
  const { comp, addLayer, select, dispatch, layers, diagnostics } = fixture()
  comp.frameDuration = 1 / 30
  const target = addLayer(comp)
  const selection = select()
  const addText = comp.layers.addBoxText
  comp.layers.addBoxText = size => {
    const layer = addText(size)
    for (const field of ['inPoint', 'outPoint']) {
      let time = layer[field]
      Object.defineProperty(layer, field, {
        get: () => time,
        set: value => { time = Math.round(value * 30720) / 30720 },
      })
    }
    return layer
  }
  const results = [{ layerId: target.id, locale: 'original', cues: [{ start: 0.16, end: 3.36, text: '小猫' }] }]
  assert.equal(dispatch('applySubtitles', { selection, results }).ok, true)
  const caption = layers[0]
  assert.deepEqual([caption.inPoint, caption.outPoint], [65 / 30, 161 / 30])
  results[0].cues = [{ start: 0.24, end: 1.28, text: '窗台上的小猫' }]
  assert.equal(dispatch('applySubtitles', { selection, results, corrections: true }).ok, true)
  assert.deepEqual([caption.inPoint, caption.outPoint], [68 / 30, 99 / 30])
  assert.equal(diagnostics.filter(line => line.includes('aligning caption')).length, 2)
})

test('avoids duplicate subtitle layers and writes a correction to the existing editable layer', () => {
  const { comp, addLayer, select, dispatch, layers, writes } = fixture()
  const target = addLayer(comp)
  const selection = select()
  const results = [
    { layerId: target.id, language: '简体中文', locale: 'zh', visible: true, cues: [{ start: 0.5, end: 1.5, text: '你好' }] },
    { layerId: target.id, language: '日语', locale: 'ja', visible: false, cues: [{ start: 0.5, end: 1.5, text: 'こんにちは' }] },
  ]
  assert.deepEqual(dispatch('applySubtitles', { selection, results }).data,
    { applied: 2, layers: 2, preview: 'outside_cue', nearestCue: { start: 2.5, end: 3.5 } })
  assert.deepEqual(comp.selectedLayers, [target])
  const [ja, zh] = layers
  const source = zh.property('ADBE Text Properties').property('ADBE Text Document')
  source.value.text = 'AE 内编辑'
  source.value.fontSize = 37
  assert.deepEqual(dispatch('applySubtitles', { selection, results }).data,
    { applied: 0, layers: 0, preview: 'outside_cue', nearestCue: { start: 2.5, end: 3.5 } })
  assert.equal(source.value.text, 'AE 内编辑')
  assert.deepEqual(writes, ['AeLocalizer 创建字幕层', 'end'])

  const correction = { ...results[0], cues: [{ start: 1, end: 2, text: '面板校对' }] }
  assert.deepEqual(dispatch('applySubtitles', { selection, results: [correction], corrections: true }).data,
    { applied: 1, layers: 0 })
  assert.deepEqual([source.value.text, source.value.fontSize, zh.inPoint, zh.outPoint], ['面板校对', 37, 3, 4])
  assert.equal(ja.property('ADBE Text Properties').property('ADBE Text Document').value.text, 'こんにちは')
  assert.deepEqual(layers, [ja, zh, target])
  assert.deepEqual(writes, ['AeLocalizer 创建字幕层', 'end', 'AeLocalizer 创建字幕层', 'end'])
})

test('returns to the same composition viewer and reports solo and playhead state without changing the timeline', () => {
  const { app, comp, otherComp, source, addLayer, select, dispatch, writes, ViewerType } = fixture()
  const picture = addLayer(comp, { selected: false, solo: true, locked: true })
  const target = addLayer(comp)
  const selection = select()
  const results = [{
    layerId: target.id, locale: 'zh', visible: true,
    cues: [{ start: 0.5, end: 1.5, text: '第一句' }, { start: 4, end: 5, text: '第二句' }],
  }]
  comp.time = 3
  app.activeViewer = { type: ViewerType.VIEWER_LAYER, item: target }
  assert.deepEqual(dispatch('applySubtitles', { selection, results }).data, { applied: 2, layers: 2, preview: 'solo_blocks' })
  assert.deepEqual(app.activeViewer, { type: ViewerType.VIEWER_COMPOSITION, item: comp })
  assert.deepEqual([comp.time, picture.enabled, picture.solo, picture.locked], [3, true, true, true])

  comp.time = 5
  assert.deepEqual(dispatch('applySubtitles', { selection, results }).data,
    { applied: 0, layers: 0, preview: 'outside_cue', nearestCue: { start: 6, end: 7 } })
  assert.equal(comp.time, 5)
  const footageViewer = { type: ViewerType.VIEWER_FOOTAGE }
  app.activeViewer = footageViewer
  assert.deepEqual(dispatch('applySubtitles', { selection, results }).data,
    { applied: 0, layers: 0, preview: 'outside_cue', nearestCue: { start: 6, end: 7 } })
  assert.deepEqual(app.activeViewer, { type: ViewerType.VIEWER_COMPOSITION, item: comp })
  assert.equal(comp.time, 5)

  app.project.activeItem = source
  app.activeViewer = footageViewer
  assert.deepEqual(dispatch('applySubtitles', { selection, results }).data,
    { applied: 0, layers: 0, preview: 'other_comp' })
  assert.equal(app.activeViewer, footageViewer)

  const unrelatedViewer = { type: ViewerType.VIEWER_LAYER }
  app.project.activeItem = otherComp
  app.activeViewer = unrelatedViewer
  assert.deepEqual(dispatch('applySubtitles', { selection, results }).data,
    { applied: 0, layers: 0, preview: 'other_comp' })
  assert.equal(app.activeViewer, unrelatedViewer)
  assert.deepEqual(writes, ['AeLocalizer 创建字幕层', 'end'])
})

test('places wrapped subtitles above the picture and displays an existing language without replacing its text', () => {
  const { app, comp, otherComp, addLayer, select, dispatch, layers, writes } = fixture()
  const picture = addLayer(comp, { selected: false, name: '上方画面' })
  const target = addLayer(comp)
  const selection = select()
  const text = '所以，我的同胞们，不要问你的国家能为你做些什么，而要问你自己能为国家做些什么。'
  const results = [
    { layerId: target.id, locale: 'zh', visible: true, cues: [{ start: 0.5, end: 1.5, text }] },
    { layerId: target.id, locale: 'ja', visible: false, cues: [{ start: 0.5, end: 1.5, text: '文字のテストです。' }] },
  ]
  comp.time = 3
  assert.deepEqual(dispatch('applySubtitles', { selection, results }).data, { applied: 2, layers: 2, preview: 'in_cue' })
  const [ja, zh] = layers
  assert.deepEqual(layers, [ja, zh, picture, target])
  assert.deepEqual([ja.enabled, zh.enabled], [false, true])
  const chinese = zh.property('ADBE Text Properties').property('ADBE Text Document')
  assert.deepEqual([chinese.value.text, chinese.value.font, chinese.value.fontSize], [text, 'MicrosoftYaHei-Bold', 54])
  assert.ok(zh.boxSize[0] < comp.width)
  const transform = zh.property('ADBE Transform Group')
  assert.deepEqual(Array.from(transform.property('ADBE Position').value), [960, 972])
  assert.ok(transform.property('ADBE Anchor Point').value[1] > chinese.value.fontSize)

  const japanese = ja.property('ADBE Text Properties').property('ADBE Text Document')
  japanese.value.text = 'AE で編集した訳文'
  japanese.value.fontSize = 39
  picture.moveToBeginning()
  const visible = [{ ...results[1], visible: true }]
  assert.deepEqual(dispatch('applySubtitles', { selection, results: visible }).data,
    { applied: 2, layers: 0, preview: 'in_cue' })
  assert.deepEqual(layers, [ja, picture, zh, target])
  assert.deepEqual([ja.enabled, zh.enabled, picture.enabled, target.enabled], [true, false, true, true])
  assert.deepEqual([japanese.value.text, japanese.value.fontSize], ['AE で編集した訳文', 39])
  assert.deepEqual(comp.selectedLayers, [target])
  assert.equal(comp.time, 3)

  app.project.activeItem = otherComp
  assert.deepEqual(dispatch('applySubtitles', { selection, results: visible }).data,
    { applied: 0, layers: 0, preview: 'other_comp' })
  assert.deepEqual(writes, ['AeLocalizer 创建字幕层', 'end', 'AeLocalizer 创建字幕层', 'end'])
})

test('rechecks effect values before writing and rolls back an incompatible second source replacement', () => {
  const { comp, source, addLayer, select, dispatch, files, imports, writes } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp)
  const effect = { propertyType: 1, matchName: 'ADBE Parameter', value: 12 }
  second.properties['ADBE Effect Parade'] = group([effect])
  const originally = select()
  assert.equal(originally.layers[1].mediaMode, 'render')
  second.selected = false
  const original = dispatch('prepareMedia', { selection: select() }).data.selection
  first.property('ADBE Transform Group').property('ADBE Opacity').value = 99
  const response = dispatch('applySubtitles', { selection: original, results: [{ layerId: first.id,
    captions: [{ start: 0, end: 1, text: 'Stale' }] }] })
  assert.equal(response.error.code, 'stale_selection')
  assert.deepEqual(writes, [])

  first.property('ADBE Transform Group').property('ADBE Opacity').value = 100
  delete second.properties['ADBE Effect Parade']
  second.selected = true
  files.set('E:/工作/好.mov', { duration: 7 })
  files.set('E:/工作/不同尺寸.mov', { duration: 7, width: 800 })
  const replaced = dispatch('applyMediaOutputs', {
    selection: select(), mode: 'replace', results: [
      { layerId: first.id, artifacts: [{ path: 'E:/工作/好.mov', kind: 'video' }] },
      { layerId: second.id, artifacts: [{ path: 'E:/工作/不同尺寸.mov', kind: 'video' }] },
    ],
  })
  assert.equal(replaced.error.code, 'cannot_replace')
  assert.deepEqual([first.source, first.startTime, first.inPoint, first.outPoint], [source, 1.25, 2, 9])
  assert.deepEqual(imports, [])
  assert.deepEqual(writes, ['AeLocalizer 替换图层素材', 'end'])
})

test('matte sequence selection reports the source frame after trimming, stretching and remapping', () => {
  const { comp, source, addLayer, select } = fixture()
  source.file.fsName = 'E:\\中文 文件\\alpha\\frame-00000001.png'
  const target = addLayer(comp, { stretch: 125, startTime: 3.5, inPoint: 3.6, outPoint: 4.1 })
  comp.time = 3.8
  assert.equal(select().layers[0].sequenceFrame, 6)
  comp.time = 3.849
  assert.equal(select().layers[0].sequenceFrame, 6)
  comp.time = 3.85
  assert.equal(select().layers[0].sequenceFrame, 7)
  target.timeRemapEnabled = true
  const property = target.property.bind(target)
  target.property = key => key === 'ADBE Time Remapping' ? { valueAtTime: t => t - 3.37 } : property(key)
  assert.equal(select().layers[0].sequenceFrame, 12)
})

test('matte retouch replaces only the selected matching sequence and preserves layer edits in one undo group', () => {
  const { comp, source, addLayer, dispatch, files, imports, writes } = fixture()
  const original = { path: 'E:/old/frame-00000001.png', mediaType: 'sequence', frames: 15, frameRate: 25, width: 1920, height: 1080 }
  const corrected = { ...original, path: 'E:/new/frame-00000001.png' }
  files.set(corrected.path, { duration: 0.6 })
  const target = addLayer(comp, { stretch: 125, startTime: 3.5, inPoint: 3.6, outPoint: 4.1 })
  const position = target.property('ADBE Transform Group').property('ADBE Position')
  position.setValue([543, 321])
  const apply = () => dispatch('replaceMatteLayer', { original, corrected })
  assert.equal(apply().error.code, 'wrong_matte_layer')
  source.file.fsName = original.path
  source.duration = 0.6
  const other = addLayer(comp)
  assert.equal(apply().error.code, 'wrong_matte_layer')
  other.selected = false
  target.locked = true
  assert.equal(apply().error.code, 'wrong_matte_layer')
  target.locked = false
  assert.deepEqual(writes, [])
  assert.deepEqual(imports, [])
  const index = target.index
  assert.equal(apply().data.matteReplaced, true)
  assert.equal(imports.length, 1)
  assert.equal(target.source, imports[0])
  assert.equal(imports[0].sequence, true)
  assert.equal(imports[0].mainSource.conformFrameRate, 25)
  assert.equal(other.source, source)
  assert.deepEqual([target.index, target.startTime, target.inPoint, target.outPoint, target.stretch, position.value],
    [index, 3.5, 3.6, 4.1, 125, [543, 321]])
  assert.deepEqual(writes, ['AeLocalizer 替换所选抠图层', 'end'])
})

test('自动修补仅替换提交时锁定的层，拒绝同源副本及静默替换失败', () => {
  const { comp, source, addLayer, dispatch, files, imports } = fixture()
  const old = { path: 'E:/old/frame-00000001.png', mediaType: 'sequence', frames: 15, frameRate: 25, width: 1920, height: 1080 }
  const corrected = { ...old, path: 'E:/output/frame-00000001.png' }
  source.file.fsName = old.path
  source.duration = 0.6
  files.set(corrected.path, { duration: 0.6 })
  const first = addLayer(comp)
  const second = addLayer(comp, { selected: false })
  const selection = dispatch('selection', {}).data
  const target = { projectSessionId: selection.project.sessionId, compId: comp.id, layerId: first.id, sourceId: source.id }
  const replace = (overrides = {}) => dispatch('replaceMatteLayer', { original: old, corrected, target: { ...target, ...overrides } })
  for (const changed of [{ compId: -1 }, { sourceId: -1 }, { projectSessionId: 'other' }]) {
    assert.equal(replace(changed).error.code, 'stale_selection')
  }
  first.selected = false
  second.selected = true
  assert.equal(replace().error.code, 'stale_selection')
  assert.equal(imports.length, 0)
  first.selected = true
  second.selected = false
  const realReplace = first.replaceSource
  first.replaceSource = () => {}
  assert.equal(replace().error.code, 'cannot_replace')
  assert.equal(imports.length, 0)
  first.replaceSource = realReplace
  assert.equal(replace().data.matteReplaced, true)
  assert.equal(first.source.file.fsName, corrected.path)
  assert.equal(second.source, source)
})

test('renders a masked layer alone, restores the prior queue and detects a later mask edit', () => {
  const { app, comp, otherComp, addLayer, select, dispatch, files, layers, writes } = fixture()
  const target = addLayer(comp)
  const other = addLayer(comp, { selected: false, solo: true })
  const mask = { propertyType: 1, value: 80 }
  target.properties['ADBE Mask Parade'] = group([mask])
  comp.duplicate = function () {
    const copies = [target, other].map(({ selected, solo }) => addLayer(otherComp, { selected, solo }))
    otherComp.remove = () => copies.forEach((layer) => layer.remove())
    return otherComp
  }
  const existing = { render: true }
  const queued = [existing]
  let expectedSpan = [2, 7]
  const queue = {
    rendering: false,
    get numItems() { return queued.length },
    item: (index) => queued[index - 1],
    items: { add(item) {
      const output = { templates: [], file: { name: 'Default.mov' }, getSettings: () => ({ Channels: 'RGB + Alpha' }) }
      const entry = { item, output, outputModule: () => output, remove: () => queued.pop() }
      queued.push(entry)
      return entry
    } },
    render() {
      assert.equal(app.undoDepth, 0)
      assert.deepEqual(writes, [])
      assert.equal(existing.render, false)
      const newItem = queued[1]
      assert.deepEqual([newItem.item.layer(1).enabled, newItem.item.layer(2).enabled, newItem.item.layer(2).solo], [true, false, false])
      assert.deepEqual([newItem.timeSpanStart, newItem.timeSpanDuration], expectedSpan)
      files.set(newItem.output.file.fsName, {})
      newItem.status = 1
    },
  }
  app.project.renderQueue = queue
  const prepared = dispatch('prepareMedia', {
    selection: select(), kinds: ['video'], outputs: [{ layerId: target.id, path: 'E:/工作/取样.avi' }],
  })
  assert.equal(prepared.ok, true, JSON.stringify(prepared))
  assert.deepEqual(prepared.data.inputs, [{ layerId: target.id, path: 'E:/工作/取样.mov', sourceIn: 0, sourceOut: 7 }])
  assert.deepEqual(queued, [{ render: true }])
  assert.deepEqual(layers, [target, other])
  assert.deepEqual(dispatch('verifyMediaSelection', { selection: prepared.data.selection }),
    { ok: true, data: { verified: true } })
  const maskGroup = { ...group([mask]), matchName: 'ADBE Mask Atom' }
  target.properties['ADBE Mask Parade'] = group([maskGroup])
  const fingerprints = new Set()
  for (const [maskMode, inverted] of [['ADD', false], ['ADD', true], ['SUBTRACT', false]]) {
    Object.assign(maskGroup, { maskMode, inverted })
    const sample = dispatch('prepareMedia', { selection: select(), kinds: ['video'],
      outputs: [{ layerId: target.id, path: 'E:/工作/蒙版-' + fingerprints.size + '.avi' }] })
    assert.equal(sample.ok, true, JSON.stringify(sample))
    const row = sample.data.selection.layers[0]
    assert.equal(row.mediaFingerprintComplete, true)
    fingerprints.add(row.mediaFingerprint)
  }
  assert.equal(fingerprints.size, 3)
  target.properties['ADBE Mask Parade'] = group([mask])
  mask.value = 60
  assert.equal(dispatch('verifyMediaSelection', { selection: prepared.data.selection }).error.code, 'stale_selection')
  assert.equal(dispatch('applySceneCuts', {
    selection: prepared.data.selection, results: [{ layerId: target.id, cuts: [4] }],
  }).error.code, 'stale_selection')

  target.source.mainSource.isStill = true
  expectedSpan = [2, comp.frameDuration]
  const still = dispatch('prepareMedia', {
    selection: select(), kinds: ['image'], matteStill: 'person',
    outputs: [{ layerId: target.id, path: 'E:/工作/图片取样.avi' }],
  })
  assert.equal(still.ok, true, JSON.stringify(still))
  assert.equal(still.data.selection.layers[0].matteStillFrame, true)
  assert.deepEqual(still.data.inputs, [{ layerId: target.id, path: 'E:/工作/图片取样.mov', sourceIn: 0, sourceOut: 7 }])

  Object.assign(mask, { numKeys: 1, keyTime: () => 4, keyValue: () => 60 })
  expectedSpan = [2, 7]
  const animated = dispatch('prepareMedia', {
    selection: select(), kinds: ['image'], matteStill: 'person',
    outputs: [{ layerId: target.id, path: 'E:/工作/动画图片取样.avi' }],
  })
  assert.equal(animated.ok, true, JSON.stringify(animated))
  assert.equal(animated.data.selection.layers[0].matteStillFrame, undefined)
  assert.deepEqual(queued, [{ render: true }])
  assert.deepEqual(layers, [target, other])
  assert.deepEqual(writes, [])

  target.source.mainSource.isStill = false
  const add = queue.items.add
  for (const mode of ['missing', 'after', 'invalid', 'noTemplates']) {
    queue.items.add = sample => {
      const entry = add(sample)
      if (mode === 'missing') entry.outputModule = () => null
      entry.output.templates = mode === 'noTemplates' ? null : ['Lossless with Alpha']
      entry.output.applyTemplate = () => { entry.outputModule = () => mode === 'invalid' ? { invalid: true } : null }
      return entry
    }
    const result = dispatch('prepareMedia', { selection: select(), kinds: ['video'],
      outputs: [{ layerId: target.id, path: 'E:/工作/' + mode + '.avi' }] })
    if (mode === 'noTemplates') assert.equal(result.ok, true, JSON.stringify(result))
    else assert.equal(result.error.code, 'render_template', JSON.stringify(result))
    assert.deepEqual(queued, [{ render: true }])
    assert.deepEqual(layers, [target, other])
  }
})

function quickRenderFixture(templates, { canceled = false } = {}) {
  const f = fixture()
  const { app, comp, files } = f
  const original = [{ render: true }, { render: false }, { render: false, status: 1 }]
  const queued = original.slice(), renders = []
  const defaults = { Format: 'QuickTime', Channels: 'RGB', 'Video Output': 'true', extension: '.mov' }
  comp.openInViewer = () => { app.project.activeItem = comp }
  app.project.renderQueue = {
    rendering: false,
    get numItems() { return queued.length },
    item: index => queued[index - 1],
    items: { add(item) {
      let settings = { ...defaults }
      const output = {
        templates: Object.keys(templates),
        file: { name: 'default.mov' },
        applyTemplate(name) {
          settings = { ...defaults, ...templates[name] }
          this.file = { name: 'default' + settings.extension }
        },
        getSettings(format) {
          if (format === 2) return { Channels: settings.channelNumber }
          return { ...settings }
        },
        setSetting(key, value) { settings[key] = value },
      }
      const entry = { item, output, outputModule: () => output, remove: () => queued.splice(queued.indexOf(entry), 1) }
      queued.push(entry)
      return entry
    } },
    render() {
      assert.equal(app.undoDepth, 0, 'renderQueue.render')
      assert.deepEqual(original.map(item => item.render), [false, false, false])
      const entry = queued.at(-1), { output } = entry
      assert.equal(output.postRenderAction, 0)
      renders.push({ comp: entry.item, start: entry.timeSpanStart, duration: entry.timeSpanDuration,
        settings: output.getSettings(1), file: output.file.fsName })
      files.set(output.file.fsName, { partial: canceled })
      if (!canceled) entry.status = 1
      app.project.activeItem = f.otherComp
    },
  }
  function assertQueueRestored(active = comp) {
    assert.deepEqual(queued, original)
    assert.deepEqual(queued.map(item => item.render), [true, false, false])
    assert.equal(app.project.activeItem, active)
  }
  return { ...f, renders, assertQueueRestored }
}

test('quick render uses the work area or layer span of the composition and verifies RGB plus alpha', () => {
  const f = quickRenderFixture({
    'Lossless with Alpha': { Channels: 'RGB' },
    'PNG Lossless with Alpha': { Format: 'PNG Sequence', Channels: 'RGB + Alpha', extension: '.png' },
    'High Quality with Alpha': { Channels: 'RGB + Alpha', Codec: 'ProRes 4444' },
    '使用 Alpha 无损耗': { Format: 'AVI', Channels: 'RGB 加透明通道', channelNumber: 1,
      Color: 'Premultiplied (Matted)', extension: '.avi' },
  })
  const { comp, addLayer, select, dispatch, files, renders, assertQueueRestored, writes } = f
  const workArea = 'E:/工作/工作区.mov'
  assert.deepEqual(dispatch('renderCompositionRange', {
    selection: select(), scope: 'workArea', withAlpha: true, outputPath: workArea,
  }), { ok: true, data: { path: workArea, duration: 4, frameRate: 25 } })
  assert.deepEqual(renders.map(({ comp, start, duration, file, settings }) =>
    [comp.id, start, duration, file, settings.Format, settings.channelNumber, settings.Color]),
  [[comp.id, 3, 4, workArea + '.avi', 'AVI', 1, 'Straight (Unmatted)']])
  assert.deepEqual([...files.keys()], [workArea])
  assertQueueRestored()

  const layer = addLayer(comp, { inPoint: 1.6, outPoint: 9.6 })
  addLayer(comp, { selected: false })
  const outputPath = 'E:/工作/图层区间.mov'
  assert.deepEqual(dispatch('renderCompositionRange', {
    selection: select({ range: 'workArea' }), scope: 'layer', withAlpha: false, outputPath,
  }), { ok: true, data: { path: outputPath, duration: 8, frameRate: 25 } })
  assert.equal(renders[1].comp, comp)
  assert.deepEqual([renders[1].start, renders[1].duration, renders[1].file], [1.6, 8, outputPath])
  assert.ok(layer.enabled)
  assertQueueRestored()
  assert.deepEqual(writes, [])
})

test('quick render rejects missing alpha, removes canceled outputs, and restores the queue on failures', () => {
  const noAlpha = quickRenderFixture({
    'Lossless with Alpha': { Channels: 'Alpha', channelNumber: 2 },
    'High Quality with Alpha': { Channels: 'RGB + Alpha', Codec: 'ProRes 4444' },
  })
  const canceled = quickRenderFixture({}, { canceled: true })
  for (const [scenario, error] of [[noAlpha, 'alpha_module_missing'], [canceled, 'render_failed']]) {
    assert.equal(scenario.dispatch('renderCompositionRange', {
      selection: scenario.select(), withAlpha: scenario === noAlpha, scope: 'workArea', outputPath: 'E:/工作/临时.avi',
    }).error.code, error)
    scenario.assertQueueRestored()
    assert.equal(scenario.files.size, 0)
    assert.deepEqual(scenario.writes, [])
  }
  assert.equal(noAlpha.renders.length, 0)
  assert.equal(canceled.renders.length, 1)
})

test('renames, aligns and relocates anchors with one undo group per operation', () => {
  const { comp, addLayer, select, dispatch, writes } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp)
  const selection = select()
  assert.equal(dispatch('applyLayerTool', { selection, action: 'rename', pattern: '片段 {n} · {name}', start: 12 }).data.applied, 2)
  assert.deepEqual([first.name, second.name], ['片段 12 · 裁剪图层', '片段 13 · 裁剪图层'])
  const firstTransform = first.property('ADBE Transform Group')
  firstTransform.property('ADBE Position').value = [860, 540]
  assert.equal(dispatch('applyLayerTool', { selection, action: 'align', axis: 'x', target: 'composition', edge: 'start' }).ok, true)
  assert.deepEqual(firstTransform.property('ADBE Position').value, [960, 540])
  const before = first.sourcePointToComp([0, 0])
  assert.equal(dispatch('applyLayerTool', { selection, action: 'anchor', x: 0, y: 0 }).ok, true)
  assert.deepEqual(first.sourcePointToComp([0, 0]), before)
  assert.deepEqual(writes, ['AeLocalizer 批量改名', 'end', 'AeLocalizer 对齐图层', 'end', 'AeLocalizer 定位锚点', 'end'])
})

test('mirrors static 2D and 3D Scale on the requested axis and rejects animated selections before editing', () => {
  const { comp, otherComp, addLayer, dispatch, writes } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp, { threeDLayer: true })
  const outside = addLayer(otherComp)
  const scale = (layer) => layer.property('ADBE Transform Group').property('ADBE Scale')
  scale(first).value = [120, 80]
  scale(second).value = [60, -140, 90]

  assert.deepEqual(dispatch('applyLayerTool', { action: 'mirrorX' }), { ok: true, data: { applied: 2 } })
  assert.deepEqual(scale(first).value, [-120, 80])
  assert.deepEqual(scale(second).value, [-60, -140, 90])
  assert.deepEqual(dispatch('applyLayerTool', { action: 'mirrorY' }), { ok: true, data: { applied: 2 } })
  assert.deepEqual(scale(first).value, [-120, -80])
  assert.deepEqual(scale(second).value, [-60, 140, 90])
  assert.deepEqual(scale(outside).value, [100, 100])

  scale(second).numKeys = 2
  assert.equal(dispatch('applyLayerTool', { action: 'mirrorX' }).error.code, 'animated_scale')
  scale(second).numKeys = 0
  scale(second).expressionEnabled = true
  assert.equal(dispatch('applyLayerTool', { action: 'mirrorY' }).error.code, 'expression_enabled')
  second.locked = true
  assert.equal(dispatch('applyLayerTool', { action: 'mirrorX' }).error.code, 'locked_layer')
  assert.deepEqual(scale(first).value, [-120, -80])
  assert.deepEqual(scale(second).value, [-60, 140, 90])
  assert.deepEqual(writes, ['AeLocalizer 水平镜像', 'end', 'AeLocalizer 垂直镜像', 'end'])
})

function resetOutPointOnInPointEdit(layer, sourceEnd) {
  let inPoint = layer.inPoint
  Object.defineProperty(layer, 'inPoint', {
    get: () => inPoint,
    set(value) {
      inPoint = value
      layer.outPoint = sourceEnd
    },
  })
}

test('shortens the current selection at the playhead with one undo group while preserving layer timing', () => {
  const { comp, addLayer, dispatch, writes } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp, { inPoint: 3, outPoint: 8, startTime: 2.25, stretch: -100, timeRemapEnabled: true })
  resetOutPointOnInPointEdit(first, 19.25)
  resetOutPointOnInPointEdit(second, 20.25)
  const bounds = (layer) => [layer.inPoint, layer.outPoint, layer.startTime, layer.stretch]

  comp.time = 4.12
  assert.deepEqual(dispatch('applyLayerTool', { action: 'trimIn' }), { ok: true, data: { applied: 2 } })
  assert.deepEqual(bounds(first), [4.12, 9, 1.25, 100])
  assert.deepEqual(bounds(second), [4.12, 8, 2.25, -100])
  assert.deepEqual(dispatch('applyLayerTool', { action: 'trimIn' }), { ok: true, data: { applied: 0 } })
  comp.time = 5.16
  assert.deepEqual(dispatch('applyLayerTool', { action: 'trimOut' }), { ok: true, data: { applied: 2 } })
  assert.deepEqual(bounds(first), [4.12, 5.16, 1.25, 100])
  assert.deepEqual(bounds(second), [4.12, 5.16, 2.25, -100])
  assert.equal(second.timeRemapEnabled, true)

  second.inPoint = 5.12
  second.outPoint = 5.16
  comp.time = 4.6
  assert.equal(dispatch('applyLayerTool', { action: 'trimOut' }).error.code, 'invalid_range')
  comp.time = 5.14
  assert.equal(dispatch('applyLayerTool', { action: 'trimOut' }).error.code, 'invalid_range')
  assert.deepEqual(bounds(first), [4.12, 5.16, 1.25, 100])
  assert.deepEqual(bounds(second), [5.12, 5.16, 2.25, -100])
  assert.deepEqual(writes, ['AeLocalizer 裁切入点', 'end', 'AeLocalizer 裁切出点', 'end'])
})

test('restores both endpoints when a later layer fails after its In point changes', () => {
  const { comp, addLayer, dispatch, writes } = fixture()
  const first = addLayer(comp, { inPoint: 1, outPoint: 7, startTime: 0.5 })
  const second = addLayer(comp, { inPoint: 1.5, outPoint: 6.5, startTime: -0.25 })
  resetOutPointOnInPointEdit(first, 9.5)
  resetOutPointOnInPointEdit(second, 7.75)
  let outPoint = second.outPoint
  let rejected = false
  Object.defineProperty(second, 'outPoint', {
    get: () => outPoint,
    set(value) {
      if (value === 6.5 && !rejected) {
        rejected = true
        throw new Error('AE refused the Out point')
      }
      outPoint = value
    },
  })

  comp.time = 3
  const result = dispatch('applyLayerTool', { action: 'trimIn' })
  assert.equal(result.ok, false)
  assert.match(result.error.message, /AE refused the Out point/)
  assert.deepEqual([first.inPoint, first.outPoint, first.startTime], [1, 7, 0.5])
  assert.deepEqual([second.inPoint, second.outPoint, second.startTime], [1.5, 6.5, -0.25])
  assert.deepEqual(writes, ['AeLocalizer 裁切入点', 'end'])
})

function applyLayerAction(f, action, args = {}) {
  return f.dispatch('applyLayerTool', { action, ...args })
}

function assertLayerAction(f, action, label, data, args) {
  const previous = f.writes.length
  assert.deepEqual(applyLayerAction(f, action, args), { ok: true, data })
  assert.deepEqual(f.writes.slice(previous), data.applied ? ['AeLocalizer ' + label, 'end'] : [])
}

function assertLayerActionRejected(f, action, code, args) {
  const previous = f.writes.length
  const response = applyLayerAction(f, action, args)
  assert.equal(response.error?.code, code, JSON.stringify(response))
  assert.match(response.error.message, /[\u3400-\u9fff]/)
  assert.equal(f.writes.length, previous)
}

function layerTransform(layer, property) {
  return layer.property('ADBE Transform Group').property('ADBE ' + property)
}

function timelineBounds(layer) {
  return [layer.inPoint, layer.outPoint, layer.startTime]
}

function assertVisualCenter(layer, comp) {
  const rect = layer.sourceRectAtTime(comp.time)
  const [x, y] = layer.sourcePointToComp([rect.left + rect.width / 2, rect.top + rect.height / 2])
  assert.ok(Math.abs(x - comp.width / 2) < 1e-6 && Math.abs(y - comp.height / 2) < 1e-6, `center at ${x}, ${y}`)
}

function rejectNextWrite(object, key, match) {
  const original = Object.getOwnPropertyDescriptor(object, key)
  let current = object[key], pending = true
  Object.defineProperty(object, key, {
    configurable: true, enumerable: true,
    get: () => original.get ? original.get.call(object) : current,
    set(value) {
      if (original.set) original.set.call(object, value)
      else current = value
      if (pending && match(value)) {
        pending = false
        throw new Error('AE write failed')
      }
    },
  })
}

const creationCases = [
  ['createNull', '新建空对象', '空对象', 1, (layer, comp) => {
    assert.equal(layer.nullLayer, true)
    assert.equal(layer.requestedDuration, comp.duration)
    assert.deepEqual(Array.from(layerTransform(layer, 'Position').value), [960, 540])
  }],
  ['createAdjustment', '新建调整图层', '调整图层', 5, layer => {
    assert.equal(layer.adjustmentLayer, true)
    assert.deepEqual(layer.source.color, [1, 1, 1])
  }],
  ['createSolid', '新建纯色图层', '纯色图层', 3, (layer, comp) => {
    assert.deepEqual(layer.source.color, [0, 0, 0])
    assert.deepEqual([layer.source.width, layer.source.height, layer.source.pixelAspect, layer.requestedDuration],
      [comp.width, comp.height, comp.pixelAspect, comp.duration])
  }],
  ['createText', '新建文本图层', '新建文本', 2, (layer, comp) => {
    const style = layer.property('ADBE Text Properties').property('ADBE Text Document').value
    assert.deepEqual([style.text, style.justification, style.applyFill, style.fontSize], ['新建文本', 1, true, 65])
    assert.deepEqual(Array.from(style.fillColor), [1, 1, 1])
    assert.deepEqual(Array.from(layerTransform(layer, 'Anchor Point').value), [0, -32.5])
    assertVisualCenter(layer, comp)
  }],
  ['createShape', '新建形状图层', '形状图层', 9, layer => {
    const vectors = layer.property('ADBE Root Vectors Group')
    const rect = vectors.property('ADBE Vector Shape - Rect')
    assert.deepEqual(Array.from(rect.property('ADBE Vector Rect Size').value), [538, 302])
    assert.equal(rect.property('ADBE Vector Rect Roundness').value, 16)
    assert.deepEqual(Array.from(vectors.property('ADBE Vector Graphic - Fill').property('ADBE Vector Fill Color').value),
      [0.58, 0.46, 0.96])
    assert.deepEqual(Array.from(layerTransform(layer, 'Position').value), [960, 540])
  }],
  ['createCamera', '新建摄像机', '摄像机', 11, layer => {
    assert.equal(layer.threeDLayer, true)
    assert.deepEqual(layer.cameraCenter, [960, 540])
  }],
]

for (const [action, label, name, color, verify] of creationCases) {
  test(`${action} creates a full-duration layer above existing layers with no selection`, () => {
    const f = fixture(), { comp } = f
    comp.pixelAspect = 1.5
    const existing = f.addLayer(comp, { selected: false })
    const selection = f.select()
    assert.deepEqual(selection.layers, [])
    const data = action === 'createNull' ? { applied: 1, parented: 0 } : { applied: 1 }
    assertLayerAction(f, action, label, data, { selection })
    const layer = comp.layer(1)
    assert.equal(comp.layer(2), existing)
    assert.equal(layer.name, name)
    assert.equal(layer.label, color)
    assert.deepEqual([layer.inPoint, layer.outPoint], [0, comp.duration])
    verify(layer, comp)
  })
}

test('accepts explicit timeline colors for new layers and rejects invalid overrides before editing', () => {
  const f = fixture(), { comp } = f
  for (const [action, undoLabel] of creationCases) {
    for (const value of [-1, 17, 1.5, '2', null, true]) {
      assertLayerActionRejected(f, action, 'invalid_request', { label: value })
    }
    const label = action === 'createNull' ? 0 : 16
    const result = action === 'createNull' ? { applied: 1, parented: 0 } : { applied: 1 }
    assertLayerAction(f, action, undoLabel, result, { label, matchSelection: false })
    assert.equal(comp.layer(1).label, label)
  }
  assert.equal(comp.numLayers, creationCases.length)
})

test('sets only selected layer labels and groups the actual edits into a single undo', () => {
  const f = fixture(), { comp } = f
  const first = f.addLayer(comp, { label: 1 })
  const second = f.addLayer(comp, { label: 2 })
  const matching = f.addLayer(comp, { label: 0 })
  const other = f.addLayer(comp, { label: 7, selected: false })
  const selection = f.select()

  for (const label of [undefined, null, '3', 0.5, -1, 17, true]) {
    assertLayerActionRejected(f, 'setLabel', 'invalid_request', { selection, label })
  }
  second.locked = true
  assertLayerActionRejected(f, 'setLabel', 'locked_layer', { selection, label: 0 })
  assert.deepEqual([first.label, second.label, matching.label, other.label], [1, 2, 0, 7])
  second.locked = false
  assertLayerAction(f, 'setLabel', '设置图层颜色', { applied: 2 }, { selection, label: 0 })
  assert.deepEqual([first.label, second.label, matching.label, other.label], [0, 0, 0, 7])
  assertLayerAction(f, 'setLabel', '设置图层颜色', { applied: 0 }, { label: 0 })
  for (const layer of comp.selectedLayers) layer.selected = false
  assertLayerActionRejected(f, 'setLabel', 'missing_selection', { label: 16 })
})

test('matches the sorted selection and clamps the union to composition time', () => {
  const f = fixture(), { comp } = f
  const above = f.addLayer(comp, { selected: false })
  const first = f.addLayer(comp, { inPoint: 6, outPoint: 8 })
  const second = f.addLayer(comp, { inPoint: 7, outPoint: 16, locked: true })
  const getSelected = Object.getOwnPropertyDescriptor(comp, 'selectedLayers').get
  Object.defineProperty(comp, 'selectedLayers', { get: () => getSelected().reverse() })
  assertLayerAction(f, 'createSolid', '新建纯色图层', { applied: 1 }, { name: '  蓝色  ', color: [0, 0.25, 1] })
  const layer = comp.layer(2)
  assert.deepEqual(f.layersIn(comp), [above, layer, first, second])
  assert.deepEqual([layer.name, layer.inPoint, layer.outPoint, layer.source.color], ['蓝色', 6, 15, [0, 0.25, 1]])
})

test('uses the full composition for disabled matching or a clipped subframe selection', () => {
  for (const [args, inPoint, outPoint, index] of [
    [{ matchSelection: false }, 4, 7, 1],
    [{}, -1, 0.02, 2],
    [{}, 15, 16, 2],
  ]) {
    const f = fixture(), { comp } = f
    f.addLayer(comp, { selected: false })
    f.addLayer(comp, { inPoint, outPoint })
    assertLayerAction(f, 'createAdjustment', '新建调整图层', { applied: 1 }, { ...args, name: ' 光效 ' })
    const layer = comp.layer(index)
    assert.deepEqual([layer.name, layer.inPoint, layer.outPoint], ['光效', 0, comp.duration])
  }

  const f = fixture(), { comp } = f
  f.addLayer(comp, { inPoint: -1, outPoint: 3 })
  assertLayerAction(f, 'createCamera', '新建摄像机', { applied: 1 }, { name: ' 主镜头 ' })
  assert.deepEqual([comp.layer(1).name, comp.layer(1).inPoint, comp.layer(1).outPoint], ['主镜头', 0, 3])
})

test('supports ellipse fill and blank text with a minimum readable font size', () => {
  const f = fixture(), { comp } = f
  comp.height = 200
  assertLayerAction(f, 'createShape', '新建形状图层', { applied: 1 }, { shapeKind: 'ellipse', color: [1, 0.1, 0] })
  const ellipse = comp.layer(1), vectors = ellipse.property('ADBE Root Vectors Group')
  assert.equal(ellipse.name, '圆形图层')
  assert.equal(vectors.property('ADBE Vector Shape - Rect'), undefined)
  assert.deepEqual(Array.from(vectors.property('ADBE Vector Shape - Ellipse').property('ADBE Vector Ellipse Size').value), [64, 64])
  assert.deepEqual(Array.from(vectors.property('ADBE Vector Graphic - Fill').property('ADBE Vector Fill Color').value), [1, 0.1, 0])
  assertLayerAction(f, 'createText', '新建文本图层', { applied: 1 }, { text: '' })
  const layer = comp.layer(1)
  const style = layer.property('ADBE Text Properties').property('ADBE Text Document').value
  assert.deepEqual([style.text, style.fontSize], ['', 24])
  assert.deepEqual(layerTransform(layer, 'Anchor Point').value, [960, 540])
  assert.deepEqual(Array.from(layerTransform(layer, 'Position').value), [960, 100])
})

test('rejects stale compositions and invalid creation options before creating any project items', () => {
  const f = fixture(), { app, comp, otherComp, source } = f
  const selection = f.select()
  app.project.activeItem = otherComp
  assertLayerActionRejected(f, 'createNull', 'stale_selection', { selection })
  app.project.activeItem = source
  for (const [action] of creationCases) {
    assert.deepEqual(applyLayerAction(f, action).error, { code: 'missing_selection', message: '请先打开一个合成。' })
  }
  app.project.activeItem = comp
  for (const [action, args] of [
    ['createSolid', { color: [1, 1] }],
    ['createSolid', { color: [1, '0', 0] }],
    ['createShape', { color: [0, 0, 1.1] }],
    ['createShape', { shapeKind: 'star' }],
    ['createText', { text: null }],
  ]) {
    assertLayerActionRejected(f, action, 'invalid_request', args)
  }
  assert.equal(comp.numLayers, 0)
  assert.equal(otherComp.numLayers, 0)
  assert.deepEqual(f.projectItems, [comp, otherComp, source])
  const layer = f.addLayer(comp)
  for (const action of [['createNull'], { toString: null, valueOf: null }]) {
    assertLayerActionRejected(f, action, 'invalid_request')
  }
  assert.deepEqual(f.layersIn(comp), [layer])
  assert.deepEqual(f.writes, [])
})

test('parents only the selected roots to a null centered on their average visual position', () => {
  const f = fixture(), { comp } = f
  const outside = f.addLayer(comp, { selected: false })
  const root = f.addLayer(comp, { parent: outside, inPoint: 4, outPoint: 6 })
  const child = f.addLayer(comp, { parent: root, inPoint: 3, outPoint: 8, locked: true })
  const camera = f.addLayer(comp, { threeDLayer: true, inPoint: 5, outPoint: 7 })
  layerTransform(root, 'Position').value = [240, 360]
  assertLayerAction(f, 'createNull', '新建空对象', { applied: 1, parented: 2 }, { parentSelected: true, name: '  控制器  ' })
  const control = comp.layer(2)
  assert.deepEqual([control.name, control.inPoint, control.outPoint], ['控制器', 3, 8])
  assert.deepEqual(Array.from(layerTransform(control, 'Position').value), [600, 450])
  assert.equal(root.parent, control)
  assert.equal(camera.parent, control)
  assert.equal(child.parent, root)
  assert.equal(outside.parent, null)
})

test('rejects a locked root and rolls back null parenting, layer selection and project items after a failed write', () => {
  const f = fixture(), { comp } = f
  const oldParent = f.addLayer(comp, { selected: false })
  const first = f.addLayer(comp, { parent: oldParent })
  const second = f.addLayer(comp, { locked: true })
  const args = { parentSelected: true }
  const layers = f.layersIn(comp), items = f.projectItems.slice()
  assertLayerActionRejected(f, 'createNull', 'locked_layer', args)
  second.locked = false
  rejectNextWrite(second, 'parent', parent => parent?.nullLayer)
  assert.equal(applyLayerAction(f, 'createNull', args).error.code, 'host_error')
  assert.deepEqual(f.layersIn(comp), layers)
  assert.deepEqual(f.projectItems, items)
  assert.deepEqual(comp.selectedLayers, [first, second])
  assert.equal(first.parent, oldParent)
  assert.equal(second.parent, null)
  assert.deepEqual(f.writes, ['AeLocalizer 新建空对象', 'end'])
})

test('splits every selected layer at the playhead, moves copies above the originals and selects the copies', () => {
  const f = fixture(), { comp } = f
  comp.time = 4
  comp.frameDuration = 0.25
  const first = f.addLayer(comp, { inPoint: 1, outPoint: 8, startTime: 0.5 })
  const other = f.addLayer(comp, { selected: false })
  const second = f.addLayer(comp, { inPoint: 3.75, outPoint: 4.25, startTime: 3.5, stretch: -100 })
  const duplicate = first.duplicate
  first.duplicate = function () {
    const copy = duplicate.call(this)
    resetOutPointOnInPointEdit(copy, 12)
    return copy
  }
  assertLayerAction(f, 'splitAtPlayhead', '播放头切分', { applied: 2 })
  const [head, originalHead, middle, tail, originalTail] = f.layersIn(comp)
  assert.deepEqual([originalHead, middle, originalTail], [first, other, second])
  assert.deepEqual([first, head, second, tail].map(timelineBounds), [
    [1, 4, 0.5], [4, 8, 0.5], [3.75, 4, 3.5], [4, 4.25, 3.5],
  ])
  assert.equal(tail.stretch, -100)
  assert.deepEqual(comp.selectedLayers, [head, tail])
})

test('validates all split points before editing and restores originals if a later copy cannot be moved', () => {
  const f = fixture(), { comp } = f
  const first = f.addLayer(comp, { inPoint: 1, outPoint: 7 })
  const second = f.addLayer(comp, { inPoint: 4, outPoint: 8 })
  comp.time = 4
  assertLayerActionRejected(f, 'splitAtPlayhead', 'invalid_range')
  assert.deepEqual(f.layersIn(comp), [first, second])
  comp.time = 5
  const duplicate = second.duplicate
  second.duplicate = function () {
    const copy = duplicate.call(this)
    copy.moveBefore = () => { throw new Error('AE move failed') }
    return copy
  }
  assert.equal(applyLayerAction(f, 'splitAtPlayhead').error.code, 'host_error')
  assert.deepEqual(f.layersIn(comp), [first, second])
  assert.deepEqual(comp.selectedLayers, [first, second])
  assert.deepEqual([first, second].map(timelineBounds), [[1, 7, 1.25], [4, 8, 1.25]])
  assert.deepEqual(f.writes, ['AeLocalizer 播放头切分', 'end'])
})

test('centers visual bounds through selected ancestors and separated Position axes', () => {
  const f = fixture(), { comp } = f
  const child = f.addLayer(comp)
  const ancestor = f.addLayer(comp)
  const middle = f.addLayer(comp, { selected: false, parent: ancestor })
  child.parent = middle
  child.sourceRectAtTime = () => ({ left: 40, top: -30, width: 1000, height: 500 })
  layerTransform(ancestor, 'Position').value = [320, 200]
  layerTransform(middle, 'Scale').value = [120, 80]
  layerTransform(middle, 'Rotate Z').value = 24
  const axes = [300, 420].map(value => ({ value, setValue(next) { this.value = next } }))
  Object.assign(layerTransform(child, 'Position'), { dimensionsSeparated: true, getSeparationFollower: i => axes[i] })
  assertLayerAction(f, 'centerInComp', '居中合成', { applied: 2 })
  assertVisualCenter(ancestor, comp)
  assertVisualCenter(child, comp)
  assert.deepEqual(layerTransform(middle, 'Position').value, [960, 540])
  assertLayerAction(f, 'centerInComp', '居中合成', { applied: 0 })
})

test('fits and covers using source pixel aspect and keeps mirrored scale and the third component', () => {
  const f = fixture(), { comp } = f
  comp.pixelAspect = 2
  const layer = f.addLayer(comp, { source: { pixelAspect: 1.5 } })
  layer.sourceRectAtTime = () => ({ left: -100, top: 20, width: 800, height: 300 })
  const scale = layerTransform(layer, 'Scale')
  scale.value = [-130, 90, 72]
  layerTransform(layer, 'Anchor Point').value = [90, 250]
  assertLayerAction(f, 'fitToComp', '适应画面', { applied: 1 })
  assert.deepEqual(scale.value, [-320, 320, 72])
  assertVisualCenter(layer, comp)
  assertLayerAction(f, 'fitToComp', '适应画面', { applied: 1 }, { fitMode: 'cover' })
  assert.deepEqual(scale.value, [-360, 360, 72])
  assertVisualCenter(layer, comp)
  assertLayerAction(f, 'fitToComp', '适应画面', { applied: 0 }, { fitMode: 'cover' })
})

test('centers after fitting both a scaled parent and its child, including a layer starting at zero scale', () => {
  const f = fixture(), { comp } = f
  const parent = f.addLayer(comp)
  const child = f.addLayer(comp, { parent })
  parent.sourceRectAtTime = () => ({ left: 50, top: 20, width: 480, height: 540 })
  child.sourceRectAtTime = () => ({ left: 25, top: 30, width: 480, height: 270 })
  layerTransform(parent, 'Scale').value = [-50, 80]
  layerTransform(parent, 'Rotate Z').value = 35
  layerTransform(child, 'Scale').value = [0, -25]
  assertLayerAction(f, 'fitToComp', '适应画面', { applied: 2 })
  assert.deepEqual(layerTransform(parent, 'Scale').value, [-200, 200])
  assert.deepEqual(layerTransform(child, 'Scale').value, [400, -400])
  assertVisualCenter(parent, comp)
  assertVisualCenter(child, comp)
})

test('validates fit mode, geometry and animated properties before writing and restores scale on position failure', () => {
  const f = fixture(), { comp } = f
  const first = f.addLayer(comp)
  const second = f.addLayer(comp)
  const rect = () => ({ left: 0, top: 0, width: 960, height: 540 })
  first.sourceRectAtTime = second.sourceRectAtTime = rect
  const scale = layerTransform(second, 'Scale')
  assertLayerActionRejected(f, 'fitToComp', 'invalid_request', { fitMode: 'stretch' })
  scale.expressionEnabled = true
  assertLayerActionRejected(f, 'fitToComp', 'expression_enabled')
  scale.expressionEnabled = false
  scale.numKeys = 2
  assertLayerActionRejected(f, 'fitToComp', 'animated_scale')
  scale.numKeys = 0
  second.sourceRectAtTime = () => ({ ...rect(), width: 0 })
  assertLayerActionRejected(f, 'fitToComp', 'unsupported_layer')
  second.sourceRectAtTime = rect
  second.threeDLayer = true
  assertLayerActionRejected(f, 'fitToComp', 'unsupported_layer')
  second.threeDLayer = false
  const position = layerTransform(second, 'Position')
  position.expressionEnabled = true
  assertLayerActionRejected(f, 'fitToComp', 'expression_enabled')
  position.expressionEnabled = false
  rejectNextWrite(position, 'value', value => value[0] !== 960)
  assert.equal(applyLayerAction(f, 'fitToComp').error.code, 'host_error')
  for (const layer of [first, second]) {
    assert.deepEqual(layerTransform(layer, 'Scale').value, [100, 100])
    assert.deepEqual(layerTransform(layer, 'Position').value, [960, 540])
  }
  assert.deepEqual(f.writes, ['AeLocalizer 适应画面', 'end'])
})

test('reverses the selected timeline slots with intervening layers and the last slot correctly placed', () => {
  for (const indices of [[2, 4, 7], [1, 2, 5, 8], [1, 8]]) {
    const f = fixture(), { comp } = f
    const original = Array.from({ length: 8 }, (_, i) => f.addLayer(comp, { selected: indices.includes(i + 1) }))
    const expected = original.slice()
    for (let i = 0; i < indices.length; i++) expected[indices[i] - 1] = original[indices.at(-1 - i) - 1]
    assertLayerAction(f, 'reverseOrder', '倒序排列', { applied: indices.length })
    assert.deepEqual(f.layersIn(comp), expected)
  }
})

test('restores the original order after a move fails and requests AE Undo when a restore also fails', () => {
  for (const restoreFails of [false, true]) {
    const f = fixture(), { comp } = f
    const original = Array.from({ length: 8 }, (_, i) => f.addLayer(comp, { selected: [1, 3, 6].includes(i) }))
    const last = original[6], moveBefore = last.moveBefore
    let failures = 0
    last.moveBefore = function (target) {
      if (failures++ === 0) {
        moveBefore.call(this, target)
        throw new Error('AE move failed after moving')
      }
      if (restoreFails) throw new Error('AE move failed before restoring')
      moveBefore.call(this, target)
    }
    assert.equal(applyLayerAction(f, 'reverseOrder').error.code, restoreFails ? 'undo_required' : 'host_error')
    if (!restoreFails) assert.deepEqual(f.layersIn(comp), original)
    assert.deepEqual(f.writes, ['AeLocalizer 倒序排列', 'end'])
  }
})

test('precomposes the sorted selection and zeroes its internal time while retaining the parent timeline range', () => {
  const f = fixture(), { comp } = f
  const first = f.addLayer(comp, { inPoint: 3.25, outPoint: 5, startTime: 2 })
  const between = f.addLayer(comp, { selected: false })
  const second = f.addLayer(comp, { inPoint: 6, outPoint: 9.25, startTime: 6 })
  const getSelected = Object.getOwnPropertyDescriptor(comp, 'selectedLayers').get
  Object.defineProperty(comp, 'selectedLayers', { get: () => getSelected().reverse() })
  const precompose = comp.layers.precompose
  comp.layers.precompose = (...args) => {
    const precomp = precompose(...args)
    comp.layer(1).moveToEnd()
    return precomp
  }
  assertLayerAction(f, 'precompose', '紧凑预合成', { applied: 2 })
  const [unchanged, nested] = f.layersIn(comp), precomp = nested.source
  assert.equal(unchanged, between)
  assert.equal(precomp.name, comp.name + ' 预合成')
  assert.deepEqual(timelineBounds(nested), [3.25, 9.25, 3.25])
  assert.deepEqual([precomp.duration, precomp.workAreaStart, precomp.workAreaDuration], [6, 0, 6])
  assert.deepEqual(f.layersIn(precomp), [first, second])
  assert.deepEqual([first, second].map(timelineBounds), [[0, 1.75, -1.25], [2.75, 6, 2.75]])
})

test('preserves the native precomposition interval when trimming is disabled or has less than one frame', () => {
  for (const [args, inPoint, outPoint, name] of [
    [{ trimToSelection: false, name: '  成片  ' }, 3, 6, '成片'],
    [{}, -1, 0.02, '部分 预合成'],
  ]) {
    const f = fixture(), { comp } = f
    const original = f.addLayer(comp, { inPoint, outPoint, startTime: 0.5, name: '部分' })
    assertLayerAction(f, 'precompose', '紧凑预合成', { applied: 1 }, args)
    const nested = comp.layer(1)
    assert.equal(nested.source.name, name)
    assert.equal(nested.source.duration, comp.duration)
    assert.deepEqual(timelineBounds(nested), [0, 15, 0])
    assert.deepEqual(timelineBounds(original), [inPoint, outPoint, 0.5])
  }
})

test('keeps compact precomposition timing when the nested work area is read-only', () => {
  const f = fixture(), { comp } = f
  f.addLayer(comp, { inPoint: 3, outPoint: 5 })
  const precompose = comp.layers.precompose
  comp.layers.precompose = (...args) => {
    const precomp = precompose(...args)
    Object.defineProperty(precomp, 'workAreaDuration', { value: precomp.frameDuration, writable: false })
    return precomp
  }
  assertLayerAction(f, 'precompose', '紧凑预合成', { applied: 1 })
  const nested = comp.layer(1)
  assert.equal(nested.source.duration, 2)
  assert.deepEqual(timelineBounds(nested), [3, 5, 3])
})

test('restores precompose timing changes and requests AE Undo after a post-precompose write fails', () => {
  const f = fixture(), { comp } = f
  const first = f.addLayer(comp, { inPoint: 3, outPoint: 6, startTime: 2.5 })
  const second = f.addLayer(comp, { inPoint: 4, outPoint: 8, startTime: 3.75 })
  const precompose = comp.layers.precompose
  comp.layers.precompose = (...args) => {
    const precomp = precompose(...args)
    rejectNextWrite(comp.layer(1), 'outPoint', value => value === 8)
    return precomp
  }
  assert.equal(applyLayerAction(f, 'precompose').error.code, 'undo_required')
  const nested = comp.layer(1), precomp = nested.source
  assert.equal(precomp.duration, comp.duration)
  assert.deepEqual(timelineBounds(nested), [0, 15, 0])
  assert.deepEqual([first, second].map(timelineBounds), [[3, 6, 2.5], [4, 8, 3.75]])
  assert.deepEqual(f.writes, ['AeLocalizer 紧凑预合成', 'end'])
})

test('binds to the last layer in the host selection order and unparents only layers with a parent', () => {
  const f = fixture(), { comp } = f
  const target = f.addLayer(comp)
  const first = f.addLayer(comp)
  const second = f.addLayer(comp)
  Object.defineProperty(comp, 'selectedLayers', { value: [second, first, target] })
  assertLayerAction(f, 'parentToLast', '绑定父级', { applied: 2 })
  assert.deepEqual([first.parent, second.parent, target.parent], [target, target, null])
  assertLayerAction(f, 'parentToLast', '绑定父级', { applied: 0 })
  assertLayerAction(f, 'unparent', '解绑父级', { applied: 2 })
  assert.deepEqual([first.parent, second.parent, target.parent], [null, null, null])
  assertLayerAction(f, 'unparent', '解绑父级', { applied: 0 })
})

test('rejects a parent cycle through an unselected intermediary and rejects single-layer group commands', () => {
  const f = fixture(), { comp } = f
  const child = f.addLayer(comp)
  const intermediate = f.addLayer(comp, { parent: child, selected: false })
  const descendant = f.addLayer(comp, { parent: intermediate })
  assertLayerActionRejected(f, 'parentToLast', 'invalid_request')
  descendant.selected = false
  for (const action of ['parentToLast', 'reverseOrder', 'sequenceLayers']) {
    assertLayerActionRejected(f, action, 'missing_selection')
  }
  assert.equal(child.parent, null)
  assert.equal(descendant.parent, intermediate)
})

test('sequences in timeline order with rounded overlap and supports reversing with a gap', () => {
  for (const [args, expected] of [
    [{ overlapFrames: 1.6 }, [[1, 3.25, 0.5], [2.75, 4.25, 2.5], [3.75, 6.75, 3]]],
    [{ reverse: true, overlapFrames: -2 }, [[14.5, 16.75, 14], [12.5, 14, 12.25], [9, 12, 8.25]]],
    [{}, [[1, 3.25, 0.5], [3.25, 4.75, 3], [4.75, 7.75, 4]]],
  ]) {
    const f = fixture(), { comp } = f
    comp.frameDuration = 0.25
    const first = f.addLayer(comp, { inPoint: 1, outPoint: 3.25, startTime: 0.5 })
    const second = f.addLayer(comp, { inPoint: 5, outPoint: 6.5, startTime: 4.75 })
    const third = f.addLayer(comp, { inPoint: 9, outPoint: 12, startTime: 8.25 })
    Object.defineProperty(comp, 'selectedLayers', { value: [third, first, second] })
    assertLayerAction(f, 'sequenceLayers', '顺序排布', { applied: 3 }, args)
    assert.deepEqual([first, second, third].map(timelineBounds), expected)
    assertLayerAction(f, 'sequenceLayers', '顺序排布', { applied: 0 }, args)
  }
})

test('moves the earliest In point to the playhead and preserves the selection spacing and trims', () => {
  const f = fixture(), { comp } = f
  comp.time = 3.25
  const first = f.addLayer(comp, { inPoint: 4, outPoint: 6, startTime: 3.25 })
  const second = f.addLayer(comp, { inPoint: 0.75, outPoint: 5, startTime: 0.25 })
  const other = f.addLayer(comp, { selected: false })
  assertLayerAction(f, 'moveInToPlayhead', '移至播放头', { applied: 2 })
  assert.deepEqual([first, second, other].map(timelineBounds), [[6.5, 8.5, 5.75], [3.25, 7.5, 2.75], [2, 9, 1.25]])
  assertLayerAction(f, 'moveInToPlayhead', '移至播放头', { applied: 0 })
})

test('checks overlap and all proposed start times before shifting any layers', () => {
  const f = fixture(), { comp } = f
  const first = f.addLayer(comp, { inPoint: 1, outPoint: 10800, startTime: 0 })
  const second = f.addLayer(comp, { inPoint: 4, outPoint: 9, startTime: 3 })
  const third = f.addLayer(comp, { inPoint: 5, outPoint: 10, startTime: 10800 })
  const before = [first, second, third].map(timelineBounds)
  assertLayerActionRejected(f, 'sequenceLayers', 'invalid_request', { overlapFrames: 10001 })
  assertLayerActionRejected(f, 'sequenceLayers', 'invalid_range')
  assertLayerActionRejected(f, 'moveInToPlayhead', 'invalid_range')
  assert.deepEqual([first, second, third].map(timelineBounds), before)
})

test('fits the work area at both ends of the composition and enforces a one-frame minimum', () => {
  const f = fixture(), { comp } = f
  comp.frameDuration = 0.25
  const first = f.addLayer(comp, { inPoint: 12, outPoint: 13 })
  const second = f.addLayer(comp, { inPoint: 13, outPoint: 14 })
  const bounds = () => [comp.workAreaStart, comp.workAreaDuration]
  assertLayerAction(f, 'workAreaToLayers', '适配工作区', { applied: 2 })
  assert.deepEqual(bounds(), [12, 2])
  first.inPoint = -1
  second.outPoint = 16
  assertLayerAction(f, 'workAreaToLayers', '适配工作区', { applied: 2 })
  assert.deepEqual(bounds(), [0, 15])
  first.selected = false
  second.inPoint = 15.5
  assertLayerAction(f, 'workAreaToLayers', '适配工作区', { applied: 1 })
  assert.deepEqual(bounds(), [14.75, 0.25])
  assertLayerAction(f, 'workAreaToLayers', '适配工作区', { applied: 0 })
})

test('restores a work area after one endpoint was written and the next write failed', () => {
  const f = fixture(), { comp } = f
  f.addLayer(comp, { inPoint: 13, outPoint: 14.5 })
  rejectNextWrite(comp, 'workAreaStart', value => value === 13)
  assert.equal(applyLayerAction(f, 'workAreaToLayers').error.code, 'host_error')
  assert.deepEqual([comp.workAreaStart, comp.workAreaDuration], [3, 4])
  assert.deepEqual(f.writes, ['AeLocalizer 适配工作区', 'end'])
})

test('all new editing actions require a current selection of unlocked layers', () => {
  const f = fixture(), { comp } = f
  const first = f.addLayer(comp, { selected: false })
  const second = f.addLayer(comp, { selected: false })
  const actions = ['splitAtPlayhead', 'centerInComp', 'fitToComp', 'reverseOrder', 'precompose',
    'parentToLast', 'unparent', 'sequenceLayers', 'moveInToPlayhead', 'workAreaToLayers']
  for (const action of actions) assertLayerActionRejected(f, action, 'missing_selection')
  first.selected = second.selected = true
  second.locked = true
  for (const action of actions) assertLayerActionRejected(f, action, 'locked_layer')
})

test('writes easing and expression presets to selected properties and rejects a changed key selection', () => {
  const { comp, addLayer, select, dispatch, writes } = fixture()
  const layer = addLayer(comp)
  const easing = []
  const property = {
    selected: true, name: '不透明度', matchName: 'ADBE Opacity', propertyDepth: 1, propertyIndex: 1,
    propertyType: 1, propertyValueType: 1, selectedKeys: [1, 2], numKeys: 2, canSetExpression: true,
    expression: '', keyTime: (key) => key - 1, keyValue: (key) => (key - 1) * 100,
    isInterpolationTypeValid: () => true,
    keyInTemporalEase: () => [{ speed: 100, influence: 33 }], keyOutTemporalEase: () => [{ speed: 100, influence: 33 }],
    keyInInterpolationType: () => 2, keyOutInterpolationType: () => 2,
    keyTemporalAutoBezier: () => false, keyTemporalContinuous: () => false,
    setInterpolationTypeAtKey() {}, setTemporalAutoBezierAtKey() {}, setTemporalContinuousAtKey() {},
    setTemporalEaseAtKey(key, incoming, outgoing) { easing.push({ key, incoming, outgoing }) },
  }
  layer.selectedProperties = [property]
  const selected = { selection: select() }
  const captured = dispatch('toolSelection', selected)
  assert.equal(captured.ok, true, JSON.stringify(captured))
  assert.ok(Math.abs(captured.data.curve.x1 - 0.33) < 0.001)
  const token = captured.data.token
  const curve = { x1: 0.25, y1: 0, x2: 0.75, y2: 1 }
  assert.deepEqual(dispatch('applyCurve', { token, curve }), { ok: true, data: { applied: 2 } })
  assert.deepEqual(easing.map(({ key, incoming, outgoing }) => [key, incoming[0].influence, outgoing[0].influence]), [[1, 33, 25], [2, 25, 33]])
  property.selectedKeys = [2]
  assert.equal(dispatch('applyCurve', { token, curve }).error.code, 'stale_selection')
  const updated = dispatch('toolSelection', selected).data.token
  assert.deepEqual(dispatch('applyExpression', { token: updated, preset: 'loop', mode: 'pingpong' }), { ok: true, data: { applied: 1 } })
  assert.equal(property.expression, 'loopOut("pingpong")')

  property.selectedKeys = []
  const wiggle = { applyToCurrent: true, preset: 'wiggle', frequency: 2, amplitude: 20 }
  assert.equal(dispatch('applyExpression', wiggle).error.code, 'expression_exists')
  assert.equal(property.expression, 'loopOut("pingpong")')
  assert.deepEqual(dispatch('applyExpression', { ...wiggle, replace: true }), { ok: true, data: { applied: 1 } })
  assert.equal(property.expression, 'wiggle(2, 20)')
  assert.deepEqual(writes, ['AeLocalizer 应用曲线', 'end', 'AeLocalizer 应用表达式', 'end', 'AeLocalizer 应用表达式', 'end'])
})

function expressionProperty(values = {}) {
  return {
    selected: true, name: '不透明度', matchName: 'ADBE Opacity', propertyDepth: 1, propertyIndex: 1,
    propertyType: 1, propertyValueType: 1, selectedKeys: [], numKeys: 2, canSetExpression: true,
    expression: '', value: 24, ...values,
  }
}

function mockEffectParade(layer, allowed = ['ADBE Slider Control']) {
  const entries = []
  const parade = {
    matchName: 'ADBE Effect Parade', propertyType: 2, parentProperty: layer,
    get numProperties() { return entries.length },
    property(index) { return typeof index === 'number' ? entries[index - 1] : entries.find(effect => effect.name === index) },
    canAddProperty(name) { return allowed.includes(name) },
    addProperty(name) { this.onAdd?.(); return makeEffect(name, name) },
  }
  function makeEffect(name, matchName, value = 0) {
    const effect = {
      name, matchName, propertyType: 3, parentProperty: parade,
      get propertyIndex() { return entries.indexOf(this) + 1 },
      property(key) {
        if (key === this.parameter?.matchName || key === 1) return this.parameter
      },
      remove() { entries.splice(entries.indexOf(this), 1) },
    }
    if (allowed.includes(matchName)) {
      effect.parameter = { matchName: matchName + '-0001', name: '滑块', propertyDepth: 3,
        parentProperty: effect, propertyIndex: 1, numKeys: 0, value, setValue(next) { this.value = next } }
    }
    entries.push(effect)
    return effect
  }
  layer.properties['ADBE Effect Parade'] = parade
  return { entries, makeEffect, parade }
}

test('伪效果按已读选区绑定中文控件，同名效果不复用，控件调节改变表达式结果', () => {
  const { comp, addLayer, dispatch, writes } = fixture()
  const layer = addLayer(comp)
  const property = expressionProperty({ expression: 'value + 1' })
  layer.selectedProperties = [property]
  const { entries, makeEffect } = mockEffectParade(layer, ['ADBE Slider Control', 'ADBE Angle Control', 'ADBE Checkbox Control'])
  const original = makeEffect('旋转 · 偏移', 'ADBE Slider Control', 37)
  const capture = dispatch('toolSelection', { scope: 'expression', includeExpression: true }).data
  assert.equal(capture.expression, 'value + 1')
  const args = { token: capture.token, preset: 'pseudo', effectName: '旋转', bindSliders: true,
    code: 'value + {{偏移}} + ({{反向}} ? -1 : 1) * {{角度}} + {{偏移}}', controls: [
      { name: '偏移', kind: 'slider', value: 10 }, { name: '反向', kind: 'checkbox', value: 1 },
      { name: '角度', kind: 'angle', value: 90 },
    ] }
  assert.equal(dispatch('applyExpression', { ...args, token: undefined, applyToCurrent: true }).error.code, 'stale_selection')
  assert.equal(dispatch('applyExpression', args).error.code, 'expression_exists')
  assert.equal(dispatch('applyExpression', { ...args, replace: true, code: args.code + ' + {{无效}}' }).error.code, 'invalid_expression')
  assert.equal(dispatch('applyExpression', { ...args, replace: true, controls: [...args.controls, args.controls[0]] }).error.code, 'invalid_expression')
  assert.equal(writes.length, 0)
  assert.deepEqual(dispatch('applyExpression', { ...args, replace: true }), { ok: true, data: { applied: 1, controlsCreated: 3 } })
  assert.deepEqual(entries.map(e => e.name), ['旋转 · 偏移', '旋转 · 偏移 2', '旋转 · 反向', '旋转 · 角度'])
  assert.equal(original.parameter.value, 37)
  const result = () => runInNewContext(property.expression, { value: 20,
    effect: name => key => entries.find(entry => entry.name === name).property(key).value })
  assert.equal(result(), -50)
  entries[2].parameter.setValue(0)
  assert.equal(result(), 130)
  assert.deepEqual(writes, ['AeLocalizer 应用表达式', 'end'])
})

test('伪效果绑定报错时移除新增控件并恢复原表达式', () => {
  const { comp, addLayer, dispatch } = fixture()
  const layer = addLayer(comp)
  const property = expressionProperty({ expression: 'value + 5', expressionEnabled: false })
  Object.defineProperty(property, 'expressionError', { get() { return this.expression.includes('effect(') ? 'invalid' : '' } })
  layer.selectedProperties = [property]
  const { entries } = mockEffectParade(layer)
  const token = dispatch('toolSelection', { scope: 'expression' }).data.token
  const args = { token, preset: 'pseudo', effectName: '偏移', bindSliders: true, replace: true,
    code: 'value + {{量}}', controls: [{ name: '量', kind: 'slider', value: 40 }] }
  assert.equal(dispatch('applyExpression', args).error.code, 'expression_error')
  assert.deepEqual(entries, [])
  assert.equal(property.expression, 'value + 5')
  assert.equal(property.expressionEnabled, false)
})

test('generates and evaluates all legacy and new expression presets with their input settings', () => {
  const { comp, addLayer, select, dispatch, writes } = fixture()
  const layer = addLayer(comp)
  const numeric = expressionProperty()
  const text = expressionProperty({ name: '源文本', matchName: 'ADBE Text Document', propertyValueType: 7, value: { text: '影🎬片' } })
  layer.selectedProperties = [numeric]
  const apply = (preset, options) => dispatch('applyExpression', { applyToCurrent: true, preset, replace: true, ...options })
  const evaluate = (property, values) => runInNewContext(property.expression, values)
  const check = (preset, options) => assert.deepEqual(apply(preset, options), { ok: true, data: { applied: 1 } })

  check('loop', { mode: 'offset' })
  assert.equal(evaluate(numeric, { loopOut: mode => mode }), 'offset')
  check('wiggle', { frequency: 2, amplitude: 20 })
  assert.deepEqual(evaluate(numeric, { wiggle: (frequency, amplitude) => [frequency, amplitude] }), [2, 20])
  const motion = { value: 100, time: 1.125, numKeys: 2, key: () => ({ time: 1 }), nearestKey: () => ({ index: 2 }),
    velocityAtTime: () => 10, thisComp: comp, add: (a, b) => a + b, mul: (a, b) => a * b }
  check('bounce', { amplitude: 0.5, frequency: 2, decay: 4 })
  assert.ok(Math.abs(evaluate(numeric, motion) - (100 + 5 * Math.exp(-0.5) / (4 * Math.PI))) < 1e-9)
  check('inertialBounce')
  assert.ok(Math.abs(evaluate(numeric, motion) - (100 + 0.6 * Math.exp(-0.5))) < 1e-9)
  check('posterize')
  const rates = []
  assert.equal(evaluate(numeric, { value: 24, posterizeTime: fps => rates.push(fps) }), 24)
  assert.deepEqual(rates, [12])
  check('timeDrive')
  assert.equal(evaluate(numeric, { value: 10, time: 3, inPoint: 2, add: (a, b) => a + b }), 100)
  check('counter', { from: 2, to: 5, duration: 2, decimals: 1 })
  assert.equal(evaluate(numeric, { time: 3, inPoint: 2 }), 3.5)

  assert.equal(apply('typewriter').error.code, 'incompatible_expression_property')
  layer.selectedProperties = [text]
  assert.equal(dispatch('toolSelection', { scope: 'expression' }).data.properties[0].canExpress, true)
  const token = dispatch('toolSelection', { selection: select(), includeCurve: false }).data.token
  check('typewriter', { token })
  assert.equal(evaluate(text, { value: '影🎬片测试字符够长', time: 2.25, inPoint: 2 }), '影🎬片|')
  assert.equal(evaluate(text, { value: '影🎬片测试字符够长', time: 2.5, inPoint: 2 }), '影🎬片测试字')
  check('typewriter', { cps: 2, cursor: '"', blink: false })
  assert.equal(evaluate(text, { value: '影🎬片', time: 3, inPoint: 2 }), '影🎬"')
  check('counter', { from: -2000, to: 5000, duration: 2, decimals: 2, commas: true, prefix: '共 "', suffix: ' 元' })
  assert.equal(evaluate(text, { time: 3, inPoint: 2 }), '共 "1,500.00 元')
  assert.equal(evaluate(text, { time: 2, inPoint: 2 }), '共 "-2,000.00 元')
  assert.equal(evaluate(text, { time: 5, inPoint: 2 }), '共 "5,000.00 元')
  check('counter')
  assert.equal(evaluate(text, { time: 3, inPoint: 2 }), '50')

  const code = '/*' + '字'.repeat(5459) + '*/\n1;'
  assert.equal(Buffer.byteLength(code), 16384)
  check('custom', { code })
  assert.equal(text.expression, code)
  assert.equal(evaluate(text, {}), 1)
  const beforeInvalid = writes.length
  for (const code of ['', ' ', '🎬'.repeat(4096) + 'x']) {
    assert.equal(apply('custom', { code }).error.code, 'invalid_expression')
  }
  assert.equal(writes.length, beforeInvalid)
})

test('binds one matchName slider per numeric control and layer and reacquires invalidated effect properties', () => {
  const { comp, addLayer, dispatch, writes } = fixture()
  const layer = addLayer(comp)
  const other = expressionProperty()
  const { entries, makeEffect, parade } = mockEffectParade(layer)
  const animatedEffect = makeEffect('自定义参数', 'custom')
  animatedEffect.parameter = expressionProperty({ matchName: 'Custom Value', propertyDepth: 3, parentProperty: animatedEffect })
  makeEffect('AeLocalizer 惯性回弹 频率', 'unrelated')
  layer.selectedProperties = [animatedEffect.parameter, other]
  parade.onAdd = () => {
    animatedEffect.parameter.invalid = true
    animatedEffect.parameter = { ...animatedEffect.parameter, invalid: false }
    layer.selectedProperties = [animatedEffect.parameter, other]
  }
  const args = { applyToCurrent: true, preset: 'inertialBounce', bindSliders: true }
  assert.deepEqual(dispatch('applyExpression', args), { ok: true, data: { applied: 2, slidersCreated: 3 } })
  const sliders = () => entries.filter(effect => effect.matchName === 'ADBE Slider Control')
  const values = () => sliders().map(effect => [effect.name, effect.parameter.value])
  assert.deepEqual(values(), [
    ['AeLocalizer 惯性回弹 振幅', 0.06], ['AeLocalizer 惯性回弹 频率 2', 2], ['AeLocalizer 惯性回弹 衰减', 4],
  ])
  const expression = animatedEffect.parameter.expression
  assert.equal(expression, other.expression)
  assert.equal([...expression.matchAll(/"ADBE Slider Control-0001"/g)].length, 3)
  assert.match(expression, /effect\("AeLocalizer 惯性回弹 频率 2"\)\("ADBE Slider Control-0001"\)/)
  assert.equal(dispatch('applyExpression', { ...args, amp: 0.2, replace: false }).error.code, 'expression_exists')
  assert.equal(sliders()[0].parameter.value, 0.06)
  assert.equal(animatedEffect.parameter.expression, expression)
  assert.equal(writes.length, 2)
  assert.deepEqual(dispatch('applyExpression', { ...args, amp: 0.2, freq: 3, decay: 5, replace: true }),
    { ok: true, data: { applied: 2, slidersCreated: 0 } })
  assert.deepEqual(values().map(([, value]) => value), [0.2, 3, 5])
  assert.deepEqual(writes, ['AeLocalizer 应用表达式', 'end', 'AeLocalizer 应用表达式', 'end'])
})

test('rolls back new sliders, edited slider values and previous expressions on expression errors', () => {
  const { comp, addLayer, dispatch, writes } = fixture()
  const layer = addLayer(comp)
  const first = expressionProperty({ expression: 'value + 1', expressionEnabled: false })
  const invalid = expressionProperty({ matchName: 'ADBE Rotate Z', propertyIndex: 2 })
  Object.defineProperty(invalid, 'expressionError', { get() { return this.expression ? 'test expression error' : '' } })
  layer.selectedProperties = [first, invalid]
  const { entries, makeEffect } = mockEffectParade(layer)
  const existing = makeEffect('AeLocalizer 惯性回弹 振幅', 'ADBE Slider Control', 0.1)
  assert.equal(dispatch('applyExpression', { applyToCurrent: true, preset: 'inertialBounce', bindSliders: true, replace: true }).error.code, 'expression_error')
  assert.deepEqual(entries, [existing])
  assert.equal(existing.parameter.value, 0.1)
  assert.equal(first.expression, 'value + 1')
  assert.equal(first.expressionEnabled, false)
  assert.equal(invalid.expression, '')
  assert.deepEqual(writes, ['AeLocalizer 应用表达式', 'end'])
})

test('edits only pairs of selected neighboring keys, retains outside handles, and permits scalar overshoot', () => {
  const { comp, addLayer, select, dispatch, writes } = fixture()
  const layer = addLayer(comp)
  const easing = []
  const property = {
    selected: true, name: '不透明度', matchName: 'ADBE Opacity', propertyDepth: 1, propertyIndex: 1,
    propertyType: 1, propertyValueType: 1, selectedKeys: [4, 2, 3], numKeys: 6, canSetExpression: true,
    expression: '', keyTime: key => key - 1, keyValue: key => (key - 1) * 10,
    isInterpolationTypeValid: () => true,
    keyInTemporalEase: () => [{ speed: -5, influence: 80 }], keyOutTemporalEase: () => [{ speed: -5, influence: 80 }],
    keyInInterpolationType: () => 2, keyOutInterpolationType: () => 2,
    keyTemporalAutoBezier: () => false, keyTemporalContinuous: () => false,
    setInterpolationTypeAtKey() {}, setTemporalAutoBezierAtKey() {}, setTemporalContinuousAtKey() {},
    setTemporalEaseAtKey(key, incoming, outgoing) { easing.push({ key, incoming: incoming[0], outgoing: outgoing[0] }) },
  }
  layer.selectedProperties = [property]
  const selected = { selection: select() }
  const captured = dispatch('toolSelection', selected).data
  assert.equal(captured.projected, true)
  assert.equal(captured.curve.y1, -0.4)
  assert.equal(captured.curve.y2, 1.4)
  const curve = { x1: 0.75, y1: -0.25, x2: 0.25, y2: 1.25 }
  assert.deepEqual(dispatch('applyCurve', { token: captured.token, curve }), { ok: true, data: { applied: 3 } })
  assert.deepEqual(easing.map(({ key, incoming, outgoing }) => [key, incoming.influence, outgoing.influence]),
    [[2, 80, 75], [3, 75, 75], [4, 75, 80]])
  assert.ok(easing[0].outgoing.speed < 0)
  property.selectedKeys = [2, 4]
  const nonadjacent = dispatch('toolSelection', selected).data
  assert.equal(nonadjacent.curve, null)
  assert.equal(dispatch('applyCurve', { token: nonadjacent.token, curve }).error.code, 'missing_keys')
  property.selectedKeys = [3]
  const single = dispatch('toolSelection', selected).data
  assert.deepEqual(dispatch('applyCurve', { token: single.token, curve }), { ok: true, data: { applied: 1 } })
  assert.deepEqual([easing.at(-1).incoming.influence, easing.at(-1).outgoing.influence], [75, 75])
  assert.deepEqual(writes, ['AeLocalizer 应用曲线', 'end', 'AeLocalizer 应用曲线', 'end'])
})

function curveFixture(selectedKeys, { failKey, spatial = false } = {}) {
  const { comp, addLayer, dispatch, writes } = fixture()
  const state = Array.from({ length: 4 }, (_, i) => ({
    incoming: [{ speed: 3, influence: 16 + i }], outgoing: [{ speed: 7, influence: 65 + i }],
    inType: 1, outType: 1, auto: false, continuous: false,
  }))
  const at = key => state[key - 1]
  const touched = []
  const property = expressionProperty({
    selectedKeys, numKeys: 4, propertyValueType: spatial ? 3 : 1, isSpatial: spatial, keyRoving: () => false,
    keyTime: key => key - 1, keyValue: key => spatial ? [key * 10, 0] : key * 10,
    isInterpolationTypeValid: () => true,
    keyInTemporalEase: key => at(key).incoming, keyOutTemporalEase: key => at(key).outgoing,
    keyInInterpolationType: key => at(key).inType, keyOutInterpolationType: key => at(key).outType,
    keyTemporalAutoBezier: key => at(key).auto, keyTemporalContinuous: key => at(key).continuous,
    setTemporalAutoBezierAtKey(key, auto) { at(key).auto = auto },
    setTemporalContinuousAtKey(key, continuous) { at(key).continuous = continuous },
    setInterpolationTypeAtKey(key, inType, outType) { Object.assign(at(key), { inType, outType }) },
    setTemporalEaseAtKey(key, incoming, outgoing) {
      touched.push(key)
      Object.assign(at(key), { incoming, outgoing })
      if (key === failKey && touched.filter(k => k === key).length === 1) throw new Error('ease rejected')
    },
  })
  addLayer(comp).selectedProperties = [property]
  const read = mode => dispatch('toolSelection', { scope: 'curve', mode }).data
  const apply = (mode, curve = { x1: .25, y1: .5, x2: .5, y2: .25 }) =>
    dispatch('applyCurve', { token: read(mode).token, curve, mode })
  return { state, touched, writes, apply, read }
}

test('curve selection reports the project session, composition and times for each sorted key list', () => {
  const { addLayer, comp, dispatch } = fixture()
  const property = (propertyIndex, selectedKeys, times) => expressionProperty({
    propertyIndex, selectedKeys, numKeys: times.length, keyTime: key => times[key - 1], keyValue: key => key * 10,
    isInterpolationTypeValid: () => true,
    keyInTemporalEase: () => [{ speed: 10, influence: 33 }], keyOutTemporalEase: () => [{ speed: 10, influence: 33 }],
    keyInInterpolationType: () => 2, keyOutInterpolationType: () => 2
  })
  addLayer(comp).selectedProperties = [property(1, [3, 2], [0, 0.25, 1.5]), property(2, [1], [0, 2])]
  const { sessionId } = dispatch('projectIdentity', {}).data.project
  const result = dispatch('toolSelection', { scope: 'curve' })
  assert.equal(result.ok, true)
  assert.ok(result.data.project.sessionId)
  assert.equal(result.data.project.sessionId, sessionId)
  assert.equal(result.data.composition.id, comp.id)
  assert.deepEqual(result.data.properties.map(({ keys, times }) => [keys, times]), [
    [[2, 3], [0.25, 1.5]],
    [[1], [0]]
  ])
})

test('curve selection without values identifies the interval without sampling key values or easing', () => {
  const { addLayer, comp, dispatch } = fixture()
  const sampled = () => assert.fail('Selection must not sample the curve')
  addLayer(comp).selectedProperties = [expressionProperty({
    selectedKeys: [1, 2], keyTime: key => key - 1, isInterpolationTypeValid: () => true,
    keyValue: sampled, keyInTemporalEase: sampled, keyOutTemporalEase: sampled,
    keyInInterpolationType: sampled, keyOutInterpolationType: sampled,
  })]
  const result = dispatch('toolSelection', { scope: 'curve', includeCurve: false })
  assert.equal(result.ok, true)
  assert.ok(result.data.token)
  assert.equal(result.data.curve, null)
  assert.deepEqual(result.data.properties[0].intervals, ['out', 1, 2, 0, 1, 'in', 1, 2, 0, 1])
})

test('curve modes change only the requested sides of selected intervals, including their interpolation types', () => {
  for (const mode of ['in', 'out', 'both', undefined]) {
    const { state, touched, writes, apply } = curveFixture([4, 2, 3])
    const expected = structuredClone(state)
    if (mode !== 'out') {
      for (const index of [2, 3]) Object.assign(expected[index], { inType: 2, incoming: [{ speed: 15, influence: 50 }] })
    }
    if (mode !== 'in') {
      for (const index of [1, 2]) Object.assign(expected[index], { outType: 2, outgoing: [{ speed: 20, influence: 25 }] })
    }
    const keys = mode === 'out' ? [2, 3] : mode === 'in' ? [3, 4] : [2, 3, 4]
    assert.deepEqual(apply(mode), { ok: true, data: { applied: keys.length } })
    assert.deepEqual(touched, keys)
    assert.deepEqual(JSON.parse(JSON.stringify(state)), expected)
    assert.deepEqual(writes, ['AeLocalizer 应用曲线', 'end'])
  }
})

test('single keys use only available neighbors, and incoming reads sample the interval before the selected key', () => {
  for (const [key, mode, inType, outType] of [[1, 'out', 1, 2], [4, 'in', 2, 1], [2, 'both', 2, 2],
    [2, 'in', 2, 1], [2, 'out', 1, 2], [1, 'both', 1, 2], [4, 'both', 2, 1]]) {
    const { state, apply, read, touched } = curveFixture([key])
    assert.deepEqual(apply(mode), { ok: true, data: { applied: 1 } })
    assert.deepEqual(touched, [key])
    assert.equal(state[key - 1].inType, inType)
    assert.equal(state[key - 1].outType, outType)
    if (inType === 2) assert.equal(read('in').curve.y2, .25)
    if (outType === 2) assert.equal(read('out').curve.y1, .5)
  }
  for (const [keys, mode] of [[[1], 'in'], [[4], 'out'], [[1, 3], 'out'], [[2, 4], 'in'], [[1, 2], 'other']]) {
    const { apply, writes, touched } = curveFixture(keys)
    assert.equal(apply(mode).error.code, mode === 'other' ? 'invalid_mode' : 'missing_keys')
    assert.deepEqual(touched, [])
    assert.deepEqual(writes, [])
  }
})

test('both handles of a single middle key round-trip with different interval speeds', () => {
  const { addLayer, comp, dispatch } = fixture()
  const incoming = [{ speed: 0, influence: 10 }, { speed: 4, influence: 25 }, { speed: -15, influence: 80 }]
  const outgoing = [{ speed: 6, influence: 75 }, { speed: -5, influence: 50 }, { speed: 0, influence: 10 }]
  const writes = []
  addLayer(comp).selectedProperties = [expressionProperty({
    selectedKeys: [2], numKeys: 3, keyTime: key => [0, 2, 3][key - 1], keyValue: key => [10, 26, 6][key - 1],
    isInterpolationTypeValid: () => true,
    keyInTemporalEase: key => [incoming[key - 1]], keyOutTemporalEase: key => [outgoing[key - 1]],
    keyInInterpolationType: () => 2, keyOutInterpolationType: () => 2,
    keyTemporalAutoBezier: () => false, keyTemporalContinuous: () => false,
    setTemporalEaseAtKey(key, inward, outward) {
      writes.push({ key, incoming: { ...inward[0] }, outgoing: { ...outward[0] } })
    }
  })]
  const { token, curve } = dispatch('toolSelection', { scope: 'curve', mode: 'both' }).data
  assert.deepEqual(curve, { x1: .5, y1: .125, x2: .75, y2: .875 })
  assert.deepEqual(dispatch('applyCurve', { token, curve, mode: 'both' }), { ok: true, data: { applied: 1 } })
  assert.deepEqual(writes, [{ key: 2, incoming: incoming[1], outgoing: outgoing[1] }])
})

test('spatial overshoot checks apply only to the written handles before opening an undo group', () => {
  for (const mode of ['out', 'in']) {
    const { apply, writes } = curveFixture([1, 2], { spatial: true })
    const curve = { x1: .25, y1: mode === 'out' ? -.2 : 0, x2: .75, y2: mode === 'in' ? 1.2 : 1 }
    assert.equal(apply(mode, curve).error.code, 'unsupported_overshoot')
    assert.equal(apply('both', curve).error.code, 'unsupported_overshoot')
    assert.deepEqual(writes, [])
    assert.equal(apply(mode === 'out' ? 'in' : 'out', curve).data.applied, 1)
  }
})

test('curve failure restores the failed key and earlier keys in reverse order inside one undo group', () => {
  for (const mode of ['in', 'out', 'both']) {
    const failKey = mode === 'in' ? 3 : 2
    const { apply, state, writes, touched } = curveFixture([1, 2, 3], { failKey })
    Object.assign(state[failKey - 1], { inType: 2, outType: 2, auto: true, continuous: true })
    const before = structuredClone(state)
    assert.equal(apply(mode).error.code, 'curve_write_failed')
    assert.deepEqual(touched, [failKey - 1, failKey, failKey, failKey - 1])
    assert.deepEqual(state, before)
    assert.deepEqual(writes, ['AeLocalizer 应用曲线', 'end'])
  }
})

test('applies directly to the active timeline Scale keys and preserves separate dimension speeds', () => {
  const { app, comp, otherComp, addLayer, dispatch, writes } = fixture()
  const layer = addLayer(comp, { selected: false })
  const easing = []
  const values = [[100, 100], [130, 160]]
  const originalEase = Array.from({ length: 3 }, () => ({ speed: 0, influence: 33 }))
  const property = {
    name: '缩放', matchName: 'ADBE Scale', propertyDepth: 1, propertyIndex: 1,
    propertyType: 1, propertyValueType: 4, selectedKeys: [2, 1], numKeys: 2,
    propertyGroup: () => layer, keyTime: key => key - 1, keyValue: key => values[key - 1],
    isInterpolationTypeValid: () => true,
    keyInTemporalEase: () => originalEase, keyOutTemporalEase: () => originalEase,
    keyInInterpolationType: () => 1, keyOutInterpolationType: () => 1,
    keyTemporalAutoBezier: () => false, keyTemporalContinuous: () => false,
    setInterpolationTypeAtKey() {},
    setTemporalEaseAtKey(key, incoming, outgoing) { easing.push({ key, incoming, outgoing }) },
  }
  comp.selectedProperties = [property]
  const captured = dispatch('toolSelection', { scope: 'curve' })
  assert.deepEqual(captured.data.properties.map(({ name, keys }) => [name, keys]), [['缩放', [1, 2]]])
  const curve = { x1: 0.001, y1: 0.686, x2: 0.155, y2: 1.03 }

  app.project.activeItem = otherComp
  assert.equal(dispatch('applyCurve', { curve }).error.code, 'stale_selection')
  assert.equal(dispatch('applyCurve', { curve, applyToCurrent: true }).error.code, 'missing_keys')
  assert.deepEqual(writes, [])

  app.project.activeItem = comp
  layer.selected = true
  layer.selectedProperties = [property]
  assert.deepEqual(dispatch('applyCurve', { curve, applyToCurrent: true }), { ok: true, data: { applied: 2 } })
  assert.deepEqual(values, [[100, 100], [130, 160]])
  assert.deepEqual(easing.map(({ key }) => key), [1, 2])
  assert.deepEqual(Array.from(easing[0].outgoing, ({ influence }) => influence), [0.1, 0.1, 0.1])
  assert.deepEqual(Array.from(easing[0].outgoing, ({ speed }) => Math.round(speed)), [20580, 41160, 0])
  assert.ok(easing[1].incoming[0].speed < 0)
  assert.equal(easing[1].incoming[1].speed, 2 * easing[1].incoming[0].speed)
  assert.deepEqual(easing[0].incoming, originalEase)
  assert.deepEqual(easing[1].outgoing, originalEase)

  values[1] = values[0].slice()
  assert.deepEqual(dispatch('applyCurve', { curve, applyToCurrent: true }), { ok: true, data: { applied: 2, flat: true } })
  assert.deepEqual(writes, ['AeLocalizer 应用曲线', 'end', 'AeLocalizer 应用曲线', 'end'])
})

test('imports local assets and invokes the preset once for the verified AE selection', () => {
  const { app, comp, addLayer, select, dispatch, files, imports, writes } = fixture()
  const first = addLayer(comp)
  const second = addLayer(comp)
  const movie = 'E:/工作/片段.mov'
  const sequence = 'E:/工作/画面-0001.png'
  const preset = 'E:/工作/预设.ffx'
  files.set(movie, {})
  files.set(sequence, {})
  files.set(preset, {})
  const calls = []
  first.applyPreset = (file) => {
    assert.equal(app.undoDepth, 0, 'layer.applyPreset')
    calls.push([file.fsName, comp.selectedLayers.map(({ id }) => id)])
  }
  const snapshot = select()
  assert.deepEqual(dispatch('importFiles', {
    paths: [movie, sequence], sequences: [sequence], sequenceFrameRates: { [sequence]: 4 },
  }).data, { imported: 2, itemIds: imports.map(item => item.id), addedToComp: 0 })
  assert.equal(imports[0].file.fsName, movie)
  assert.equal(imports[1].sequence, true)
  assert.equal(imports[1].mainSource.conformFrameRate, 4)
  assert.deepEqual(dispatch('applyPreset', { selection: snapshot, path: preset }), { ok: true, data: { applied: 2 } })
  assert.deepEqual(calls, [[preset, [first.id, second.id]]])
  second.selected = false
  assert.equal(dispatch('applyPreset', { selection: snapshot, path: preset }).error.code, 'stale_selection')
  assert.deepEqual(writes, ['AeLocalizer 导入素材', 'end'])
})

test('imports assets at the current composition playhead and rolls back both timeline and project items', () => {
  const { app, comp, addLayer, layersIn, dispatch, files, imports, writes } = fixture()
  const original = addLayer(comp)
  const movie = 'E:/工作/片段.mov', still = 'E:/工作/空镜.png'
  files.set(movie, {})
  files.set(still, {})
  const add = comp.layers.add
  let reject
  comp.layers.add = item => {
    const layer = add(item)
    layer.moveToBeginning()
    if (item.file.fsName === reject) Object.defineProperty(layer, 'startTime', {
      set() { throw new Error('start time rejected') },
    })
    return layer
  }
  comp.time = 3.25
  const send = paths => dispatch('importFiles', { paths, addToComp: true })
  const imported = send([movie, still])
  assert.deepEqual(imported, { ok: true, data: { imported: 2, itemIds: imports.map(item => item.id), addedToComp: 2 } })
  assert.deepEqual(layersIn(comp).slice(0, 2).map(layer => [layer.source.file.fsName, layer.startTime]), [
    [still, 3.25], [movie, 3.25],
  ])
  const before = layersIn(comp).slice()
  reject = still
  assert.match(send([movie, still]).error.message, /start time rejected/)
  assert.deepEqual(layersIn(comp), before)
  assert.equal(imports.length, 2)
  assert.equal(before[2], original)

  comp.time = comp.duration
  assert.equal(send([still]).data.addedToComp, 1)
  app.project.activeItem = imports[0]
  assert.equal(send([still]).data.addedToComp, 0)
  assert.equal(layersIn(comp).length, 4)
  assert.deepEqual(writes, Array.from({ length: 4 }, () => ['AeLocalizer 导入素材', 'end']).flat())
})

function presetPropertyGroup(items, values = {}) {
  return {
    propertyType: 2, ...values,
    get numProperties() { return items.length },
    property(which) {
      return typeof which === 'string' ? items.find(value => value.matchName === which) : items[which - 1]
    },
  }
}

function presetLeaf(matchName, value, { rows = [], ...fields } = {}) {
  const keys = rows.map(row => ({ ...row }))
  return {
    name: matchName, matchName, value, propertyType: 1, propertyValueType: 1,
    expression: '', expressionEnabled: false, canSetExpression: true, ...fields, keys,
    get numKeys() { return keys.length },
    valueAtTime(_time, preExpression) { assert.equal(preExpression, true); return this.value },
    keyTime(index) { return keys[index - 1].time },
    keyValue(index) { return keys[index - 1].value },
    keyInInterpolationType(index) { return keys[index - 1].inType },
    keyOutInterpolationType(index) { return keys[index - 1].outType },
    keyInTemporalEase(index) { return keys[index - 1].inEase },
    keyOutTemporalEase(index) { return keys[index - 1].outEase },
    setValue(next) { this.value = next },
    setValueAtTime(time, next) {
      keys.push({ time, value: next })
      keys.sort((a, b) => a.time - b.time)
    },
    removeKey(index) { keys.splice(index - 1, 1) },
    nearestKeyIndex(time) { return keys.findIndex(key => key.time === time) + 1 },
    setInterpolationTypeAtKey(index, inType, outType) { Object.assign(keys[index - 1], { inType, outType }) },
    keyTemporalAutoBezier() { return false },
    keyTemporalContinuous() { return false },
    setTemporalEaseAtKey(index, inEase, outEase) { Object.assign(keys[index - 1], { inEase, outEase }) },
  }
}

test('captures a nested layer preset and restores values, shifted animation and expressions to multiple layers', () => {
  const { comp, addLayer, dispatch, writes } = fixture()
  const source = addLayer(comp, { name: '源图层', inPoint: 2 })
  const inEase = [{ speed: 11, influence: 30 }], outEase = [{ speed: 17, influence: 60 }]
  const rows = [{ time: 2.5, value: 12, inType: 1, outType: 2, inEase, outEase },
    { time: 3.5, value: 36, inType: 2, outType: 3, inEase, outEase }]
  const amount = presetLeaf('Amount', 10, { rows, expression: 'value * 2', expressionEnabled: true })
  const ignored = [presetLeaf('Custom', 10, { propertyValueType: 9 }), presetLeaf('Separator', 1, { propertyValueType: 8 }),
    presetLeaf('Composite', [2, 3], { isSeparationLeader: true }), presetLeaf('Unsupported', { opaque: true })]
  const lamp = presetPropertyGroup([
    presetLeaf('Switch', true), presetPropertyGroup([amount, ...ignored]),
  ], { name: '我的色彩', matchName: 'TEST Color', enabled: false })
  source.properties['ADBE Effect Parade'] = presetPropertyGroup([lamp,
    presetPropertyGroup([], { name: '缺少插件', matchName: 'TEST Missing', enabled: true }),
    presetPropertyGroup([], { name: '第二个效果', matchName: 'TEST Second', enabled: true }),
  ])
  const motion = presetLeaf('ADBE Position', [1, 2], { isSeparationLeader: true,
    rows: [{ time: 3, value: [60, 40], inType: 1, outType: 1 }] })
  const opacity = presetLeaf('ADBE Opacity', 80, { expression: 'time', expressionEnabled: false })
  source.properties['ADBE Transform Group'] = presetPropertyGroup([motion, opacity, presetLeaf('ADBE Scale', [100, 100])])

  const captured = dispatch('captureLayerPreset')
  assert.equal(captured.ok, true, JSON.stringify(captured))
  const { preset, ...summary } = captured.data
  assert.deepEqual([preset.version, preset.compWidth, preset.compHeight], [1, comp.width, comp.height])
  assert.deepEqual(summary, { version: 1, layerName: '源图层', effectCount: 3,
    effectNames: ['我的色彩', '缺少插件', '第二个效果'], transformCount: 2 })
  assert.deepEqual(preset.effects[0].properties.map(row => row.path), [[1], [2, 1]])
  assert.deepEqual(preset.effects[0].properties[1].keys, [
    { dt: 0.5, value: 12, inType: 'LINEAR', outType: 'BEZIER', inEase, outEase },
    { dt: 1.5, value: 36, inType: 'BEZIER', outType: 'HOLD', inEase, outEase },
  ])
  assert.deepEqual(preset.transforms[0].keys[0], { dt: 1, value: [60, 40], inType: 'LINEAR', outType: 'LINEAR' })

  source.selected = false
  const targets = [addLayer(comp), addLayer(comp)]
  assert.equal(dispatch('captureLayerPreset').error.code, 'invalid_selection')
  const groups = targets.map(layer => {
    const state = { effects: [], position: presetLeaf('ADBE Position', [4, 5]), opacity: presetLeaf('ADBE Opacity', 95),
      amount: presetLeaf('Amount', 0), flag: presetLeaf('Switch', false) }
    layer.properties['ADBE Transform Group'] = presetPropertyGroup([state.opacity, state.position])
    layer.properties['ADBE Effect Parade'] = presetPropertyGroup(state.effects, {
      addProperty(matchName) {
        if (matchName === 'TEST Missing') throw new Error('not installed')
        const items = matchName === 'TEST Color' ? [state.flag, presetPropertyGroup([state.amount])] : []
        const effect = presetPropertyGroup(items, { matchName, propertyIndex: state.effects.length + 1, enabled: true })
        state.effects.push(effect)
        return effect
      },
    })
    return state
  })
  comp.time = 6
  assert.equal(dispatch('applyLayerPreset', { preset }).error.code, 'stale_selection')
  assert.deepEqual(dispatch('applyLayerPreset', { preset, applyToCurrent: true }), { ok: true, data: { applied: 2, effectsAdded: 4,
    skipped: targets.map(layer => ({ layerId: layer.id, matchName: 'TEST Missing', name: '缺少插件',
      reason: 'effect_unavailable' })),
  } })
  for (const state of groups) {
    assert.deepEqual(state.effects.map(effect => [effect.name, effect.enabled]), [['我的色彩', false], ['第二个效果', true]])
    assert.equal(state.flag.value, true)
    assert.deepEqual(JSON.parse(JSON.stringify(state.amount.keys)), rows.map(row => ({ ...row, time: row.time + 4 })))
    assert.deepEqual([state.amount.expression, state.amount.expressionEnabled], ['value * 2', true])
    assert.deepEqual(Array.from(state.position.keys[0].value), [60, 40])
    assert.equal(state.position.keys[0].time, 7)
    assert.deepEqual([state.opacity.value, state.opacity.expression, state.opacity.expressionEnabled], [95, 'time', false])
  }
  targets[1].locked = true
  assert.equal(dispatch('applyLayerPreset', { preset, applyToCurrent: true }).error.code, 'locked_layer')
  assert.deepEqual(writes, ['AeLocalizer 应用图层预设', 'end'])
})

test('applying separate X and Y animation exposes both axes before writing keyframes', () => {
  const { comp, addLayer, dispatch } = fixture()
  const layer = addLayer(comp)
  comp.time = 3
  const position = presetLeaf('ADBE Position', [0, 0], { dimensionsSeparated: false })
  const x = presetLeaf('ADBE Position_0', 0), y = presetLeaf('ADBE Position_1', 0)
  const group = presetPropertyGroup([position, x, y])
  layer.properties['ADBE Transform Group'] = {
    property(key) {
      const prop = group.property(key)
      return prop === position || position.dimensionsSeparated ? prop : null
    },
  }
  const transforms = [
    { path: [2], matchName: x.matchName, keys: [{ dt: 0, value: 10 }, { dt: 1, value: 120 }] },
    { path: [3], matchName: y.matchName, keys: [{ dt: 0.5, value: 90 }, { dt: 2, value: 40 }] },
  ]
  const result = dispatch('applyLayerPreset', { applyToCurrent: true, preset: { version: 1, effects: [], transforms } })
  assert.deepEqual(result, { ok: true, data: { applied: 1, effectsAdded: 0, skipped: [] } })
  assert.equal(position.dimensionsSeparated, true)
  assert.deepEqual(x.keys, [{ time: 3, value: 10 }, { time: 4, value: 120 }])
  assert.deepEqual(y.keys, [{ time: 3.5, value: 90 }, { time: 5, value: 40 }])
})

test('a Z-only preset never separates a 2D position, even temporarily', () => {
  const { comp, addLayer, dispatch } = fixture()
  const layer = addLayer(comp, { threeDLayer: false })
  const position = presetLeaf('ADBE Position', [20, 30])
  const changes = []
  Object.defineProperty(position, 'dimensionsSeparated', {
    get: () => changes.at(-1) ?? false, set: value => changes.push(value),
  })
  layer.properties['ADBE Transform Group'] = presetPropertyGroup([position])
  const transforms = [{ path: [4], matchName: 'ADBE Position_2', keys: [{ dt: 0, value: 12 }] }]
  const result = dispatch('applyLayerPreset', { applyToCurrent: true, preset: { version: 1, threeDLayer: true, effects: [], transforms } })
  assert.equal(result.data.applied, 0)
  assert.deepEqual(result.data.skipped.map(row => row.reason), ['property_unavailable'])
  assert.deepEqual(changes, [])
  assert.equal(position.dimensionsSeparated, false)
})

test('only a successful axis write keeps newly separated dimensions on each target', () => {
  const { comp, addLayer, dispatch } = fixture()
  const targets = [false, true, false].map((dimensionsSeparated, i) => {
    const layer = addLayer(comp)
    const position = presetLeaf('ADBE Position', [0, 0], { dimensionsSeparated })
    const x = presetLeaf('ADBE Position_0', 0)
    if (i !== 2) x.setValueAtTime = () => { throw new Error('cannot write X') }
    layer.properties['ADBE Transform Group'] = presetPropertyGroup([position, x, presetLeaf('ADBE Opacity', 100)])
    return position
  })
  const transforms = [
    { path: [2], matchName: 'ADBE Position_0', keys: [{ dt: 0, value: 50 }] },
    { path: [3], matchName: 'ADBE Opacity', keys: [{ dt: 0, value: 75 }] },
  ]
  const result = dispatch('applyLayerPreset', { applyToCurrent: true, preset: { version: 1, effects: [], transforms } })
  assert.equal(result.data.applied, 3)
  assert.deepEqual(result.data.skipped.map(row => row.reason), ['keyframe_write_failed', 'keyframe_write_failed'])
  assert.deepEqual(targets.map(position => position.dimensionsSeparated), [false, true, true])
})

test('skips separated and read-only transforms and counts layers with a successful keyframe write', () => {
  const { comp, addLayer, dispatch, select } = fixture()
  const targets = [addLayer(comp), addLayer(comp)]
  const transforms = [
    { path: [1], matchName: 'ADBE Position', name: '位置', keys: [{ dt: 0, value: [1, 2] }] },
    { path: [2], matchName: 'ADBE Opacity', name: '不透明度', expression: 'time * 10', expressionEnabled: true },
    { path: [3], matchName: 'ADBE Rotate Z', name: '旋转', keys: [{ dt: 0, value: 10 }, { dt: 1, value: 20 }] },
  ]
  for (const [index, target] of targets.entries()) {
    const position = presetLeaf('ADBE Position', [4, 5], { dimensionsSeparated: true })
    const opacity = presetLeaf('ADBE Opacity', 100, { canSetExpression: false })
    const rotation = presetLeaf('ADBE Rotate Z', 0)
    const writeKey = rotation.setValueAtTime
    rotation.setValueAtTime = function (time, value) {
      if (index === 0 || value === 20) throw new Error('key rejected')
      writeKey.call(this, time, value)
    }
    target.properties['ADBE Transform Group'] = presetPropertyGroup([position, opacity, rotation])
  }
  const result = dispatch('applyLayerPreset', { selection: select(), preset: { version: 1, effects: [], transforms } })
  assert.deepEqual(result, { ok: true, data: { applied: 1, effectsAdded: 0, skipped: targets.flatMap(({ id }) =>
    transforms.map(({ matchName, name }, index) => ({ layerId: id, matchName, name,
      reason: ['dimensions_separated', 'property_read_only', 'keyframe_write_failed'][index] }))) } })
  for (const [index, target] of targets.entries()) {
    const group = target.property('ADBE Transform Group')
    assert.deepEqual(group.property(1).keys, [])
    assert.equal(group.property(2).expression, '')
    assert.deepEqual(group.property(3).keys, index === 0 ? [] : [{ time: comp.time, value: 10 }])
  }
})

test('reports failed interpolation or ease without losing the written keyframes', () => {
  for (const method of ['setTemporalEaseAtKey', 'setInterpolationTypeAtKey']) {
    const { comp, addLayer, dispatch } = fixture()
    const layer = addLayer(comp)
    const prop = presetLeaf('ADBE Opacity', 100)
    prop[method] = () => { throw new Error('handle rejected') }
    layer.properties['ADBE Transform Group'] = presetPropertyGroup([prop])
    const ease = [{ speed: 0, influence: 33 }]
    const keys = [{ dt: 0, value: 12, inType: 'BEZIER', outType: 'BEZIER', inEase: ease, outEase: ease }]
    const transforms = [{ path: [1], matchName: prop.matchName, name: '透明度', keys }]
    const result = dispatch('applyLayerPreset', { applyToCurrent: true, preset: { version: 1, effects: [], transforms } })
    assert.deepEqual(result, { ok: true, data: { applied: 1, effectsAdded: 0, skipped: [
      { layerId: layer.id, matchName: prop.matchName, name: '透明度', reason: 'keyframe_ease_failed' },
    ] } })
    assert.deepEqual(prop.keys.map(key => [key.time, key.value]), [[comp.time, 12]])
  }
})

test('restores the prior expression and enabled state when the new expression fails', () => {
  const { comp, addLayer, dispatch } = fixture()
  const layer = addLayer(comp)
  const properties = [presetLeaf('ADBE Opacity', 100), presetLeaf('ADBE Rotate Z', 0)]
  layer.properties['ADBE Transform Group'] = presetPropertyGroup(properties)
  const transforms = properties.map((property, index) => {
    let expression = 'value + 5'
    property.expressionEnabled = index === 1
    Object.defineProperty(property, 'expression', {
      get: () => expression,
      set(next) {
        expression = next
        property.expressionEnabled = next === 'value + 5'
        property.expressionError = property.expressionEnabled ? '' : 'missing layer'
        if (property.expressionError && index === 0) throw new Error(property.expressionError)
      },
    })
    return { path: [index + 1], matchName: property.matchName, name: property.name,
      expression: 'thisComp.layer("missing").opacity', expressionEnabled: true }
  })
  const result = dispatch('applyLayerPreset', { applyToCurrent: true, preset: { version: 1, effects: [], transforms } })
  assert.deepEqual(result, { ok: true, data: { applied: 0, effectsAdded: 0, skipped: transforms.map(({ matchName, name }) =>
    ({ layerId: layer.id, matchName, name, reason: 'expression_write_failed' })) } })
  assert.deepEqual(properties.map(property => [property.expression, property.expressionEnabled]),
    [['value + 5', false], ['value + 5', true]])
})

test('reports read-only and rejected effect values while keeping the added effect and writable values', () => {
  const { comp, addLayer, dispatch } = fixture()
  const layer = addLayer(comp)
  const readOnly = presetLeaf('Read Only', 0)
  const rejected = presetLeaf('Rejected', 0)
  const writable = presetLeaf('Writable', 0, { canSetExpression: false })
  delete readOnly.setValue
  rejected.setValue = () => { throw new Error('value rejected') }
  const items = [readOnly, rejected, writable]
  layer.properties['ADBE Effect Parade'] = presetPropertyGroup([], {
    addProperty(matchName) {
      const effect = presetPropertyGroup(items, { matchName, propertyIndex: 1 })
      this.property = () => effect
      return effect
    },
  })
  const properties = items.map(({ matchName, name }, index) =>
    ({ path: [index + 1], matchName, name, value: 5, expression: '' }))
  const result = dispatch('applyLayerPreset', {
    applyToCurrent: true, preset: { version: 1, effects: [{ matchName: 'Test Effect', properties }], transforms: [] },
  })
  assert.deepEqual(result, { ok: true, data: { applied: 1, effectsAdded: 1, skipped: [
    { layerId: layer.id, matchName: 'Read Only', name: 'Read Only', reason: 'property_read_only' },
    { layerId: layer.id, matchName: 'Rejected', name: 'Rejected', reason: 'value_write_failed' },
  ] } })
  assert.deepEqual(items.map(property => property.value), [0, 0, 5])
})

test('rejects empty FFX saves and restores temporary effect selection after the native command', () => {
  const { app, comp, addLayer, dispatch } = fixture()
  assert.equal(dispatch('captureLayerPreset').error.code, 'invalid_selection')
  assert.equal(dispatch('saveFfxPreset').error.code, 'missing_selection')
  const first = addLayer(comp)
  assert.equal(dispatch('captureLayerPreset').error.code, 'empty_preset')
  first.properties['ADBE Effect Parade'] = presetPropertyGroup([])
  let calls = 0
  app.executeCommand = () => { calls++ }
  assert.deepEqual(dispatch('saveFfxPreset'),
    { ok: false, error: { code: 'empty_preset', message: '所选图层没有可保存的效果或属性。' } })
  assert.equal(calls, 0)

  const second = addLayer(comp)
  const effects = [{ selected: false }, { selected: false }]
  first.properties['ADBE Effect Parade'] = presetPropertyGroup(effects)
  let reject = false
  app.executeCommand = id => {
    assert.equal(id, 3075)
    calls++
    assert.ok(effects.every(effect => effect.selected))
    if (reject) throw new Error('save failed')
  }
  assert.deepEqual(dispatch('saveFfxPreset'), { ok: true, data: { triggered: true } })
  assert.deepEqual(effects.map(effect => effect.selected), [false, false])
  reject = true
  assert.match(dispatch('saveFfxPreset').error.message, /save failed/)
  assert.deepEqual(effects.map(effect => effect.selected), [false, false])
  assert.equal(calls, 2)

  const selected = presetLeaf('ADBE Scale', [100, 100], { selected: true })
  second.selectedProperties = [selected]
  app.executeCommand = id => {
    assert.equal(id, 3075)
    assert.equal(selected.selected, true)
    assert.deepEqual(effects.map(effect => effect.selected), [false, false])
  }
  assert.deepEqual(dispatch('saveFfxPreset'), { ok: true, data: { triggered: true } })
  assert.equal(selected.selected, true)
})

const presetPreviewUndo = 'AeLocalizer 生成预设预览'
const presetFrameUndo = 'AeLocalizer 截取预设参考图'
const presetGroups = label => [label, 'end', label + ' 清理', 'end']

function presetPreviewFixture({ canceled = false, failsApplying = false, failsCapturing = false, templates = {}, stageLabel } = {}) {
  const f = quickRenderFixture(templates, { canceled })
  const { app, comp, otherComp, source, files, layers, addLayer } = f
  const { project } = app
  const originals = [comp, otherComp, source], items = originals.slice()
  const applied = [], sampleLayers = [], frames = []
  const presetPath = 'E:/工作/动效.ffx', outputPath = 'E:/工作/临时.avi', pngPath = 'E:/工作/临时.png'
  function saveFrameToPng(time, file) {
    assert.equal(app.undoDepth, 0, 'comp.saveFrameToPng')
    frames.push({ comp: this, time, path: file.fsName })
    files.set(file.fsName, pngBytes(3281))
    if (failsCapturing) throw new Error('无法截取预设参考图')
  }
  comp.saveFrameToPng = saveFrameToPng
  files.set(presetPath, {})
  comp.selected = true
  otherComp.name = '_AeLoc_PresetPreview_Tmp'
  source.openInViewer = () => { project.activeItem = source }
  Object.defineProperties(project, {
    numItems: { get: () => items.length },
    selection: { get: () => items.filter(item => item.selected) },
  })
  project.item = index => items[index - 1]
  project.showWindow = show => {
    assert.equal(show, true)
    project.activeItem = project.selection.length === 1 ? project.selection[0] : null
  }
  project.items = { addComp(name, width, height, pixelAspect, duration, frameRate) {
    const label = name === '_AeLoc_PresetStage_Tmp' ? stageLabel : name === '_AeLoc_PresetFrame_Tmp' ? presetFrameUndo : presetPreviewUndo
    assert.equal(app.undoDepth, 1)
    assert.equal(f.writes.at(-1), label)
    const sample = Object.assign(new comp.constructor(), {
      id: name === '_AeLoc_PresetStage_Tmp' ? 89 : 90, name, width, height, pixelAspect, duration, frameRate, time: 1, saveFrameToPng,
      layer: index => layers.filter(layer => layer.containingComp === sample)[index - 1],
      remove() {
        assert.equal(app.undoDepth, 1)
        assert.equal(f.writes.at(-1), label + ' 清理')
        for (const layer of layers.filter(layer => layer.containingComp === sample)) layer.remove()
        items.splice(items.indexOf(sample), 1)
        if (project.activeItem === sample) project.activeItem = null
      },
    })
    Object.defineProperty(sample, 'selectedLayers', {
      get: () => layers.filter(layer => layer.containingComp === sample && layer.selected),
    })
    const tempLayer = values => addLayer(sample, { ...values, selected: false,
      applyPreset(preset) {
        assert.equal(app.undoDepth, 0, 'layer.applyPreset')
        assert.deepEqual(sample.selectedLayers, [this])
        applied.push({ sample, layer: this, preset: preset.fsName, time: sample.time })
        const newFootage = { id: 91, selected: true, remove() {
          assert.equal(app.undoDepth, 1)
          assert.equal(f.writes.at(-1), label + ' 清理')
          items.splice(items.indexOf(this), 1)
        } }
        items.push(newFootage)
        if (project.activeItem) project.activeItem.selected = false
        project.activeItem = sample
        if (failsApplying) throw new Error('无法应用此预设')
      },
    })
    function trackedLayer(values) {
      assert.equal(app.undoDepth, 1)
      const layer = tempLayer(values), effects = []
      if (name === '_AeLoc_PresetStage_Tmp') {
        layer.properties['ADBE Transform Group'] = presetPropertyGroup([
          presetLeaf('ADBE Position', [0, 0]), presetLeaf('ADBE Scale', [100, 100]),
          presetLeaf('ADBE Position_0', 0), presetLeaf('ADBE Position_1', 0),
          presetLeaf('ADBE Position_2', 0, { setValueAtTime(time, value) {
            if (!layer.threeDLayer || !layer.property('ADBE Transform Group').property(1).dimensionsSeparated) {
              throw new Error('Z requires separated 3D position')
            }
            this.keys.push({ time, value })
          } }),
        ])
      }
      layer.properties['ADBE Effect Parade'] = presetPropertyGroup(effects, {
        canAddProperty(matchName) { return matchName !== 'Demo incompatible' },
        addProperty(matchName) {
          assert.equal(app.undoDepth, 1)
          const effect = presetPropertyGroup([presetLeaf('Amount', 0)], {
            matchName, propertyIndex: effects.length + 1,
            remove() { effects.splice(effects.indexOf(this), 1) },
          })
          effects.push(effect)
          return effect
        },
      })
      sampleLayers.push(layer)
      return layer
    }
    sample.layers = {
      add(media) { return trackedLayer({ source: media }) },
      addText(text) {
        const layer = trackedLayer({ source: null })
        layer.properties['ADBE Text Properties'] = group({ 'ADBE Text Document': {
          value: { text }, setValue(value) { this.value = value },
        } })
        return layer
      },
      addShape() {
        const layer = trackedLayer({ source: null, vectors: {} })
        layer.properties['ADBE Root Vectors Group'] = { addProperty(matchName) {
          return { property: key => ({ setValue: value => { layer.vectors[key] = Array.from(value) } }) }
        } }
        return layer
      },
    }
    items.push(sample)
    return sample
  } }
  const preview = (sampleKind, options) => f.dispatch('renderPresetPreview', { presetPath, outputPath, sampleKind, ...options })
  function assertProjectRestored(active = comp, selected = [comp]) {
    f.assertQueueRestored(active)
    assert.deepEqual(items, originals)
    assert.deepEqual(project.selection, selected)
    assert.ok(layers.every(layer => originals.includes(layer.containingComp)))
  }
  const capture = (sampleKind, options) => f.dispatch('capturePresetFrame', { presetPath, outputPath: pngPath, sampleKind, ...options })
  return { ...f, preview, capture, presetPath, outputPath, pngPath, applied, sampleLayers, frames, assertProjectRestored }
}

test('native FFX application and quick render leave the original selection outside undo groups', () => {
  const f = quickRenderFixture({})
  const path = 'E:/工作/效果.ffx'
  f.files.set(path, {})
  const layer = f.addLayer(f.comp, { applyPreset() {
    assert.equal(f.app.undoDepth, 0)
    throw new Error('native preset failed')
  } })
  const selection = f.select()
  assert.match(f.dispatch('applyPreset', { path, selection }).error.message, /native preset failed/)
  assert.equal(f.dispatch('renderCompositionRange', {
    selection, scope: 'layer', withAlpha: false, outputPath: 'E:/工作/选区.mov',
  }).ok, true)
  assert.equal(f.renders.length, 1)
  f.assertQueueRestored()
  assert.deepEqual(f.comp.selectedLayers, [layer])
  assert.deepEqual(f.writes, [])
})

test('preset samples only open cleanup groups for actual project additions, even if addComp fails', () => {
  for (const created of [false, true]) {
    const f = presetPreviewFixture()
    const addComp = f.app.project.items.addComp
    f.app.project.items.addComp = (...args) => {
      if (created) addComp(...args)
      return null
    }
    assert.equal(f.preview('text').error.code, 'render_failed')
    assert.deepEqual(f.writes, created ? presetGroups(presetPreviewUndo) : [presetPreviewUndo, 'end'])
    f.assertProjectRestored()
  }
})

test('FFX and JSON samples restore focus and selected layers after ungrouped render and PNG calls', () => {
  const preset = { version: 1, effects: [{ matchName: 'TEST Color', name: '颜色' }], transforms: [] }
  for (const [action, label] of [['preview', presetPreviewUndo], ['capture', presetFrameUndo]]) {
    for (const json of [false, true]) for (const fails of [false, true]) {
      const f = presetPreviewFixture({ canceled: fails, failsCapturing: fails })
      const { app, comp } = f
      const selected = f.addLayer(comp)
      const other = f.addLayer(comp, { selected: false })
      const viewer = app.activeViewer
      viewer.active = true
      viewer.setActive = () => {
        assert.equal(app.undoDepth, 0)
        viewer.active = true
      }
      app.setMultiFrameRenderingConfig = () => {
        viewer.active = false
        selected.selected = comp.selected = false
        other.selected = f.otherComp.selected = true
        app.project.activeItem = f.otherComp
      }
      const result = f[action]('text', json ? { preset, presetPath: null } : {})
      if (fails) {
        assert.equal(result.error.code, action === 'capture' ? 'host_error' : 'render_failed')
        assert.deepEqual([...f.files.keys()], [f.presetPath])
      } else assert.equal(result.ok, true)
      assert.equal(f.applied.length, json ? 0 : 1)
      assert.equal(f.frames.length, action === 'capture' ? 1 : 0)
      assert.equal(f.renders.length, action === 'preview' ? 1 : 0)
      assert.deepEqual(f.writes, presetGroups(label))
      assert.equal(viewer.active, true)
      assert.deepEqual(comp.selectedLayers, [selected])
      f.assertProjectRestored()
    }
  }
})

test('preset restoration reports independent selection and viewer failures without losing the render or pending PNG', () => {
  for (const action of ['capture', 'preview']) {
    const f = presetPreviewFixture({ templates: { AVI: { Format: 'AVI', extension: '.avi' } } })
    const { app, comp } = f
    const selected = f.addLayer(comp)
    app.activeViewer.active = true
    app.activeViewer.setActive = () => false
    comp.openInViewer = () => { throw new Error('viewer closed') }
    app.setMultiFrameRenderingConfig = () => {
      app.activeViewer.active = false
      app.project.activeItem = f.otherComp
      for (const [item, reason] of [[comp, 'project unavailable'], [selected, 'layer locked']]) {
        Object.defineProperty(item, 'selected', { get: () => false, set() { throw new Error(reason) } })
      }
    }
    const response = f[action]('text', { waitInPanel: true })
    assert.equal(response.ok, true)
    assert.equal(response.data.path, action === 'capture' ? f.pngPath : f.outputPath)
    if (action === 'capture') assert.equal(response.data.pending, true)
    assert.equal(response.data.warnings.length, 4)
    assert.match(response.data.warnings[0], /项目选择.*project unavailable/)
    assert.match(response.data.warnings[1], /查看器焦点/)
    assert.match(response.data.warnings[2], /原合成.*viewer closed/)
    assert.match(response.data.warnings[3], /图层选择.*layer locked/)
  }
})

test('preset preview separates sample preparation and cleanup around native preset and render calls', () => {
  const f = presetPreviewFixture({ templates: { AVI: { Format: 'AVI', extension: '.avi' } } })
  const { comp, source, layers, addLayer, preview, applied, renders, assertProjectRestored, outputPath, presetPath, writes } = f
  const original = addLayer(comp, { hasVideo: true, locked: true, applyPreset() { assert.fail('edited original layer') } })
  for (const [sampleKind, requestedDuration] of [['text', undefined], ['shape', 1], ['selectedLayer', 2.5]]) {
    const duration = requestedDuration ?? 2
    assert.deepEqual(preview(sampleKind, { duration: requestedDuration }), {
      ok: true, data: { path: outputPath, duration, frameRate: 24 },
    })
    const { sample, preset, time } = applied.at(-1)
    assert.notEqual(sample, comp)
    assert.deepEqual([sample.name, sample.width, sample.height, sample.pixelAspect, sample.frameRate, sample.duration],
      ['_AeLoc_PresetPreview_Tmp', 640, 360, 1, 24, duration])
    assert.deepEqual([preset, time, renders.at(-1).comp, renders.at(-1).start, renders.at(-1).duration],
      [presetPath, 0, sample, 0, duration])
    assert.deepEqual([...f.files.keys()], [presetPath, outputPath])
    assertProjectRestored()
    assert.deepEqual(layers, [original])
    f.files.delete(outputPath)
  }
  const [text, shape, footage] = applied.map(entry => entry.layer)
  assert.equal(text.property('ADBE Text Properties').property('ADBE Text Document').value.fontSize, 52)
  assert.deepEqual(shape.vectors['ADBE Vector Rect Size'], [220, 144])
  assert.deepEqual(shape.vectors['ADBE Vector Fill Color'], [0.88, 0.75, 0.61])
  assert.equal(footage.source, source)
  assert.deepEqual(footage.property('ADBE Transform Group').property('ADBE Scale').value, [640 / 1920 * 100, 360 / 1080 * 100])
  assert.deepEqual([original.selected, original.locked, original.inPoint, original.outPoint], [true, true, 2, 9])
  assert.deepEqual(writes, Array(3).fill(presetGroups(presetPreviewUndo)).flat())
})

test('preset preview can use selected text without converting its source or touching the original', () => {
  const f = presetPreviewFixture()
  const layer = f.addLayer(f.comp, { source: null, hasVideo: true, locked: true,
    copyToComp(sample) { sample.layers.addText('已选文字').locked = true },
  })
  assert.equal(f.preview('selectedLayer').ok, true)
  const copy = f.applied[0].layer
  assert.equal(copy.property('ADBE Text Properties').property('ADBE Text Document').value.text, '已选文字')
  assert.deepEqual([copy.locked, copy.startTime, copy.inPoint, copy.outPoint], [false, 0, 0, 2])
  assert.deepEqual([layer.locked, layer.startTime, layer.inPoint, layer.outPoint], [true, 1.25, 2, 9])
  f.assertProjectRestored()
})

test('preset preview restores the previous active item and cleans partial files after apply or render fails', () => {
  for (const [options, code] of [[{ failsApplying: true }, 'host_error'], [{ canceled: true }, 'render_failed']]) {
    const f = presetPreviewFixture(options)
    f.comp.selected = false
    f.source.selected = true
    f.app.project.activeItem = f.source
    assert.equal(f.preview('text').error.code, code)
    assert.deepEqual([...f.files.keys()], [f.presetPath])
    f.assertProjectRestored(f.source, [f.source])
    assert.deepEqual(f.writes, presetGroups(presetPreviewUndo))
  }
})

test('preset preview preserves a multi-item Project selection without an active item', () => {
  const f = presetPreviewFixture()
  f.source.selected = true
  f.app.project.activeItem = null
  assert.equal(f.preview('shape').ok, true)
  f.assertProjectRestored(null, [f.comp, f.source])
})

test('preset preview validates input and avoids opening an undo group for a busy queue or missing layer', () => {
  const f = presetPreviewFixture()
  assert.equal(f.preview('selectedLayer').error.code, 'missing_selection')
  assert.equal(f.preview('invalid').error.code, 'invalid_request')
  assert.equal(f.preview('text', { duration: 0 }).error.code, 'invalid_request')
  assert.equal(f.preview('text', { outputPath: f.presetPath }).error.code, 'invalid_render_path')
  f.app.project.renderQueue.rendering = true
  assert.equal(f.preview('shape').error.code, 'render_busy')
  f.assertProjectRestored()
  assert.deepEqual(f.writes, [])
})

test('JSON animation uses native coordinates inside a centered 640x360 preview and removes both comps in order', () => {
  for (const [width, height, kind] of [[1920, 1080, 'text'], [1080, 1920, 'shape'], [3840, 2160, 'selectedLayer']]) {
    for (const fails of [false, true]) {
      const f = presetPreviewFixture({ canceled: fails, stageLabel: presetPreviewUndo })
      if (kind === 'selectedLayer') f.addLayer(f.comp, { hasVideo: true })
      const removed = [], create = f.app.project.items.addComp
      f.app.project.items.addComp = (...args) => {
        const comp = create(...args), remove = comp.remove
        comp.remove = () => { removed.push(comp.name); remove() }
        return comp
      }
      const keys = [0, 1].map(dt => ({ dt, value: [width / 2 + 100 * dt, height / 2] }))
      const preset = { version: 1, compWidth: width, compHeight: height, effects: [],
        transforms: [{ path: [1], matchName: 'ADBE Position', keys }] }
      const result = f.preview(kind, { preset })
      assert.equal(result.ok, !fails, JSON.stringify(result))
      const [inner, outer] = f.sampleLayers
      const stage = inner.containingComp, sample = outer.containingComp
      assert.equal(outer.source, stage)
      assert.deepEqual([stage.width, stage.height, sample.width, sample.height], [width, height, 640, 360])
      const motion = inner.property('ADBE Transform Group').property('ADBE Position')
      assert.deepEqual(Array.from(motion.value), [width / 2, height / 2])
      assert.deepEqual(plainKeys(motion), keys)
      const outerTransform = outer.property('ADBE Transform Group'), scale = Math.min(640 / width, 360 / height) * 100
      assert.deepEqual(Array.from(outerTransform.property('ADBE Scale').value), [scale, scale])
      assert.deepEqual(Array.from(outerTransform.property('ADBE Position').value), [320, 180])
      assert.equal(f.renders.at(-1).comp, sample)
      assert.deepEqual(removed, ['_AeLoc_PresetPreview_Tmp', '_AeLoc_PresetStage_Tmp'])
      f.assertProjectRestored()
    }
  }
  function plainKeys(prop) { return prop.keys.map(key => ({ dt: key.time, value: Array.from(key.value) })) }
})

test('legacy position values and separated keys infer the stage for PNG captures', () => {
  for (const [name, value, active] of [['ADBE Position', [960, 540], true], ['ADBE Position_0', 960, false], ['ADBE Position_1', 540, true]]) {
    const f = presetPreviewFixture({ stageLabel: presetFrameUndo })
    if (active) Object.assign(f.comp, { width: 2560, height: 1440 })
    else { f.comp.selected = false; f.app.project.activeItem = null }
    const row = { matchName: name, path: [1], ...(active ? { value } : { keys: [{ dt: 0, value }] }) }
    const result = f.capture('shape', { preset: { version: 1, effects: [], transforms: [row] } })
    assert.equal(result.ok, true, JSON.stringify(result))
    const [inner, outer] = f.sampleLayers, stage = inner.containingComp
    assert.deepEqual([stage.width, stage.height], active ? [2560, 1440] : [1920, 1080])
    const prop = inner.property('ADBE Transform Group').property(name)
    assert.deepEqual(JSON.parse(JSON.stringify(active ? prop.value : prop.keys[0].value)), value)
    assert.equal(f.frames[0].comp, outer.containingComp)
    assert.equal(outer.source, stage)
    f.assertProjectRestored(active ? f.comp : null, active ? [f.comp] : [])
  }
})

test('legacy coordinates expand a small active comp and preserve each larger dimension', () => {
  for (const [width, height, x, y, expected] of [
    [640, 360, 1800, 990, [1920, 1080]], [2560, 1080, 900, 1450.5, [2560, 1451]],
  ]) {
    const f = presetPreviewFixture({ stageLabel: presetPreviewUndo })
    Object.assign(f.comp, { width, height })
    const transforms = [{ path: [1], matchName: 'ADBE Position', keys: [{ dt: 0, value: [x, y] }] }]
    const result = f.preview('shape', { preset: { version: 1, effects: [], transforms } })
    assert.equal(result.ok, true, JSON.stringify(result))
    const stage = f.sampleLayers[0].containingComp
    assert.deepEqual([stage.width, stage.height], expected)
    f.assertProjectRestored()
  }
})

test('captured 3D state and selected 3D footage each expose Z before preview writes', () => {
  const f = presetPreviewFixture({ stageLabel: presetPreviewUndo })
  Object.assign(f.comp, { width: 1920, height: 1080 })
  const source = f.addLayer(f.comp, { hasVideo: true, threeDLayer: true })
  const z = presetLeaf('ADBE Position_2', 10, { rows: [{ time: source.inPoint, value: 10 }] })
  source.properties['ADBE Transform Group'] = presetPropertyGroup([z])
  const { preset } = f.dispatch('captureLayerPreset').data
  assert.equal(preset.skipped[0].reason, 'interpolation_unavailable')
  assert.equal(preset.version, 1)
  assert.equal(preset.threeDLayer, true)
  for (const fromPreset of [true, false]) {
    source.threeDLayer = !fromPreset
    if (!fromPreset) delete preset.threeDLayer
    const result = f.preview('selectedLayer', { preset, outputPath: fromPreset ? f.outputPath : 'E:/工作/旧预设.avi' })
    assert.equal(result.ok, true, JSON.stringify(result))
    const sample = f.sampleLayers.at(-2)
    assert.equal(sample.threeDLayer, true)
    assert.deepEqual(sample.property('ADBE Transform Group').property('ADBE Position_2').keys, [{ time: 0, value: 10 }])
    assert.equal(source.threeDLayer, !fromPreset)
    f.assertProjectRestored()
  }
})

test('preview shares the first valid effect or transform time while apply keeps the original delay', () => {
  for (const [effectDt, positionDt, shift] of [[4, 4.5, 4], [5, 4, 4], [1.5, 4, 0], [1.75, 4, 1.75]]) {
    const f = presetPreviewFixture({ stageLabel: presetPreviewUndo })
    const amount = { path: [1], matchName: 'Amount', keys: [{ dt: 0, value: null }, { dt: effectDt, value: 20 }] }
    const position = { path: [1], matchName: 'ADBE Position', keys: [
      { dt: 5, value: [440, 180] }, { dt: positionDt, value: [320, 180] },
    ] }
    const preset = { version: 1, compWidth: 1920, compHeight: 1080,
      effects: [{ matchName: 'TEST Color', properties: [amount] }], transforms: [position] }
    const result = f.preview('shape', { preset })
    assert.equal(result.data.duration, 2)
    const sample = f.sampleLayers[0]
    assert.deepEqual(sample.property('ADBE Effect Parade').property(1).property(1).keys, [{ time: effectDt - shift, value: 20 }])
    assert.deepEqual(sample.property('ADBE Transform Group').property(1).keys.map(k => k.time), [positionDt - shift, 5 - shift])
    f.assertProjectRestored()
    f.comp.time = 2
    const target = f.addLayer(f.comp), motion = presetLeaf('ADBE Position', [0, 0])
    target.properties['ADBE Transform Group'] = presetPropertyGroup([motion])
    const applied = f.dispatch('applyLayerPreset', { applyToCurrent: true, preset })
    assert.equal(applied.data.applied, 1)
    assert.deepEqual(motion.keys.map(k => k.time), [2 + positionDt, 7])
  }
})

test('explicit 640x360 and effect-only samples stay single, while a failed outer comp releases its stage', () => {
  const effects = [{ matchName: 'TEST Color', name: 'Color' }]
  for (const preset of [
    { version: 1, effects, compWidth: 1920, compHeight: 1080, transforms: [] },
    { version: 1, effects, compWidth: 640, compHeight: 360,
      transforms: [{ path: [1], matchName: 'ADBE Position', value: [960, 540] }] },
  ]) {
    const f = presetPreviewFixture()
    assert.equal(f.preview('shape', { preset }).ok, true)
    assert.equal(f.sampleLayers.length, 1)
    assert.equal(f.renders[0].comp, f.sampleLayers[0].containingComp)
    f.assertProjectRestored()
  }
  const f = presetPreviewFixture({ stageLabel: presetFrameUndo })
  f.addLayer(f.comp, { hasVideo: true })
  const create = f.app.project.items.addComp
  f.app.project.items.addComp = (...args) => args[0] === '_AeLoc_PresetFrame_Tmp' ? null : create(...args)
  const preset = { version: 1, effects, compWidth: 1080, compHeight: 1920, transforms: [] }
  assert.equal(f.capture('selectedLayer', { preset }).error.code, 'render_failed')
  assert.equal(f.sampleLayers[0].containingComp.name, '_AeLoc_PresetStage_Tmp')
  f.assertProjectRestored()
})

test('preset cleanup requests undo without replacing the original native failure', () => {
  const f = presetPreviewFixture({ failsApplying: true })
  const create = f.app.project.items.addComp
  f.app.project.items.addComp = (...args) => {
    const comp = create(...args), remove = comp.remove
    comp.remove = () => { remove(); throw new Error('cleanup failed') }
    return comp
  }
  const result = f.preview('text')
  assert.equal(result.error.code, 'undo_required')
  assert.match(result.error.message, /无法应用此预设.*撤销.*cleanup failed/)
  f.assertProjectRestored()
})

test('JSON preset preview applies saved properties in isolation and returns the actual QuickTime output', () => {
  const f = presetPreviewFixture()
  const effect = { matchName: 'TEST Color', name: '自定义效果', enabled: false,
    properties: [{ path: [1], matchName: 'Amount', value: 42 }] }
  const position = () => presetLeaf('ADBE Position', [1, 2], { rows: [{ time: 1.75, value: [4, 4] }] })
  const source = f.addLayer(f.comp, { source: null, hasVideo: true, copyToComp(sample) {
    const copy = sample.layers.addText('实例')
    copy.property('ADBE Effect Parade').addProperty(effect.matchName)
    copy.properties['ADBE Transform Group'] = presetPropertyGroup([position()])
    this.selected = false
  } })
  const sourcePosition = position()
  source.properties['ADBE Transform Group'] = presetPropertyGroup([sourcePosition])
  const preset = { version: 1, effects: [effect], transforms: [{ path: [1], matchName: 'ADBE Position',
    keys: [{ dt: 0.5, value: [320, 180] }] }] }
  assert.deepEqual(f.preview('selectedLayer', { preset, presetPath: null }), {
    ok: true, data: { path: 'E:/工作/临时.mov', duration: 2, frameRate: 24 },
  })
  const copy = f.sampleLayers[0], effects = copy.property('ADBE Effect Parade'), restored = effects.property(1)
  assert.equal(effects.numProperties, 1)
  assert.deepEqual([restored.name, restored.enabled, restored.property(1).value], ['自定义效果', false, 42])
  assert.deepEqual(copy.property('ADBE Transform Group').property(1).keys.map(key => [key.time, Array.from(key.value)]),
    [[0.5, [320, 180]]])
  assert.deepEqual(sourcePosition.keys, [{ time: 1.75, value: [4, 4] }])
  assert.equal(source.selected, true)
  assert.equal(f.applied.length, 0)
  f.assertProjectRestored()
  assert.equal(f.preview('text', { preset: { ...preset, version: 2 } }).error.code, 'invalid_preset')
})

test('captures the current playhead directly, without using the render queue or an undo group', () => {
  const f = presetPreviewFixture()
  f.comp.time = 6.125
  f.app.project.renderQueue.rendering = true
  assert.deepEqual(f.capture('currentFrame', { presetPath: null, timeOffset: 1 }), { ok: true, data: { path: f.pngPath } })
  assert.deepEqual(f.frames, [{ comp: f.comp, time: 6.125, path: f.pngPath }])
  assert.equal(f.capture('currentFrame').error.code, 'invalid_render_path')
  f.app.project.activeItem = f.source
  assert.equal(f.capture('currentFrame', { outputPath: 'E:/工作/新图.png' }).error.code, 'missing_comp')
  assert.deepEqual(f.renders, [])
  assert.deepEqual(f.writes, [])
})

test('captures PNGs in an isolated sample with either preset format and cleans up on failure', () => {
  const preset = { version: 1, effects: [{ matchName: 'TEST Color', name: '参考效果' }], transforms: [] }
  for (const [sampleKind, options, time] of [['shape', { preset }, 0.5], ['text', { timeOffset: 1.25 }, 1.25]]) {
    const f = presetPreviewFixture()
    assert.deepEqual(f.capture(sampleKind, options), { ok: true, data: { path: f.pngPath } })
    const [{ comp, time: capturedTime }] = f.frames
    assert.deepEqual([comp.name, comp.width, comp.height, comp.duration, capturedTime], ['_AeLoc_PresetFrame_Tmp', 640, 360, 2, time])
    if (options.preset) assert.equal(f.sampleLayers[0].property('ADBE Effect Parade').property(1).name, '参考效果')
    else assert.equal(f.applied[0].preset, f.presetPath)
    assert.deepEqual(f.renders, [])
    f.assertProjectRestored()
  }
  const f = presetPreviewFixture({ failsCapturing: true })
  assert.equal(f.capture('text').error.code, 'host_error')
  assert.equal(f.files.has(f.pngPath), false)
  assert.equal(f.capture('text', { timeOffset: -1 }).error.code, 'invalid_request')
  assert.equal(f.capture('text', { outputPath: f.outputPath }).error.code, 'invalid_render_path')
  f.assertProjectRestored()
})

test('preset rendering scopes single-frame mode to the two preview operations', () => {
  const f = presetPreviewFixture()
  const calls = []
  f.app.setMultiFrameRenderingConfig = (...args) => calls.push(args)
  assert.equal(f.preview('text').ok, true)
  assert.equal(f.capture('shape').ok, true)
  assert.deepEqual(calls, [[false, 100], [false, 100]])
  f.assertProjectRestored()
})

test('效果目录来自 AE，仅前景添加效果，换图片和背景后仍可重复对比并清理', () => {
  const f = presetPreviewFixture()
  const item = { matchName: 'ADBE Invert', category: 'Channel', displayName: '反转' }
  f.app.effects = [item, item, { ...item, category: '', matchName: 'hidden' },
    { ...item, category: 'Hidden', matchName: 'internal' }, { ...item, matchName: 'Demo incompatible' }]
  assert.deepEqual(f.dispatch('visualEffects', {}).data.map(row => row.match), ['ADBE Invert', 'Demo incompatible'])
  const backgroundPath = 'E:/工作/背景.png'
  f.files.set(backgroundPath, { hasVideo: true })
  for (const [i, samplePath] of ['E:/工作/图片.png', 'E:/工作/图片二.jpg'].entries()) {
    f.files.set(samplePath, { hasVideo: true })
    for (const beforePreset of [true, false]) {
      const options = { sampleKind: 'video', effectMatch: item.matchName, backgroundPath, samplePath,
        beforePreset, outputPath: 'E:/工作/对比' + i + beforePreset + '.png' }
      const result = f.dispatch('capturePresetFrame', options)
      assert.equal(result.ok, true, JSON.stringify(result))
      const [bottom, top] = f.sampleLayers.slice(-2)
      assert.equal(top.source.file.fsName, samplePath)
      assert.equal(bottom.source.file.fsName, backgroundPath)
      assert.equal(bottom.selected, false)
      assert.equal(bottom.property('ADBE Effect Parade').numProperties, 0)
      assert.equal(top.property('ADBE Effect Parade').numProperties, beforePreset ? 0 : 1)
      f.assertProjectRestored()
    }
  }
  for (const effectMatch of ['Demo incompatible', 'absent']) {
    const err = f.dispatch('capturePresetFrame', { sampleKind: 'shape', effectMatch, outputPath: f.pngPath })
    assert.equal(err.error.code, 'effect_unavailable')
    f.assertProjectRestored()
  }
  assert.equal(f.capture('shape', { effectMatch: item.matchName }).error.code, 'invalid_request')
  assert.equal(f.capture('shape', { backgroundPath }).ok, true)
  assert.equal(f.applied.length, 1)
  f.assertProjectRestored()
})

test('本地视频预设用同一时间对照前后，只有后图套用预设，不提交渲染队列', () => {
  const f = presetPreviewFixture()
  const samplePath = 'E:/工作/示例.mp4'
  f.files.set(samplePath, { hasVideo: true })
  for (const beforePreset of [true, false]) {
    const outputPath = beforePreset ? f.pngPath : 'E:/工作/应用后.png'
    const result = f.capture('video', { samplePath, beforePreset, outputPath, timeOffset: 1.25 })
    assert.deepEqual(result, { ok: true, data: { path: outputPath } })
    assert.equal(f.frames.at(-1).time, 1.25)
    assert.equal(f.sampleLayers.at(-1).source.file.fsName, samplePath)
    assert.equal(f.applied.length, beforePreset ? 0 : 1)
    assert.equal(f.renders.length, 0)
    f.assertProjectRestored()
  }
  const invalid = f.capture('video', { samplePath: f.presetPath, outputPath: 'E:/工作/无效.png' })
  assert.equal(invalid.error.code, 'invalid_request')
  f.assertProjectRestored()
})

test('preset PNG waits for asynchronous creation and data, and rejects a stalled writer', () => {
  for (const complete of [true, false]) {
    const f = presetPreviewFixture()
    let elapsed = 0
    f.comp.saveFrameToPng = () => { assert.equal(f.app.undoDepth, 0) }
    f.context.$.sleep = ms => {
      elapsed += ms
      if (elapsed >= 25) f.files.set(f.pngPath, complete && elapsed >= 50 ? pngBytes(400) : Buffer.alloc(0))
    }
    const result = f.capture('currentFrame')
    if (complete) {
      assert.deepEqual(result, { ok: true, data: { path: f.pngPath } })
      assert.equal(elapsed, 50)
    } else {
      assert.equal(result.error.code, 'render_failed')
      assert.equal(f.files.has(f.pngPath), false)
    }
    f.assertProjectRestored()
  }
})

test('preset previews accept AE text and shape layers outside the AVLayer prototype chain', () => {
  for (const kind of ['addText', 'addShape']) {
    const f = presetPreviewFixture()
    const source = f.addLayer(f.comp, { source: null, hasVideo: true,
      copyToComp(sample) { sample.layers[kind]('示例') },
    })
    Object.setPrototypeOf(source, Object.prototype)
    assert.equal(source instanceof f.context.AVLayer, false)
    assert.equal(f.capture('selectedLayer').ok, true)
    assert.equal(f.preview('selectedLayer').ok, true)
    assert.equal(f.applied.length, 2)
    assert.equal(source.selected, true)
    f.assertProjectRestored()
  }
})

test('preset preview reports missing project, parent, sample layer and transform without leaking items', () => {
  const f = presetPreviewFixture()
  const project = f.app.project
  f.app.project = null
  assert.equal(f.preview('text').error.code, 'missing_project')
  assert.equal(f.capture('currentFrame').error.code, 'missing_project')
  f.app.project = project
  const File = f.context.File
  f.context.File = class extends File { get parent() { return null } }
  assert.equal(f.preview('shape').error.code, 'invalid_render_path')
  assert.equal(f.capture('text').error.code, 'invalid_render_path')
  f.context.File = File
  const create = project.items.addComp
  project.items.addComp = (...args) => {
    const comp = create(...args)
    comp.layers.addShape = () => null
    const text = comp.layers.addText('test')
    text.properties['ADBE Transform Group'] = null
    comp.layers.addText = () => text
    return comp
  }
  assert.equal(f.preview('shape').error.code, 'unsupported_layer')
  assert.equal(f.capture('text').error.code, 'unsupported_layer')
  f.assertProjectRestored()
})

test('opens the Windows video picker for a single preset preview clip', () => {
  const path = 'E:/工作/预览.webm'
  const { dispatch } = fixture({ openDialog(title, filter, multiple) {
    assert.equal(title, '选择预览视频')
    assert.equal(multiple, false)
    assert.deepEqual(filter.split(':')[1].split(';'), ['*.mp4', '*.mov', '*.m4v', '*.mxf', '*.avi', '*.mkv',
      '*.webm', '*.mpg', '*.mpeg', '*.mts', '*.m2ts', '*.wmv'])
    return { fsName: path }
  } })
  assert.deepEqual(dispatch('pickFiles', { kind: 'video', multiple: false }), { ok: true, data: { paths: [path] } })
})

test('picks a single background image or video and returns an empty list on cancel', () => {
  const image = 'E:\\工作\\背景.png'
  const video = 'E:\\工作\\背景.webm'
  const selections = [{ fsName: image }, { fsName: video }, null]
  const { dispatch, writes } = fixture({ openDialog(title, filter, multiple) {
    assert.equal(title, '选择背景图片或视频')
    assert.equal(filter, '图片和视频:*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp;*.mp4;*.webm;*.mov;*.m4v')
    assert.equal(multiple, false)
    return selections.shift()
  } })
  const args = { kind: 'backdrop', multiple: false }
  assert.deepEqual(dispatch('pickFiles', args), { ok: true, data: { paths: [image] } })
  assert.deepEqual(dispatch('pickFiles', args), { ok: true, data: { paths: [video] } })
  assert.deepEqual(dispatch('pickFiles', args), { ok: true, data: { paths: [] } })
  assert.deepEqual(writes, [])
})

test('project pickers are single-select and preserve preset multi-select and folder paths', () => {
  const calls = []
  const { dispatch, context } = fixture({ openDialog(title, filter, multiple) {
    calls.push([filter, multiple])
    return [{ fsName: 'D:/模板.aet' }, { fsName: 'D:/动画.ffx' }, null][calls.length - 1]
  } })
  context.Folder = { selectDialog: () => ({ fsName: 'D:/导出' }) }
  const pick = kind => dispatch('pickFiles', { kind, multiple: true })
  assert.deepEqual(pick('aep'), { ok: true, data: { paths: ['D:/模板.aet'] } })
  assert.deepEqual(pick('ffx').data.paths, ['D:/动画.ffx'])
  assert.deepEqual(pick('preset').data.paths, [])
  assert.deepEqual(pick('folder').data.paths, ['D:/导出'])
  assert.deepEqual(calls, [['After Effects:*.aep;*.aet', false], ['After Effects:*.ffx', false], ['After Effects:*.ffx', true]])
})

test('package scan reads current and keyed fonts once per layer across all comps without editing', () => {
  const { app, comp, otherComp, addLayer, dispatch, writes } = fixture()
  otherComp.name = '嵌套片尾'
  app.project.dirty = true
  const lookups = []
  app.fonts.getFontsByPostScriptName = name => {
    lookups.push(name)
    if (name === 'Cloud') return [{ isSubstitute: true, location: 'D:/wrong.ttf' }]
    return [{ familyName: '标题', styleName: '粗', location: 'D:/标题.ttc' }]
  }
  const current = { font: 'Heading-Bold' }
  const keys = [{ font: 'Cloud' }, current, { font: 'Other', fontObject: { location: 'D:/other.otf' } }, current]
  addLayer(comp, { name: '首行' }).properties['ADBE Text Properties'] = group({
    'ADBE Text Document': { value: current, numKeys: keys.length, keyValue: k => keys[k - 1] },
  })
  addLayer(otherComp, { name: '末行' }).properties['ADBE Text Properties'] = group({
    'ADBE Text Document': { value: current, numKeys: 0 },
  })
  const { data, ok } = dispatch('collectProjectPackageData')
  assert.equal(ok, true)
  assert.equal(data.saved, true)
  assert.equal(data.projectPath, app.project.file.fsName)
  assert.equal(data.dirty, true)
  assert.deepEqual(data.compSummary, [comp, otherComp].map(c => ({
    name: c.name, width: 1920, height: 1080, duration: 15, layerCount: 1,
  })))
  assert.deepEqual(lookups, ['Heading-Bold', 'Cloud', 'Other'])
  assert.deepEqual(data.fonts.map(f => f.postScriptName), lookups)
  assert.deepEqual(data.fonts[0], { postScriptName: 'Heading-Bold', family: '标题', style: '粗',
    location: 'D:/标题.ttc', isSubstitute: false, layers: [
      { compName: comp.name, layerName: '首行' }, { compName: otherComp.name, layerName: '末行' },
    ] })
  assert.equal(data.fonts[1].isSubstitute, true)
  assert.equal(data.fonts[1].location, '')
  assert.equal(data.fonts[2].location, 'D:/other.otf')
  assert.deepEqual(data.warnings.map(w => w.code), ['UNSAVED', 'FONT_SUBSTITUTE'])
  assert.deepEqual(writes, [])
})

test('legacy package scan retains font names, reports unreadable keys and distinguishes missing sources from sequences', () => {
  const { app, context, comp, addLayer, projectItems, dispatch } = fixture()
  delete app.fonts
  addLayer(comp).properties['ADBE Text Properties'] = group({ 'ADBE Text Document': {
    value: { font: 'Demo', fontFamily: '演示', fontStyle: '粗体' }, numKeys: 2,
    keyValue(k) { if (k === 1) throw new Error('无法读取'); return { font: 'Last' } },
  } })
  const add = (name, mainSource, footageMissing = false) =>
    projectItems.push(Object.assign(new context.FootageItem(), { name, mainSource, footageMissing }))
  add('序列', { file: { fsName: 'E:/img001.EXR' }, isStill: false })
  add('静帧', { file: { fsName: 'E:/img001.jpg' }, isStill: true })
  add('离线', { missingFootagePath: 'E:/lost.mov', isStill: false }, true)
  add('缺帧', { file: { fsName: 'E:/f001.tif', exists: false }, isStill: false })
  add('无文件', {})
  context.PlaceholderSource = class {}
  add('占位', new context.PlaceholderSource(), true)
  app.project.numItems = projectItems.length
  const { data } = dispatch('collectProjectPackageData')
  assert.equal(data.dirty, null)
  assert.deepEqual(data.fonts.map(f => [f.postScriptName, f.family, f.style]), [['Demo', '演示', '粗体'], ['Last', '', '']])
  assert.match(data.warnings[0].detail, /关键帧 1.*无法读取/)
  assert.deepEqual(data.footage.map(f => [f.path, f.isSequence, f.missing]), [
    ['E:\\素材\\镜头 A.mp4', false, false], ['E:/img001.EXR', true, false], ['E:/img001.jpg', false, false],
    ['E:/lost.mov', false, true], ['E:/f001.tif', true, true],
  ])
})

test('font lookup failures and cloud-only locations keep PostScript names for Windows lookup and surface warnings', () => {
  const { app, comp, addLayer, dispatch } = fixture()
  app.fonts.getFontsByPostScriptName = name => {
    if (name === 'Offline') throw new Error('字体服务离线')
    return [{ familyName: '云字体', styleName: 'Regular', location: 'cloud://example' }]
  }
  addLayer(comp).properties['ADBE Text Properties'] = group({ 'ADBE Text Document': {
    value: { font: 'Offline' }, numKeys: 1, keyValue: () => ({ font: 'Cloud' }),
  } })
  const { data } = dispatch('collectProjectPackageData')
  assert.deepEqual(data.fonts.map(f => [f.postScriptName, f.location]), [['Offline', ''], ['Cloud', '']])
  assert.deepEqual(data.warnings.map(w => w.code), ['FONT_LOOKUP', 'FONT_LOCATION'])
  assert.match(data.warnings[0].detail, /字体服务离线/)
})

test('package scan never invents a path for an unsaved or closed project', () => {
  const { app, dispatch } = fixture()
  app.project.file = null
  const { data } = dispatch('collectProjectPackageData')
  assert.equal(data.saved, false)
  assert.equal(data.projectPath, '')
  assert.match(data.message, /请先在 AE 中保存当前工程文件（Ctrl\+S）后再打包/)
  app.project = null
  assert.equal(dispatch('collectProjectPackageData').error.code, 'no_project')
})

test('effect IDs invalidate on reorder, insert, delete, rename or rebuild and after composition or layer switches', () => {
  const scenarios = {
    reorder: ({ stack }) => { stack.reverse(); stack.forEach((effect, i) => { effect.propertyIndex = i + 1 }) },
    insert: ({ stack }) => { stack.push({ ...stack[0], name: 'Blur C', propertyIndex: 3 }) },
    delete: ({ stack }) => { stack.pop() },
    rename: ({ stack }) => { stack[0].name = 'New Blur A' },
    rebuild: ({ stack }) => { stack[0] = { ...stack[0] } },
    composition: ({ f }) => { f.app.project.activeItem = f.otherComp },
    layers: ({ f, layer }) => { layer.selected = false; f.addLayer(f.comp) },
  }
  for (const [scenario, mutate] of Object.entries(scenarios)) {
    const f = fixture(), layer = f.addLayer(f.comp)
    const stack = ['Blur A', 'Blur B'].map((name, i) => ({ ...group([]), name, propertyIndex: i + 1, matchName: 'ADBE Gaussian Blur 2' }))
    const otherBlur = stack[1]
    layer.properties['ADBE Effect Parade'] = { get numProperties() { return stack.length }, property: i => stack[i - 1] }
    const captured = f.select({ includeParameters: true })
    const old = captured.effects[0]
    assert.notEqual(captured.effects[1].refId, old.refId)
    assert.equal(f.dispatch('locateEffect', { ...old, name: 'Blur B' }).error.code, 'stale_selection')
    mutate({ f, layer, stack })
    const refreshed = f.select({ includeParameters: false })
    assert.notEqual(refreshed.selectionToken, captured.selectionToken, scenario)
    assert.equal(f.dispatch('locateEffect', old).error?.code, 'stale_selection', scenario)
    assert.notEqual(otherBlur.selected, true, scenario)
    if (scenario === 'reorder') {
      const { refId, ...legacy } = old
      assert.equal(f.dispatch('locateEffect', legacy).error.code, 'stale_selection')
      assert.equal(f.dispatch('locateEffect', refreshed.effects[1]).ok, true)
    }
  }
})

test('effect locate refuses a missing reference or name after two identical effects swap', () => {
  const f = fixture(), layer = f.addLayer(f.comp)
  const stack = [1, 2].map(propertyIndex => ({ ...group([]), name: 'Blur', matchName: 'Blur', propertyIndex }))
  layer.properties['ADBE Effect Parade'] = { numProperties: 2, property: i => stack[i - 1] }
  const [old] = f.select({ includeParameters: true }).effects
  stack.reverse().forEach((effect, i) => { effect.propertyIndex = i + 1 })
  const [current] = f.select().effects
  assert.notEqual(current.refId, old.refId)
  for (const field of ['name', 'refId']) {
    const { [field]: dropped, ...incomplete } = current
    for (const target of [incomplete, { ...current, [field]: '  ' }]) {
      assert.equal(f.dispatch('locateEffect', target).error.code, 'stale_selection')
    }
  }
  assert.equal(f.dispatch('locateEffect', old).error.code, 'stale_selection')
  assert.equal(stack[0].selected, undefined)
  assert.equal(f.dispatch('locateEffect', current).ok, true)
})

test('effect parameter locate rejects replacement objects at the same index and path', () => {
  const f = fixture(), layer = f.addLayer(f.comp)
  const parameters = [{ propertyType: 1, propertyIndex: 1, name: 'Amount', matchName: 'Amount' }]
  const effect = { ...group(parameters), propertyIndex: 1, matchName: 'Blur', name: 'Blur' }
  layer.properties['ADBE Effect Parade'] = group([effect])
  const [row] = f.select({ includeParameters: true }).effects
  parameters[0] = { ...parameters[0] }
  assert.equal(f.dispatch('locateEffect', { ...row, parameterPath: [1], parameterMatchName: 'Amount' }).error.code, 'stale_selection')
  assert.equal(parameters[0].selected, undefined)
})

test('scoped tool tokens are independent and reject changed compositions, layers, references and keys before writing', () => {
  const f = fixture(), { comp, otherComp, app, addLayer, dispatch, writes } = f
  const layer = addLayer(comp), sibling = addLayer(comp, { selected: false }), elsewhere = addLayer(otherComp)
  let times = [0, 1, 2]
  const property = expressionProperty({
    selectedKeys: [1, 2], numKeys: 3, keyTime: key => times[key - 1], keyValue: key => key * 10,
    isInterpolationTypeValid: () => true,
    keyInTemporalEase: () => [{ speed: 10, influence: 33 }], keyOutTemporalEase: () => [{ speed: 10, influence: 33 }],
    keyInInterpolationType: () => 2, keyOutInterpolationType: () => 2,
    keyTemporalAutoBezier: () => false, keyTemporalContinuous: () => false,
    setInterpolationTypeAtKey() {}, setTemporalEaseAtKey() {},
  })
  layer.selectedProperties = [property]
  sibling.selectedProperties = [{ ...property }]
  elsewhere.selectedProperties = [{ ...property }]
  const capture = scope => {
    const result = dispatch('toolSelection', { scope })
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.equal(typeof result.data.token, 'string')
    return result.data.token
  }
  const curve = { x1: 0.2, y1: 0, x2: 0.8, y2: 1 }
  const token = capture('curve'), expr = capture('expression')
  assert.equal(capture('curve'), token, 'unchanged background polls must not invalidate the token')
  function rejects() {
    assert.equal(dispatch('applyCurve', { token, curve }).error.code, 'stale_selection')
    assert.equal(dispatch('applyExpression', { token: expr, preset: 'loop' }).error.code, 'stale_selection')
    assert.deepEqual(writes, [])
  }
  app.project.activeItem = otherComp; rejects(); app.project.activeItem = comp
  layer.selected = false; sibling.selected = true; rejects(); layer.selected = true; sibling.selected = false
  // AE ExtendScript returns fresh Property wrapper instances on every query; same live identity must keep token valid
  const freshWrapper = { ...property }
  layer.selectedProperties = [freshWrapper]
  assert.equal(capture('curve'), token, 'fresh ExtendScript Property wrappers for the same live property must keep the token')
  assert.equal(dispatch('applyCurve', { token, curve }).ok, true)
  assert.equal(dispatch('applyExpression', { token: expr, preset: 'loop' }).ok, true)
  writes.length = 0
  // Replacing with a different property or invalidating the live handle must still reject as stale
  layer.selectedProperties = [{ ...property, matchName: 'ADBE Scale' }]; rejects(); layer.selectedProperties = [property]
  freshWrapper.invalid = true; property.invalid = true; layer.selectedProperties = [{ ...property, invalid: false }]; rejects()
  delete freshWrapper.invalid; delete property.invalid; layer.selectedProperties = [property]
  property.selectedKeys = [2, 3]; rejects(); property.selectedKeys = [1, 2]
  times = [0, 1.5, 2]; rejects(); times = [0, 1, 2]
  property.invalid = true; rejects(); delete property.invalid
  assert.equal(dispatch('applyCurve', { token: expr, curve }).error.code, 'stale_selection')
  assert.equal(dispatch('applyCurve', { curve, requireToken: true }).error.code, 'stale_selection')
  assert.equal(dispatch('applyCurve', { token, curve }).ok, true)
  assert.equal(dispatch('applyExpression', { token: expr, preset: 'loop' }).ok, true)
  assert.equal(dispatch('applyCurve', { curve, requireToken: true, applyToCurrent: true }).ok, true)
  f.loadBridge()
  assert.notEqual(capture('curve'), token)
  assert.equal(dispatch('applyCurve', { token, curve }).error.code, 'stale_selection')
})

test('both expression write modes require the displayed token or explicit live selection', () => {
  const { app, addLayer, comp, otherComp, dispatch, writes } = fixture()
  const source = expressionProperty(), live = expressionProperty()
  addLayer(comp).selectedProperties = [source]
  addLayer(otherComp).selectedProperties = [live]
  const { token } = dispatch('toolSelection', { scope: 'expression' }).data
  app.project.activeItem = otherComp
  for (const args of [{ preset: 'loop' }, { preset: 'custom', code: 'value + 1;', replace: true }]) {
    for (const target of [{}, { token, applyToCurrent: true }, { applyToCurrent: 1 }]) {
      assert.equal(dispatch('applyExpression', { ...args, ...target }).error.code, 'stale_selection')
    }
    assert.equal(dispatch('applyExpression', { ...args, applyToCurrent: true }).data.applied, 1)
  }
  assert.equal(source.expression, '')
  assert.equal(live.expression, 'value + 1;')
  assert.equal(writes.length, 4)
})

test('curve token covers the neighboring interval of each selected-key handle', () => {
  for (const [before, after] of [[[0, 2], [0, 1, 2]], [[0, 1, 2], [0, 2]], [[0, 2], [0, 1.5]], [[0, 1, 2], [0.2, 1, 2]]]) {
    const { addLayer, comp, dispatch, writes } = fixture()
    const single = before[1] === after[1] ? [2] : [1]
    let times = before
    const property = expressionProperty({
      selectedKeys: single, get numKeys() { return times.length }, keyTime: key => times[key - 1], keyValue: key => key * 20,
      isInterpolationTypeValid: () => true,
      keyInTemporalEase: () => [{ speed: 10, influence: 33 }], keyOutTemporalEase: () => [{ speed: 10, influence: 33 }],
      keyInInterpolationType: () => 2, keyOutInterpolationType: () => 2,
      keyTemporalAutoBezier: () => false, keyTemporalContinuous: () => false, setTemporalEaseAtKey() {},
    })
    addLayer(comp).selectedProperties = [property]
    const capture = () => dispatch('toolSelection', { scope: 'curve' }).data
    const original = capture(), curve = { x1: 0.2, y1: 0, x2: 0.8, y2: 1 }
    assert.ok(original.curve)
    times = after
    assert.equal(dispatch('applyCurve', { token: original.token, curve }).error.code, 'stale_selection')
    assert.deepEqual(writes, [])
    const updated = capture()
    assert.notEqual(updated.token, original.token)
    const intervals = times => single[0] === 1
      ? ['out', 1, 2, times[0], times[1]]
      : ['out', 2, 3, times[1], times[2], 'in', 1, 2, times[0], times[1]]
    assert.deepEqual(original.properties[0].intervals, intervals(before))
    assert.deepEqual(updated.properties[0].intervals, intervals(after))
    assert.equal(dispatch('applyCurve', { token: updated.token, curve }).data.applied, 1)
  }
})

test('reloading the host bridge cannot reuse old effect IDs', () => {
  const f = fixture(), layer = f.addLayer(f.comp)
  layer.properties['ADBE Effect Parade'] = group([{ ...group([]), propertyIndex: 1, matchName: 'Blur', name: 'Blur' }])
  const before = f.select({ includeParameters: true })
  assert.equal(f.select({ includeParameters: true }).selectionToken, before.selectionToken)
  f.loadBridge()
  const after = f.select({ includeParameters: true })
  assert.equal(after.project.sessionId, before.project.sessionId)
  assert.notEqual(after.effects[0].refId, before.effects[0].refId)
  assert.equal(f.dispatch('locateEffect', before.effects[0]).error.code, 'stale_selection')
});

test('preset containers come from AE settings when the initial output file is null', () => {
  for (const [format, suffix] of [['QuickTime', '.mov'], ['H.264', '.mp4'], ['AVI', '.avi'], ['MXF OP1a', '.mxf']]) {
    const f = presetPreviewFixture()
    const { items } = f.app.project.renderQueue
    const add = items.add
    items.add = comp => {
      const item = add(comp)
      item.output.file = null
      item.output.getSettings = () => ({ 格式: format, 视频输出: '开启' })
      item.output.templates = null
      return item
    }
    const path = f.outputPath.replace(/\.avi$/, suffix)
    assert.deepEqual(f.preview('text'), { ok: true, data: { path, duration: 2, frameRate: 24 } })
    assert.equal(f.renders[0].file, path)
    f.assertProjectRestored()
  }
  // V8 parses these chains differently from ExtendScript. Guard the two container decisions.
  const decisions = script.slice(script.indexOf('function videoOutputSuffix'), script.indexOf('function renderCompositionRange'))
  assert.doesNotMatch(decisions, /var suffix\s*=[^;]*\?\s*[^;]*:\s*[^;]*\?\s*[^;]*;/)
})

test('preset template probes reacquire invalidated handles and skip non-video and broken entries', () => {
  const f = presetPreviewFixture()
  const { items } = f.app.project.renderQueue
  const add = items.add, applied = []
  items.add = comp => {
    const item = add(comp)
    function create(format) {
      const output = {
        templates: [null, '', '  ', '_HIDDEN XYZ', 'AVI DV PAL 48kHz', '损坏', 'PNG 序列', '高品质', '无损'],
        file: null,
        getSettings: () => ({ 格式: format, 视频输出: '开' }),
        applyTemplate(name) {
          applied.push(name)
          if (name === '损坏') throw new Error('损坏的模板')
          item.output = create({ 'PNG 序列': 'PNG 序列', '高品质': 'QuickTime', '无损': 'AVI' }[name])
          Object.defineProperty(output, 'file', { get() { throw new Error('expired module') } })
          output.getSettings = () => { throw new Error('expired module') }
        },
      }
      return output
    }
    item.output = create('PNG 序列')
    item.outputModule = () => item.output
    return item
  }
  assert.equal(f.preview('shape').data.path, f.outputPath)
  assert.deepEqual(applied, ['损坏', 'PNG 序列', '高品质', '无损', '无损'])
  assert.match(f.diagnostics.join(' '), /损坏的模板/)
  f.assertProjectRestored()
})

test('missing probe module keeps a usable default, missing render module or rejected path stops rendering', () => {
  for (const missing of ['probe', 'output', 'file']) {
    const f = presetPreviewFixture({ templates: { 无损: { Format: 'AVI', extension: '.avi' } } })
    const { items } = f.app.project.renderQueue
    const add = items.add
    let count = 0
    items.add = comp => {
      const item = add(comp)
      count++
      if (missing === 'output' || (missing === 'probe' && count === 2)) item.outputModule = () => null
      if (missing === 'file') Object.defineProperty(item.output, 'file', { get: () => null, set() {} })
      return item
    }
    const result = f.preview('text')
    if (missing === 'probe') assert.equal(result.data.path, 'E:/工作/临时.mov')
    else {
      assert.equal(result.error.code, missing === 'file' ? 'invalid_render_path' : 'render_template')
      assert.equal(f.renders.length, 0)
    }
    f.assertProjectRestored()
  }
})

test('preset preview probes PNG and video-disabled templates without corrupting the default QuickTime fallback', () => {
  const f = presetPreviewFixture({ templates: {
    'Disabled AVI': { Format: 'AVI', extension: '.avi', 'Video Output': 'false' },
    'PNG sequence': { Format: 'PNG Sequence', extension: '.png', Channels: 'RGB + Alpha' },
  } })
  const output = 'E:/工作/临时.mov'
  assert.deepEqual(f.preview('text'), { ok: true, data: { path: output, duration: 2, frameRate: 24 } })
  assert.deepEqual(f.renders.map(row => [row.file, row.settings.Format, row.settings['Video Output']]), [[output, 'QuickTime', 'true']])
  f.assertProjectRestored()
})

test('preset preview supports localized Chinese AE output module keys, H.264 MP4, and Video for Windows', () => {
  const f1 = presetPreviewFixture({ templates: {
    '仅音频': { Format: undefined, 'Video Output': undefined, '格式': 'WAV', '视频输出': '关', extension: '.wav' },
    'H.264 匹配渲染设置': { Format: undefined, 'Video Output': undefined, '格式': 'H.264', '视频输出': '开', extension: '.mp4' },
  } })
  const mp4 = 'E:/工作/临时.mp4'
  // Override default template to PNG sequence so probing must choose the Chinese H.264 template
  f1.app.project.renderQueue.items.add = (() => {
    const orig = f1.app.project.renderQueue.items.add
    return function (comp) {
      const item = orig.call(this, comp)
      item.outputModule(1).applyTemplate('仅音频')
      return item
    }
  })()
  assert.deepEqual(f1.preview('text'), { ok: true, data: { path: mp4, duration: 2, frameRate: 24 } })
  f1.assertProjectRestored()

  const f2 = presetPreviewFixture({ templates: {
    '无损 AVI': { Format: 'Video for Windows', 'Video Output': '开', extension: '.avi' },
  } })
  assert.deepEqual(f2.preview('shape'), { ok: true, data: { path: f2.outputPath, duration: 2, frameRate: 24 } })
  f2.assertProjectRestored()
})

test('preset preview ignores _HIDDEN and broken templates whose getSettings returns null or throws', () => {
  const f = presetPreviewFixture({ templates: {
    '_HIDDEN X-Factor 16 Premul': { Format: 'AVI', extension: '.avi' },
    'NullSettings': { Format: 'AVI', extension: '.avi' },
    'ThrowsSettings': { Format: 'AVI', extension: '.avi' },
    'H.264 匹配渲染设置': { Format: undefined, 'Video Output': undefined, '格式': 'H.264', '视频输出': '开', extension: '.mp4' },
  } })
  const origAdd = f.app.project.renderQueue.items.add
  f.app.project.renderQueue.items.add = function (comp) {
    const item = origAdd.call(this, comp)
    const mod = item.outputModule(1)
    let activeTpl = null
    const origApply = mod.applyTemplate.bind(mod)
    const origGet = mod.getSettings.bind(mod)
    mod.applyTemplate = name => {
      activeTpl = name
      if (name === '_HIDDEN X-Factor 16 Premul') throw new Error('must skip _HIDDEN templates')
      return origApply(name)
    }
    mod.getSettings = fmt => {
      if (activeTpl === 'NullSettings') return null
      if (activeTpl === 'ThrowsSettings') throw new Error('broken template')
      return origGet(fmt)
    }
    return item
  }
  const result = f.preview('text')
  assert.deepEqual(result, { ok: true, data: { path: 'E:/工作/临时.mov', duration: 2, frameRate: 24 } })
  f.assertProjectRestored()
})

test('still image matte sequence handles AE 25fps multi-frame output and cleans up duplicate frames', () => {
  const { app, comp, otherComp, addLayer, select, dispatch, files, layers } = fixture()
  const target = addLayer(comp, { inPoint: 0, outPoint: 10, startTime: 0 })
  target.source.mainSource.isStill = true
  target.property('ADBE Transform Group').property('ADBE Scale').value = [80, 80]
  comp.duplicate = function () {
    const copy = addLayer(otherComp, { selected: true })
    otherComp.remove = () => layers.splice(layers.indexOf(copy), 1)
    return otherComp
  }

  let mode = 'two-with-blank-first'
  const queued = []
  app.project.renderQueue = {
    rendering: false,
    get numItems() { return queued.length },
    item: index => queued[index - 1],
    items: {
      add(item) {
        let applied = ''
        const output = {
          templates: ['_HIDDEN TIFF Alpha', '带有 Alpha 的 TIFF 序列 ', '使用 Alpha 无损耗'],
          file: { name: 'default.avi' },
          applyTemplate(name) {
            applied = name
            this.file = { name: name.includes('TIFF') ? 'default_[#####].tif' : 'default.avi' }
          },
          getSettings() {
            return { Format: 'TIFF 序列', '通道': 'RGB + Alpha', '颜色': '预乘(遮罩)' }
          },
        }
        const entry = { item, output, outputModule: () => output, remove: () => queued.splice(queued.indexOf(entry), 1) }
        queued.push(entry)
        return entry
      },
    },
    render() {
      assert.equal(app.undoDepth, 0)
      const entry = queued.at(-1), { output } = entry
      assert.equal(output.file.name.includes('-still-[#####].tif'), true, output.file.fsName)
      const base = output.file.fsName.replace('[#####].tif', '')
      if (mode === 'two-with-blank-first') {
        files.set(base + '00000.tif', { length: 512 })
        files.set(base + '00001.tif', { length: 180000 })
      } else if (mode === 'two-identical') {
        files.set(base + '00000.tif', { length: 180000 })
        files.set(base + '00001.tif', { length: 180000 })
      } else if (mode === 'too-many') {
        for (let i = 0; i < 6; i++) files.set(base + '0000' + i + '.tif', { length: 1000 })
      }
      entry.status = 1
    },
  }

  const r1 = dispatch('prepareMedia', {
    selection: select(), kinds: ['image'], matteStill: 'subject',
    outputs: [{ layerId: target.id, path: 'E:/工作/r1/input-1.avi' }],
  })
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.data.selection.layers[0].matteStillFrame, true)
  assert.equal(r1.data.selection.layers[0].mattePremultiplied, true)
  assert.equal(r1.data.inputs[0].path, 'E:/工作/r1/input-1-still-00001.tif')
  assert.equal(files.has('E:/工作/r1/input-1-still-00000.tif'), false)
  assert.equal(files.has('E:/工作/r1/input-1-still-00001.tif'), true)

  mode = 'two-identical'
  const r2 = dispatch('prepareMedia', {
    selection: select(), kinds: ['image'], matteStill: 'subject',
    outputs: [{ layerId: target.id, path: 'E:/工作/r2/input-1.avi' }],
  })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(r2.data.inputs[0].path, 'E:/工作/r2/input-1-still-00000.tif')
  assert.equal(files.has('E:/工作/r2/input-1-still-00001.tif'), false)

  mode = 'too-many'
  const r3 = dispatch('prepareMedia', {
    selection: select(), kinds: ['image'], matteStill: 'subject',
    outputs: [{ layerId: target.id, path: 'E:/工作/r3/input-1.avi' }],
  })
  assert.equal(r3.ok, false)
  assert.equal(r3.error.code, 'render_failed')
  assert.equal(Array.from(files.keys()).filter(k => k.includes('/r3/')).length, 0)

  // 无匹配预期前缀的文件时（仅存在无关图片），失败清理不抛出未定义函数异常且保留无关图片
  mode = 'wrong-prefix'
  files.set('E:/工作/r4/unrelated-user.png', { length: 4096 })
  const r4 = dispatch('prepareMedia', {
    selection: select(), kinds: ['image'], matteStill: 'subject',
    outputs: [{ layerId: target.id, path: 'E:/工作/r4/input-1.avi' }],
  })
  assert.equal(r4.ok, false)
  assert.equal(r4.error.code, 'render_failed')
  assert.doesNotMatch(r4.error.message, /newStillImages|ReferenceError/i)
  assert.equal(files.has('E:/工作/r4/unrelated-user.png'), true)
})

function scriptHost() {
  const env = fixture()
  const { app, context, files, dispatch } = env
  app.project.activeItem = null
  context.Folder = {
    appPackage: { fsName: 'E:/AE 2025/Support Files' }, userData: { fsName: 'C:/Roaming' },
    myDocuments: { fsName: 'D:/Documents' },
  }
  const calls = []
  class Entry {
    constructor(path) { this.fsName = path }
    get parent() { return new Entry(this.fsName.slice(0, this.fsName.lastIndexOf('/'))) }
    get exists() { return files.has(this.fsName) }
    get alias() { return this.fsName.endsWith('/linked') }
  }
  context.File = Entry
  context.$.evalFile = file => calls.push(['eval', file.fsName])
  app.executeCommand = id => calls.push(['menu', id])
  const dirs = dispatch('scriptDirectories').data
  const run = (path, menuUnique = true) => {
    files.set(path, 'jsx')
    return dispatch('runScript', { path, menuUnique })
  }
  return { ...env, dirs, run, calls }
}

test('script directories and effect IDs follow the current AE without an active composition', () => {
  const { dirs, app, dispatch } = scriptHost()
  assert.equal(dirs.install, 'E:/AE 2025/Support Files/Scripts')
  assert.equal(dirs.panels, 'C:/Roaming/Adobe/After Effects/25.5/ScriptUI Panels')
  assert.deepEqual(dirs.user, ['C:/Roaming/Adobe/After Effects/25.5/Scripts', 'D:/Documents/Adobe/After Effects/Scripts',
    'D:/Documents/Adobe/After Effects/25.5/Scripts', 'D:/Documents/Adobe/After Effects 2025/Scripts'])
  app.effects = [{ matchName: 'Glow', displayName: 'Glow', category: 'Stylize' }, { matchName: 'hidden' }]
  assert.deepEqual(dispatch('quickEffectIds').data, ['Glow'])
  app.version = '18.2.0x1'
  assert.match(dispatch('scriptDirectories').data.user[3], /2021\/Scripts$/)
})

test('ScriptUI requires a unique exact filename, never a bare menu name, and logs direct execution', () => {
  const { app, dirs, run, calls, diagnostics } = scriptHost()
  const names = []
  const path = dirs.install + '/ScriptUI Panels/工具.jsxbin'
  app.findMenuCommandId = name => { names.push(name); return name === '工具' ? 99 : 0 }
  assert.match(run(path).data.fallbackReason, /完整文件名/)
  assert.deepEqual(names, ['工具.jsxbin'])
  app.findMenuCommandId = name => name === '工具.jsxbin' ? 42 : 0
  assert.equal(run(path).data.opened, 'menu')
  app.findMenuCommandId = () => 0
  assert.equal(run(path).data.fallback, true)
  assert.match(diagnostics[0], /窗口菜单/)
  assert.deepEqual(calls, [['eval', path], ['menu', 42], ['eval', path]])
  app.findMenuCommandId = () => 42
  app.executeCommand = () => { throw new Error('菜单失败') }
  assert.match(run(path).error.message, /菜单失败/)
  assert.equal(calls.length, 3)
})

test('ordinary scripts execute once and path checks reject traversal, aliases, startup folders and other versions', () => {
  const { context, run, dispatch, dirs, calls } = scriptHost()
  const path = dirs.user[0] + '/测试.JSX'
  assert.equal(run(path).data.opened, 'file')
  assert.deepEqual(calls, [['eval', path]])
  for (const name of ['../a.jsx', 'Startup/a.jsx', 'shutdown/a.jsxbin', 'a/../../b.jsx', 'linked/a.jsx',
    'a/b/c/d/x.jsx', 'a.jsx.txt', 'a.jsx:b.jsx', 'a/.. /x.jsx']) {
    assert.equal(run(dirs.install + '/' + name).error.code, 'invalid_script', name)
  }
  for (const file of [dirs.install + '2/a.jsx', dirs.user[0].replace('25.5', '24.1') + '/x.jsx', 'C:/outside.jsx']) {
    assert.equal(run(file).error.code, 'invalid_script', file)
  }
  assert.equal(dispatch('runScript', { path: dirs.install + '/gone.jsx' }).error.code, 'file_missing')
  assert.equal(calls.length, 1)
  context.$.evalFile = () => { throw new Error('脚本错误') }
  assert.match(run(path).error.message, /测试.JSX.*脚本错误/)
})

test('ambiguous and unverified ScriptUI names bypass even an exact menu hit', () => {
  const { app, run, dirs, dispatch, calls } = scriptHost()
  const path = dirs.panels + '/Save.jsx'
  app.findMenuCommandId = () => assert.fail('must not query a global command')
  assert.match(run(path, false).data.fallbackReason, /同名/)
  assert.match(dispatch('runScript', { path }).data.fallbackReason, /唯一性/)
  assert.deepEqual(calls, [['eval', path], ['eval', path]])
})

test('queue isolation rolls back on exceptions and ignored writes, and reports every failed restore with the render error', () => {
  for (const mode of ['throw', 'ignored', 'restore']) {
    const f = quickRenderFixture({})
    const queue = f.app.project.renderQueue
    let renders = 0
    queue.render = () => {
      assert.equal(f.app.undoDepth, 0)
      renders++
      throw new Error('encoder stopped')
    }
    for (let index = 1; index <= 2; index++) {
      let enabled = true
      Object.defineProperty(queue.item(index), 'render', {
        get: () => enabled,
        set(value) {
          if (!value && index === 2 && mode !== 'restore') {
            if (mode === 'throw') throw new Error('locked')
            return
          }
          if (value && mode === 'restore') throw new Error('restore-' + index)
          enabled = value
        },
      })
    }
    const { error } = f.dispatch('renderCompositionRange', {
      selection: f.select(), scope: 'workArea', withAlpha: false, outputPath: 'E:/工作/队列.mov',
    })
    assert.equal(queue.numItems, 3)
    if (mode === 'restore') {
      assert.equal(renders, 1)
      assert.match(error.message, /encoder stopped.*restore-1.*restore-2/)
      assert.match(f.diagnostics.at(-1), /restore-1.*restore-2/)
    } else {
      assert.equal(renders, 0)
      assert.match(error.message, /停用.*2/)
      assert.equal(queue.item(1).render, true)
      assert.equal(queue.item(2).render, true)
    }
  }
})

test('PNG waits for signature and complete IEND after nonempty partial writes', () => {
  const f = presetPreviewFixture()
  const bytes = pngBytes(400)
  bytes[0] = 0
  f.comp.saveFrameToPng = () => {
    assert.equal(f.app.undoDepth, 0)
    f.files.set(f.pngPath, bytes)
  }
  let ticks = 0
  f.context.$.sleep = () => {
    ticks++
    bytes[0] = 0x89
    bytes[399] = ticks === 2 ? 0x82 : 0
  }
  assert.equal(f.capture('currentFrame').ok, true)
  assert.equal(ticks, 2)
})

test('package scan retains inactive and active proxies plus distinct faces sharing a PostScript name', () => {
  const f = fixture()
  f.source.proxySource = { file: { fsName: 'E:/proxy.mov', exists: true } }
  f.source.useProxy = false
  f.comp.proxySource = { file: { fsName: 'E:/proxy001.png', exists: true }, isStill: false }
  f.comp.useProxy = true
  const faces = [['A', 'Bold', 'D:/a.ttf'], ['A', 'Bold', 'D:/b.ttf'], ['B', 'Bold', 'D:/a.ttf'], ['A', 'Light', 'D:/a.ttf']]
    .map(([familyName, styleName, location]) => ({ font: 'Same', fontObject: { familyName, styleName, location } }))
  f.addLayer(f.comp).properties['ADBE Text Properties'] = group({
    'ADBE Text Document': { value: faces[0], numKeys: faces.length, keyValue: i => faces[i - 1] },
  })
  const { data } = f.dispatch('collectProjectPackageData')
  assert.equal(data.dirty, null)
  assert.equal(data.fonts.length, 4)
  assert.deepEqual(data.footage.filter(row => row.isProxy).map(row => [row.path, row.useProxy, row.isSequence]),
    [['E:/proxy001.png', true, true], ['E:/proxy.mov', false, false]])
})

test('a later queue change aborts before render and a failed restoration after success is reported', () => {
  for (const phase of ['setup', 'restore']) {
    const f = quickRenderFixture({})
    const queue = f.app.project.renderQueue
    if (phase === 'setup') {
      const add = queue.items.add
      queue.items.add = comp => {
        queue.item(1).render = true
        return add(comp)
      }
    } else {
      let enabled = true
      Object.defineProperty(queue.item(1), 'render', {
        get: () => enabled,
        set(value) { if (!value) enabled = false },
      })
    }
    const result = f.dispatch('renderCompositionRange', {
      selection: f.select(), scope: 'workArea', withAlpha: false, outputPath: 'E:/工作/复核.mov',
    })
    assert.equal(result.error.code, 'render_failed')
    assert.equal(f.renders.length, phase === 'setup' ? 0 : 1)
    assert.match(result.error.message, phase === 'setup' ? /未停用/ : /恢复.*未生效/)
  }
})

test('trimmed audio overlay scopes muting per layer and protects non-overlapped audio on partial work areas', () => {
  const { comp, addLayer, select, dispatch, files, layers } = fixture()
  const makeAudioLevelsProp = () => {
    const keys = []
    let value = [0, 0]
    return {
      get value() { return value },
      get numKeys() { return keys.length },
      expressionEnabled: false,
      setValue(v) { value = v },
      setValueAtTime(t, v) { keys.push([t, v]) },
      removeKey(idx) { keys.splice(idx - 1, 1) },
      _keys: keys,
    }
  }
  // 图层 1：局部工作区去重（原层 0~10s，仅处理 2~6s 缩短为 3s）；图层 2：整层未去重（保留原层音频、关闭叠加层音频）
  const layer1 = addLayer(comp, { name: 'trimmed-target', inPoint: 0, outPoint: 10 })
  layer1.hasAudio = true
  layer1.audioEnabled = true
  const levels1 = makeAudioLevelsProp()
  layer1.properties['ADBE Audio Group'] = group({ 'ADBE Audio Levels': levels1 })

  const layer2 = addLayer(comp, { name: 'untouched', inPoint: 0, outPoint: 10 })
  layer2.hasAudio = true
  layer2.audioEnabled = true
  comp.workAreaStart = 2
  comp.workAreaDuration = 4
  layer1.selected = true
  layer2.selected = true

  const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
  assert.equal(prepared.ok, true, JSON.stringify(prepared))
  const origAdd = comp.layers.add
  comp.layers.add = src => {
    const created = origAdd(src)
    created.hasAudio = Boolean(src && src.hasAudio)
    created.audioEnabled = Boolean(src && src.hasAudio)
    return created
  }
  const out1 = 'E:/工作/trimmed-1.mp4'
  const out2 = 'E:/工作/normal-2.mp4'
  files.set(out1, { duration: 3, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })
  files.set(out2, { duration: 4, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })

  const applied = dispatch('applyMediaOutputs', {
    selection: prepared.data.selection,
    preserveSourceAudio: true,
    trimmedAudioLayerIds: [layer1.id],
    results: [
      { layerId: layer1.id, artifacts: [{ path: out1, start: 2, duration: 3, mediaType: 'video' }] },
      { layerId: layer2.id, artifacts: [{ path: out2, start: 2, duration: 4, mediaType: 'video' }] },
    ],
  })
  assert.equal(applied.ok, true, JSON.stringify(applied))
  // 局部工作区去重：不得关闭原层整条 audioEnabled，仅对重叠区间写入静音关键帧；未去重图层 2 保持原层音频开启并关闭叠加层音频
  assert.equal(layer1.audioEnabled, true)
  assert.equal(levels1.numKeys, 4)
  assert.deepEqual([levels1._keys[1][0], Array.from(levels1._keys[1][1])], [2, [-192, -192]])
  assert.deepEqual([levels1._keys[2][0], Array.from(levels1._keys[2][1])], [5, [-192, -192]])
  assert.equal(layer2.audioEnabled, true)
  const overlays = layers.filter(item => item !== layer1 && item !== layer2)
  const overlay1 = overlays.find(item => item.source.file.fsName === out1)
  const overlay2 = overlays.find(item => item.source.file.fsName === out2)
  assert.equal(overlay1.audioEnabled, true)
  assert.equal(overlay2.audioEnabled, false)
})

test('partial trimmed audio overlay prevents double audio on animated/expression levels, preserves muted targets, and rolls back partial keyframe failures', () => {
  const makeLevels = ({ keys = [], expressionEnabled = false, failOnWrite = 0 } = {}) => {
    const list = keys.slice()
    let value = [0, 0]
    let writes = 0
    return {
      get value() { return value },
      get numKeys() { return list.length },
      keyTime(idx) { return list[idx - 1][0] },
      keyValue(idx) { return list[idx - 1][1] },
      keyInTemporalEase: () => [{ speed: 0, influence: 33 }],
      keyOutTemporalEase: () => [{ speed: 0, influence: 33 }],
      keyInInterpolationType: () => 1,
      keyOutInterpolationType: () => 1,
      expressionEnabled,
      setValue(v) { value = v },
      setValueAtTime(t, v) {
        writes++
        if (failOnWrite && writes === failOnWrite) throw new Error('simulated AE keyframe failure')
        list.push([t, v])
      },
      removeKey(idx) { list.splice(idx - 1, 1) },
      _keys: list,
    }
  }

  // 1) 原层含音频关键帧、原层含音频表达式、原层本身静音：均应静音叠加层且不破坏原层音频状态，前两者返回告警
  {
    const { comp, addLayer, select, dispatch, files, layers } = fixture()
    const keyLayer = addLayer(comp, { name: 'keyed-audio', inPoint: 0, outPoint: 10 })
    keyLayer.hasAudio = true
    keyLayer.audioEnabled = true
    const keyedLevels = makeLevels({ keys: [[1, [0, 0]], [8, [-6, -6]]] })
    keyLayer.properties['ADBE Audio Group'] = group({ 'ADBE Audio Levels': keyedLevels })

    const exprLayer = addLayer(comp, { name: 'expr-audio', inPoint: 0, outPoint: 10 })
    exprLayer.hasAudio = true
    exprLayer.audioEnabled = true
    const exprLevels = makeLevels({ expressionEnabled: true })
    exprLayer.properties['ADBE Audio Group'] = group({ 'ADBE Audio Levels': exprLevels })

    const mutedLayer = addLayer(comp, { name: 'muted-source', inPoint: 0, outPoint: 10 })
    mutedLayer.hasAudio = true
    mutedLayer.audioEnabled = false

    comp.workAreaStart = 2
    comp.workAreaDuration = 4
    keyLayer.selected = exprLayer.selected = mutedLayer.selected = true
    const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
    assert.equal(prepared.ok, true, JSON.stringify(prepared))

    const origAdd = comp.layers.add
    comp.layers.add = src => {
      const created = origAdd(src)
      created.hasAudio = Boolean(src && src.hasAudio)
      created.audioEnabled = Boolean(src && src.hasAudio)
      return created
    }
    const outKey = 'E:/工作/keyed-out.mp4'
    const outExpr = 'E:/工作/expr-out.mp4'
    const outMuted = 'E:/工作/muted-out.mp4'
    for (const p of [outKey, outExpr, outMuted]) {
      files.set(p, { duration: 3, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })
    }

    const applied = dispatch('applyMediaOutputs', {
      selection: prepared.data.selection,
      preserveSourceAudio: true,
      trimmedAudioLayerIds: [keyLayer.id, exprLayer.id, mutedLayer.id],
      results: [
        { layerId: keyLayer.id, artifacts: [{ path: outKey, start: 2, duration: 3, mediaType: 'video' }] },
        { layerId: exprLayer.id, artifacts: [{ path: outExpr, start: 2, duration: 3, mediaType: 'video' }] },
        { layerId: mutedLayer.id, artifacts: [{ path: outMuted, start: 2, duration: 3, mediaType: 'video' }] },
      ],
    })
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(keyLayer.audioEnabled, true)
    assert.equal(keyedLevels.numKeys, 2)
    assert.equal(exprLayer.audioEnabled, true)
    assert.equal(exprLevels.numKeys, 0)
    assert.equal(mutedLayer.audioEnabled, false)
    const overlays = layers.filter(item => item !== keyLayer && item !== exprLayer && item !== mutedLayer)
    for (const ov of overlays) assert.equal(ov.audioEnabled, false, `${ov.source.file.fsName} 叠加层应静音防双轨齐响或误出声`)
    const audioWarnings = (applied.data.warnings || []).filter(msg => /原音频含关键帧或表达式/.test(msg))
    const partialVideoWarnings = (applied.data.warnings || []).filter(msg => /局部工作区去重/.test(msg))
    assert.equal(audioWarnings.length, 2, JSON.stringify(applied.data))
    assert.equal(partialVideoWarnings.length, 3, JSON.stringify(applied.data))
    assert.equal(applied.data.warnings.length, 5, JSON.stringify(applied.data))
  }

  // 2) muteOverlayRangeOnTarget 第 3 次 setValueAtTime 抛错时，事务回滚须彻底清除第 1~2 次残留关键帧并恢复原值
  {
    const { comp, addLayer, select, dispatch, files } = fixture()
    const target = addLayer(comp, { name: 'fail-midway', inPoint: 0, outPoint: 10 })
    target.hasAudio = true
    target.audioEnabled = true
    const levels = makeLevels({ failOnWrite: 3 })
    levels.setValue([-3, -3])
    target.properties['ADBE Audio Group'] = group({ 'ADBE Audio Levels': levels })

    comp.workAreaStart = 2
    comp.workAreaDuration = 4
    target.selected = true
    const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
    assert.equal(prepared.ok, true)

    const origAdd = comp.layers.add
    comp.layers.add = src => {
      const created = origAdd(src)
      created.hasAudio = Boolean(src && src.hasAudio)
      created.audioEnabled = Boolean(src && src.hasAudio)
      return created
    }
    const outPath = 'E:/工作/fail-midway.mp4'
    files.set(outPath, { duration: 3, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })

    const applied = dispatch('applyMediaOutputs', {
      selection: prepared.data.selection,
      preserveSourceAudio: true,
      trimmedAudioLayerIds: [target.id],
      results: [{ layerId: target.id, artifacts: [{ path: outPath, start: 2, duration: 3, mediaType: 'video' }] }],
    })
    assert.equal(applied.ok, false)
    assert.equal(levels.numKeys, 0, '回滚后不得残留第 1~2 次写入的关键帧')
    assert.deepEqual(Array.from(levels.value), [-3, -3], '回滚后应恢复原始电平值')
  }
})

test('full-layer shortened deduplication hides source video layer with warning and restores visibility on rollback', () => {
  // 1) 整层去重缩短时长叠加：原层视频隐藏且音频关闭，防止增强层结束后露出静音原片尾部，并返回明确告警
  {
    const { comp, addLayer, select, dispatch, files, layers } = fixture()
    const layer = addLayer(comp, { name: 'anime-clip', startTime: 0, inPoint: 0, outPoint: 10 })
    layer.hasAudio = true
    layer.audioEnabled = true
    layer.enabled = true
    comp.workAreaStart = 0
    comp.workAreaDuration = 10
    layer.selected = true
    const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
    assert.equal(prepared.ok, true, JSON.stringify(prepared))
    const origAdd = comp.layers.add
    comp.layers.add = src => {
      const created = origAdd(src)
      created.hasAudio = Boolean(src && src.hasAudio)
      created.audioEnabled = Boolean(src && src.hasAudio)
      return created
    }
    const outPath = 'E:/工作/shortened-full.mp4'
    files.set(outPath, { duration: 6, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })

    const applied = dispatch('applyMediaOutputs', {
      selection: prepared.data.selection,
      preserveSourceAudio: true,
      trimmedAudioLayerIds: [layer.id],
      trimmedVideoLayerIds: [layer.id],
      results: [{ layerId: layer.id, artifacts: [{ path: outPath, start: 0, duration: 6, mediaType: 'video' }] }],
    })
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(layer.enabled, false, '整层缩短去重叠加后原层视频须隐藏，防止结尾重新露出原片尾部')
    assert.equal(layer.audioEnabled, false, '整层去重叠加后原层音频须关闭')
    assert.ok(Array.isArray(applied.data.warnings) && applied.data.warnings.length === 1)
    assert.match(applied.data.warnings[0], /隐藏原层视频/)
    const overlay = layers.find(item => item !== layer)
    assert.equal(overlay.outPoint, 6)
    assert.equal(overlay.audioEnabled, true)
  }

  // 2) 同批第二层失败触发回滚时，已隐藏的第一层原层视频与音频均完整恢复为启用状态
  {
    const { comp, addLayer, select, dispatch, files } = fixture()
    const layer1 = addLayer(comp, { name: 'first-ok', startTime: 0, inPoint: 0, outPoint: 10 })
    const layer2 = addLayer(comp, { name: 'second-fail', startTime: 0, inPoint: 0, outPoint: 10 })
    layer1.hasAudio = layer2.hasAudio = true
    layer1.audioEnabled = layer2.audioEnabled = true
    layer1.enabled = layer2.enabled = true
    comp.workAreaStart = 0
    comp.workAreaDuration = 10
    layer1.selected = layer2.selected = true
    const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
    assert.equal(prepared.ok, true)
    const origAdd = comp.layers.add
    let calls = 0
    comp.layers.add = src => {
      calls++
      if (calls === 2) throw new Error('simulated second layer add failure')
      const created = origAdd(src)
      created.hasAudio = Boolean(src && src.hasAudio)
      created.audioEnabled = Boolean(src && src.hasAudio)
      return created
    }
    const out1 = 'E:/工作/first-short.mp4'
    const out2 = 'E:/工作/second-short.mp4'
    files.set(out1, { duration: 6, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })
    files.set(out2, { duration: 6, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })

    const applied = dispatch('applyMediaOutputs', {
      selection: prepared.data.selection,
      preserveSourceAudio: true,
      trimmedAudioLayerIds: [layer1.id, layer2.id],
      trimmedVideoLayerIds: [layer1.id, layer2.id],
      results: [
        { layerId: layer1.id, artifacts: [{ path: out1, start: 0, duration: 6, mediaType: 'video' }] },
        { layerId: layer2.id, artifacts: [{ path: out2, start: 0, duration: 6, mediaType: 'video' }] },
      ],
    })
    assert.equal(applied.ok, false)
    assert.equal(layer1.enabled, true, '事务回滚后第一层原视频可见性必须恢复')
    assert.equal(layer1.audioEnabled, true, '事务回滚后第一层原音频状态必须恢复')
  }

  // 3) 局部工作区去重缩短时长叠加：原层保持可见以保护工作区外画面，同时返回明确衔接提示
  {
    const { comp, addLayer, select, dispatch, files } = fixture()
    const layer = addLayer(comp, { name: 'partial-clip', startTime: 0, inPoint: 0, outPoint: 10 })
    layer.hasAudio = true
    layer.audioEnabled = true
    layer.enabled = true
    comp.workAreaStart = 2
    comp.workAreaDuration = 6
    layer.selected = true
    const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
    assert.equal(prepared.ok, true, JSON.stringify(prepared))
    const origAdd = comp.layers.add
    comp.layers.add = src => {
      const created = origAdd(src)
      created.hasAudio = Boolean(src && src.hasAudio)
      created.audioEnabled = Boolean(src && src.hasAudio)
      return created
    }
    const outPath = 'E:/工作/shortened-partial.mp4'
    files.set(outPath, { duration: 4, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })

    const applied = dispatch('applyMediaOutputs', {
      selection: prepared.data.selection,
      preserveSourceAudio: true,
      trimmedAudioLayerIds: [layer.id],
      trimmedVideoLayerIds: [layer.id],
      results: [{ layerId: layer.id, artifacts: [{ path: outPath, start: 2, duration: 4, mediaType: 'video' }] }],
    })
    assert.equal(applied.ok, true, JSON.stringify(applied))
    assert.equal(layer.enabled, true, '局部工作区去重时须保持原层可见以保护工作区外画面')
    assert.ok(Array.isArray(applied.data.warnings) && applied.data.warnings.some(msg => /局部工作区去重/.test(msg)),
      '局部工作区去重缩短时长时须提示工作区后半段仍显示原片画面')
  }

  // 4) 原层处于独奏（solo=true）时，整层去重缩短叠加回填须为新层继承 solo 保证可见，失败回滚后原层恢复可见
  {
    const { comp, layers, addLayer, select, dispatch, files } = fixture()
    const layer = addLayer(comp, { name: 'solo-clip', startTime: 0, inPoint: 0, outPoint: 10 })
    layer.hasAudio = true
    layer.audioEnabled = true
    layer.enabled = true
    layer.solo = true
    comp.workAreaStart = 0
    comp.workAreaDuration = 10
    layer.selected = true
    const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
    assert.equal(prepared.ok, true, JSON.stringify(prepared))
    const origAdd = comp.layers.add
    comp.layers.add = src => {
      const created = origAdd(src)
      created.hasAudio = Boolean(src && src.hasAudio)
      created.audioEnabled = Boolean(src && src.hasAudio)
      return created
    }
    const outPath = 'E:/工作/solo-shortened.mp4'
    files.set(outPath, { duration: 6, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })

    const applied = dispatch('applyMediaOutputs', {
      selection: prepared.data.selection,
      preserveSourceAudio: true,
      trimmedAudioLayerIds: [layer.id],
      trimmedVideoLayerIds: [layer.id],
      results: [{ layerId: layer.id, artifacts: [{ path: outPath, start: 0, duration: 6, mediaType: 'video' }] }],
    })
    assert.equal(applied.ok, true, JSON.stringify(applied))
    const overlay = layers.find(item => item !== layer)
    assert.equal(layer.enabled, false)
    assert.equal(overlay.solo, true, '原层独奏时叠加层必须继承 solo 状态')
    assert.equal(overlay.activeAtTime(3), true, '独奏合成第 3 秒新增强层必须实际可见')
  }

  // 5) 视频首帧 PTS 晚于音频（片头 0~0.5s 存在前导音频）：整层去重缩短回填不得关闭原层整层音频，
  //    须保留 0~0.5s 片头原声并从 0.5s 起静音原层直至原层末尾，防止片尾串出旧音轨。
  {
    const { comp, layers, addLayer, select, dispatch, files } = fixture()
    const layer = addLayer(comp, { name: 'lead-audio-clip', startTime: 0, inPoint: 0, outPoint: 10 })
    layer.hasAudio = true
    layer.audioEnabled = true
    layer.enabled = true
    let levelVal = [0, 0]
    const levelKeys = []
    const levels = {
      get value() { return levelVal },
      get numKeys() { return levelKeys.length },
      keyTime(idx) { return levelKeys[idx - 1][0] },
      keyValue(idx) { return levelKeys[idx - 1][1] },
      expressionEnabled: false,
      setValue(v) { levelVal = v },
      setValueAtTime(t, v) { levelKeys.push([t, v]) },
      removeKey(idx) { levelKeys.splice(idx - 1, 1) },
    }
    layer.properties['ADBE Audio Group'] = { property: name => (name === 'ADBE Audio Levels' ? levels : null) }
    comp.workAreaStart = 0
    comp.workAreaDuration = 10
    layer.selected = true
    const prepared = dispatch('prepareMedia', { selection: select({ range: 'workArea' }) })
    assert.equal(prepared.ok, true, JSON.stringify(prepared))
    const origAdd = comp.layers.add
    comp.layers.add = src => {
      const created = origAdd(src)
      created.hasAudio = Boolean(src && src.hasAudio)
      created.audioEnabled = Boolean(src && src.hasAudio)
      return created
    }
    const outPath = 'E:/工作/lead-audio-shortened.mp4'
    files.set(outPath, { duration: 6, hasAudio: true, hasVideo: true, width: 1920, height: 1080 })

    const applied = dispatch('applyMediaOutputs', {
      selection: prepared.data.selection,
      preserveSourceAudio: true,
      trimmedAudioLayerIds: [layer.id],
      trimmedVideoLayerIds: [layer.id],
      results: [{ layerId: layer.id, artifacts: [{ path: outPath, start: 0.5, duration: 6, mediaType: 'video' }] }],
    })
    assert.equal(applied.ok, true, JSON.stringify(applied))
    const overlay = layers.find(item => item !== layer)
    assert.equal(overlay.inPoint, 0.5)
    assert.equal(overlay.outPoint, 6.5)
    assert.equal(overlay.audioEnabled, true)
    assert.equal(layer.enabled, false, '整层去重缩短仍应隐藏原层视频')
    assert.equal(layer.audioEnabled, true, '存在片头前导音频时不得直接关闭原层整层音频')
    assert.ok(levels.numKeys >= 2, '应写入原层局部静音关键帧保留 0~0.5s 片头音频')
    assert.ok(levels.keyTime(1) < 0.5 && levels.keyValue(1)[0] === 0, '0.5s 前片头音频电平必须保持原值 0dB')
    assert.ok(Math.abs(levels.keyTime(2) - 0.5) < 1e-6 && levels.keyValue(2)[0] <= -190, '0.5s 起原层音频须静音')
    assert.ok(Math.abs(levels.keyTime(levels.numKeys) - 10) < 1e-6 && levels.keyValue(levels.numKeys)[0] <= -190, '静音须持续到原层末尾 10s，防止 6.5s 后串出旧音轨')
  }
})

test('audio extraction and vocal/background separation mute source audio without muting sibling stems', () => {
  const { comp, addLayer, select, dispatch, files, layers } = fixture()
  const layer = addLayer(comp, { name: 'mv-clip', startTime: 0, inPoint: 0, outPoint: 8 })
  layer.hasAudio = true
  layer.audioEnabled = true
  comp.workAreaStart = 0
  comp.workAreaDuration = 8
  layer.selected = true
  const prepared = dispatch('prepareMedia', { selection: select({ range: 'layer' }), kinds: ['audio'] })
  assert.equal(prepared.ok, true, JSON.stringify(prepared))
  const origAdd = comp.layers.add
  comp.layers.add = src => {
    const created = origAdd(src)
    created.hasAudio = Boolean(src && src.hasAudio)
    created.audioEnabled = Boolean(src && src.hasAudio)
    return created
  }
  const vocals = 'E:/工作/vocals.wav'
  const bg = 'E:/工作/background.wav'
  files.set(vocals, { duration: 8, hasAudio: true, hasVideo: false, width: 0, height: 0 })
  files.set(bg, { duration: 8, hasAudio: true, hasVideo: false, width: 0, height: 0 })

  const applied = dispatch('applyMediaOutputs', {
    selection: prepared.data.selection,
    mode: 'overlay',
    preserveSourceAudio: false,
    trimmedVideoLayerIds: [],
    trimmedAudioLayerIds: [layer.id],
    results: [{
      layerId: layer.id,
      artifacts: [
        { path: vocals, name: '人声', start: 0, duration: 8, mediaType: 'audio' },
        { path: bg, name: '伴奏', start: 0, duration: 8, mediaType: 'audio' },
      ],
    }],
  })
  assert.equal(applied.ok, true, JSON.stringify(applied))
  assert.equal(layer.audioEnabled, false, '音频分离回填后来源图层应静音以防双轨叠音')
  const stems = layers.filter(item => item !== layer)
  assert.equal(stems.length, 2)
  assert.equal(stems[0].audioEnabled, true, '人声分轨应保持发声')
  assert.equal(stems[1].audioEnabled, true, '伴奏分轨同样应保持发声，不得被首轨静音误伤')
})

test('organizer previews only loose items, rejects stale plans and keeps the prior folder tree', () => {
  const { app, context, dispatch } = fixture()
  const project = app.project
  class FolderItem {}
  class SolidSource {}
  Object.assign(context, { FolderItem, SolidSource })
  const root = project.rootFolder
  const items = []
  function add(item, name, parentFolder = root) {
    items.push(Object.assign(item, { name, id: items.length + 1, parentFolder }))
    return item
  }
  const loose = () => items.filter(item => item.parentFolder === root)
  Object.defineProperty(root, 'numItems', { get: () => loose().length })
  root.item = i => loose()[i - 1]
  project.items = { addFolder: name => add(new FolderItem(), name) }
  const existing = project.items.addFolder('01 合成')
  const nested = add(new context.CompItem(), '保留', existing)
  const comp = add(new context.CompItem(), '片头')
  const still = add(new context.FootageItem(), '画面')
  Object.assign(still, { file: { name: '示例.png' }, mainSource: { isStill: true }, hasVideo: true, selected: true })
  const plan = (options = {}) => dispatch('organizeProject', { action: 'preview', ...options })
  const apply = (token, options = {}) => dispatch('organizeProject', { action: 'apply', token, ...options })
  const first = plan().data
  assert.equal(first.count, 2)
  assert.deepEqual(first.groups.map(group => group.name), ['01 合成', '03 图片'])
  assert.equal(first.groups[0].existing, true)
  comp.name = '片尾'
  assert.equal(apply(first.token).error.code, 'stale_project')
  assert.equal(comp.parentFolder, root)
  const duplicate = project.items.addFolder('01 合成')
  assert.equal(plan().error.code, 'ambiguous_folder')
  duplicate.name = '保留目录'
  const options = { onlySelected: true, byFormat: true }
  const selected = plan(options).data
  assert.equal(selected.count, 1)
  assert.equal(selected.groups[0].name, 'PNG')
  assert.equal(apply(selected.token).error.code, 'stale_project')
  assert.equal(apply(selected.token, options).data.moved, 1)
  assert.equal(still.parentFolder.name, 'PNG')
  assert.equal(comp.parentFolder, root)
  assert.equal(apply(selected.token, options).error.code, 'stale_project')
  assert.equal(apply(plan().data.token).data.moved, 1)
  assert.equal(comp.parentFolder, existing)
  assert.equal(nested.parentFolder, existing)
  assert.equal(plan().data.count, 0)
  const last = plan().data.token
  project.rootFolder = { numItems: 0 }
  assert.equal(apply(last).error.code, 'stale_project')
})
