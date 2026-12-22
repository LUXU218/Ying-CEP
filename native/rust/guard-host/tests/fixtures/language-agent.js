rpc.exports = {
  ready: function () { return true; },
  mode: function (on, wire) {
    globalThis.__mode = on;
    globalThis.__wire = wire;
    return true;
  },
  setmap: function (map) {
    globalThis.__map = map;
    send({ k: 'map', size: Object.keys(map || {}).length });
    return true;
  },
  stats: function () {
    return { pending: false, active: 0, seen_rev: 0, mode: globalThis.__mode === true };
  },
  observe: function () {
    return { seen: { 'Example': '示例' }, applied: { 'Example': '示例' },
             miss: {}, enum_seen: {}, diagnostics: [] };
  }
};
recv(function (message) { send({ k: 'post', message: message }); });
send({ k: 'ready', fixture: 'p24e-language-agent' });
