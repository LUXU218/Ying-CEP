"use strict";

// Run with a built picker and a staged CEP root on a dedicated test desktop.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const path = require("node:path");
const [exe, root, profile] = process.argv.slice(2).map(file => path.resolve(file));

async function exercise() {
  const child = spawn(exe, [String(process.pid), root, profile], { cwd: root, windowsHide: true });
  const exit = once(child, "exit");
  const watchdog = setTimeout(() => child.kill(), 20000);
  child.stderr.on("data", bytes => process.stderr.write(bytes));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const receive = async type => {
    const line = await lines.next();
    assert.ok(!line.done, "Quick Effects exited before " + type);
    const data = JSON.parse(line.value);
    assert.equal(data.type, type, JSON.stringify(data));
    return data;
  };
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  try {
    assert.equal((await receive("connected")).session, 0);
    child.stdin.write('{"ty');
    child.stdin.write('pe":"summon","session":0}\r\n');
    const { session } = await receive("opened");
    assert.ok(session > 0);
    send({ type: "open", session, preference: { favorites: [], recent: [] }, colorMode: "light" });
    const actions = new Set();
    for (let i = 0; i < 4; i++) {
      const { command, id, session: sender, deadline } = await receive("request");
      assert.equal(sender, session);
      assert.ok(Number.isSafeInteger(deadline));
      actions.add(command.action);
      const results = { scripts: [], open: {}, view: { results: [], canApply: false, busy: false, error: false },
        catalog: [{ match: "ADBE Glow", en: "Glow", zh: "发光", detail: "Stylize" }] };
      send({ type: "reply", session, id, result: results[command.action] });
    }
    assert.deepEqual(actions, new Set(["scripts", "open", "view", "catalog"]));
    await new Promise(resolve => setTimeout(resolve, 750));
    send({ type: "summon", session: session - 1 });
    send({ type: "summon", session });
    assert.equal((await receive("focused")).session, session);
    console.log("connected, opened, WebView2 ready, catalog received without a layer, still open, refocused");
  } finally {
    child.stdin.end();
    const [code, signal] = await exit;
    clearTimeout(watchdog);
    assert.equal(signal, null);
    assert.equal(code, 0);
    console.log("IPC EOF, process exit", code);
  }
}
exercise().catch(error => { console.error(error); process.exitCode = 1; });
