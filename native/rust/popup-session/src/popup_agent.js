// Popup RPC addresses are hex strings so they retain all 64 bits.
(function () {
  const FIELD = 0x70;
  const HEX = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
  let query, info, queryError;
  try {
    const kernel = Process.getModuleByName('kernel32.dll');
    const address = typeof kernel.getExportByName === 'function'
      ? kernel.getExportByName('VirtualQuery')
      : Module.getExportByName('kernel32.dll', 'VirtualQuery');
    query = new NativeFunction(address, 'uint64', ['pointer', 'pointer', 'size_t']);
    info = Memory.alloc(48);
  } catch (error) {
    queryError = String(error);
  }

  function writable(pointer, length) {
    // A writable mapped file also reports rw-. Only VirtualQuery identifies private pages.
    if (queryError) throw new Error(queryError);
    if (Number(query(pointer, info, 48)) < 44 ||
        info.add(32).readU32() !== 0x1000 || info.add(36).readU32() !== 0x04 ||
        info.add(40).readU32() !== 0x20000) {
      throw new Error('stream-not-writable');
    }
    const base = info.readPointer();
    const end = base.add(info.add(24).readU64().toNumber());
    if (pointer.compare(base) < 0 || pointer.add(length).compare(end) > 0) {
      throw new Error('capacity-outside-range');
    }
  }

  function bytes(address, length) {
    const data = address.readByteArray(length);
    if (!data || data.byteLength !== length) throw new Error('read-failed');
    return new Uint8Array(data);
  }

  function hex(data) {
    let text = '';
    for (const b of data) text += HEX[b];
    return text;
  }

  function address(value, name) {
    if (typeof value !== 'string' || !/^0x[0-9a-f]{1,16}$/i.test(value)) throw new Error('invalid-' + name);
    const p = ptr(value);
    if (p.isNull()) throw new Error('null-' + name);
    return p;
  }

  class OwnerChanged extends Error {}

  const writtenOwners = new Map();

  function region(p) {
    if (queryError || Number(query(p, info, 48)) < 44) throw new Error('owner-query-failed');
    const state = info.add(32).readU32();
    const protection = info.add(36).readU32();
    return { released: state === 0x10000 || state === 0x2000,
      protected: protection === 1 || (protection & 0x100) !== 0,
      allocation: info.add(8).readPointer().toString() };
  }

  function checkOwnerPage(owner, parent, stream) {
    const page = region(owner);
    if (page.released) throw new OwnerChanged('owner-released');
    if (!page.protected) return;
    // A protected page alone does not prove destruction. Require a separate
    // allocation change or the loss of the effect that owned this menu.
    const saved = writtenOwners.get(owner.toString());
    const effect = region(parent);
    const text = region(stream);
    if (effect.released || text.released) throw new OwnerChanged('dependency-released');
    if (saved && saved.parent === parent.toString() && saved.stream === stream.toString()) {
      if (page.allocation !== saved.allocation) throw new OwnerChanged('allocation-changed');
      if (!effect.protected && hex(bytes(parent, 24)) !== saved.header) {
        throw new OwnerChanged('effect-header-changed');
      }
    }
    throw new Error('owner-protected; parent-protected=' + effect.protected + ',stream-protected=' + text.protected);
  }

  function verifyPointer(head, offset, expected, field) {
    let text = '';
    for (let i = offset + 7; i >= offset; i--) text += HEX[head[i]];
    if (text !== expected.toString(16).replace(/^0x/, '').padStart(16, '0')) {
      throw new OwnerChanged(field + '-changed');
    }
  }

  function validate([record, guid, parent, stream, offset, vt, capacity]) {
    const owner = address(record, 'address');
    const pointer = address(stream, 'pointer');
    if (!owner.and(7).isNull() || Number(offset) !== FIELD) throw new Error('invalid-offset');
    if (!Number.isInteger(capacity) || capacity <= 0 || capacity > 65536) throw new Error('invalid-capacity');
    if (typeof guid !== 'string' || !/^[0-9a-f]{32}$/i.test(guid)) throw new Error('invalid-guid');
    const effect = address(parent, 'parent');
    checkOwnerPage(owner, effect, pointer);
    const head = bytes(owner, FIELD + 8);
    if (hex(head.subarray(8, 24)) !== guid.toLowerCase()) throw new OwnerChanged('guid-changed');
    verifyPointer(head, 0, address(vt, 'vtable'), 'vtable');
    verifyPointer(head, 32, effect, 'parent');
    verifyPointer(head, FIELD, pointer, 'stream');
    writable(pointer, capacity);
    return pointer;
  }

  function failure(error) {
    // A project switch can retire hundreds of menus in a single read.
    // Preserve the typed reason without formatting the same stack per row.
    if (error instanceof OwnerChanged) {
      return { ok: false, ownerChanged: true, error: String(error) };
    }
    const line = error && error.stack && String(error.stack).split('\n')[1];
    return { ok: false, ownerChanged: false,
      error: String(error) + (line ? ' @' + line.trim().slice(0, 120) : '') };
  }

  // Frida appends a binary-data argument (null for a JSON-only call).
  // It belongs to the RPC envelope, never to a record inside a batch.
  function popupRpc(count, handler) {
    return (...args) => {
      if (args.length === count + 1 && args[count] === null) args.pop();
      if (args.length !== count) return failure(new Error('invalid-item'));
      return handler(args);
    };
  }

  function read(args) {
    try {
      return { ok: true, bytes: hex(bytes(validate(args), args[6])) };
    } catch (error) {
      return failure(error);
    }
  }

  function readMany(items) {
    const start = Date.now();
    try {
      if (!Array.isArray(items)) throw new Error('invalid-items');
      const results = items.map(item => {
        if (!Array.isArray(item) || item.length !== 7) throw new Error('invalid-item');
        return read(item);
      });
      return { ok: true, results, ms: Date.now() - start };
    } catch (error) {
      return failure(error);
    }
  }

  function payload(text, capacity) {
    if (typeof text !== 'string' || !text.length || text.length % 2 || /[^0-9a-f]/i.test(text)) {
      throw new Error('invalid-hex');
    }
    const size = text.length / 2;
    if (size >= capacity) throw new Error('capacity-exceeded');
    const out = new Uint8Array(size + 1);
    for (let i = 0; i < size; i++) {
      out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
      if (!out[i]) throw new Error('embedded-nul');
    }
    return out;
  }

  function write(args) {
    try {
      const pointer = validate(args);
      const [capacity, expected, target] = args.slice(6);
      const data = payload(target, capacity);
      const wanted = payload(expected, capacity);
      const owner = address(args[0], 'address');
      const parent = address(args[2], 'parent');
      const witness = { allocation: region(owner).allocation, parent: parent.toString(),
        stream: pointer.toString(), header: hex(bytes(parent, 24)), original: expected };
      const current = bytes(pointer, wanted.length);
      if (current[current.length - 1]) throw new Error('expected-nul');
      if (!wanted.every((b, i) => current[i] === b)) throw new Error('expected-bytes');
      pointer.writeByteArray(data.buffer);
      const readback = bytes(pointer, data.length);
      if (!data.every((b, i) => readback[i] === b)) throw new Error('readback-mismatch');
      const key = owner.toString();
      const saved = writtenOwners.get(key);
      if (saved && saved.original === target && saved.parent === witness.parent &&
          saved.stream === witness.stream) writtenOwners.delete(key);
      else writtenOwners.set(key, witness);
      return { ok: true, bytes: target };
    } catch (error) {
      return failure(error);
    }
  }

  rpc.exports = Object.assign({}, rpc.exports, {
    aelocPopupPing: () => queryError ? { ok: false, error: queryError, virtualQuery: false }
      : { ok: true, protocol: 1, fieldOffset: FIELD, virtualQuery: true },
    aelocPopupRead: popupRpc(7, read),
    aelocPopupReadMany: popupRpc(1, ([items]) => readMany(items)),
    aelocPopupWrite: popupRpc(9, write)
  });
})();
