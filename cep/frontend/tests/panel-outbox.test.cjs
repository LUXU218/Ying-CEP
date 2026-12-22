"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");
const vm = require("node:vm");
const ts = require("typescript");
const installPaths = require("../../local/install-paths.cjs");

test("the panel outbox uses one workspace per scan and notices the next migration", t => {
  const parent = fs.mkdtempSync(path.join(process.env.AELOC_CEP_TEST_ROOT || os.tmpdir(), "outbox-"));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const env = { AELOC_CEP_INSTALL_PATHS_FILE: path.join(parent, "install-paths.json") };
  const cepRoot = path.join(parent, "扩展 目录");
  const workspace = path.join(parent, "新 目录", "workspace");
  const setConfig = dataRoot => fs.writeFileSync(env.AELOC_CEP_INSTALL_PATHS_FILE, JSON.stringify({
    schemaVersion: 1, dataRoot, workspaceRoot: "relative",
  }));
  setConfig(path.dirname(workspace));
  let resolutions = 0;
  const window = {
    __adobe_cep__: { getSystemPath: () => pathToFileURL(cepRoot).href },
    cep_node: { require(name) {
      if (name === "process") return { env };
      if (name === path.join(cepRoot, "local", "install-paths.cjs")) return {
        resolveWorkspaceRoot(options) {
          resolutions++;
          return installPaths.resolveWorkspaceRoot({ ...options, env });
        },
      };
      return require(name);
    } },
  };
  const source = fs.readFileSync(path.resolve(__dirname, "../src/panel-events.ts"), "utf8");
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const api = {};
  vm.runInNewContext(outputText, { exports: api, window, console });
  const outbox = api.panelOutbox("pending");
  outbox.put("a", { id: 1 });
  outbox.put("b", { id: 2 });
  assert.deepEqual(fs.readdirSync(workspace).sort(), ["pending.a.json", "pending.b.json"]);
  resolutions = 0;
  assert.deepEqual(Array.from(outbox.entries(), row => row.id).sort(), [1, 2]);
  assert.equal(resolutions, 1);
  setConfig(path.join(parent, "移动后"));
  assert.equal(outbox.entries().length, 0);
  env.AELOC_CEP_WORKSPACE_ROOT = workspace;
  outbox.remove("b");
  assert.equal(outbox.read("a").id, 1);
  assert.deepEqual(fs.readdirSync(workspace), ["pending.a.json"]);
});
