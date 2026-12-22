"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");
const { validate } = require("../../media/options.cjs");

const source = fs.readFileSync(path.join(__dirname, "../src/main.tsx"), "utf8");
const start = source.indexOf("async function prepareExport(");
const end = source.indexOf("const submit = useEvent(", start);
assert.ok(start >= 0 && end > start);
const { outputText } = ts.transpileModule(source.slice(start, end), { compilerOptions: { target: ts.ScriptTarget.ES2020 } });
const create = vm.compileFunction(outputText + "\nreturn createMediaJob",
  ["adapter", "range", "detached", "outputPaths", "releaseReservedPaths", "setRenderingExport"]);

for (const range of ["workArea", "layer"]) for (const scope of ["workArea", "layer"]) {
  test("quick export uses " + scope + " with shared selection " + range, async () => {
    const output = path.resolve("render.avi");
    const capture = mode => ({
      range: mode, composition: { frameDuration: 1 / 25, name: "合成" },
      layers: [{ id: 9, eligible: true, inPoint: 1, outPoint: 9,
        rangeStart: mode === "layer" ? 1 : 3, rangeEnd: mode === "layer" ? 9 : 5 }],
    });
    const shared = capture(range);
    let rendered;
    const createJob = create({
      async selection(requested, parameters, options) {
        assert.equal(requested, scope);
        assert.equal(options.publish, false);
        return capture(requested);
      },
      async host(method, args) {
        assert.equal(method, "renderCompositionRange");
        assert.equal(args.scope, scope);
        assert.equal(args.selection.range, scope);
        rendered = args.selection;
        assert.equal(rendered.layers.length, scope === "workArea" ? 0 : 1);
        return { path: output, duration: scope === "workArea" ? 2 : 8 };
      },
      async request(route, method, body) {
        assert.equal(route, "/jobs");
        assert.equal(method, "POST");
        assert.equal(body.selection, rendered);
        assert.equal(body.inputs[0].sourceOut, scope === "workArea" ? 2 : 8);
        validate(body, { quickExport: { available: true } });
        return body;
      },
    }, range, null, async () => [output], assert.fail, () => {});
    const result = await createJob("quickExport", { scope, format: "mp4_hq" }, { selection: shared });
    assert.equal(result.selection.range, scope);
    assert.deepEqual(shared, capture(range));
  });
}
