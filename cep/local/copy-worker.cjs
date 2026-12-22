"use strict";

const fs = require("fs");
const path = require("path");

function loadWorkerThreads() {
  // CEP can expose Node while blocking the shared memory used during worker_threads initialization.
  if (process.versions?.nw || typeof window !== "undefined" || typeof SharedArrayBuffer !== "function") return {};
  try { return require("worker_threads"); }
  catch (error) {
    if (!["MODULE_NOT_FOUND", "ERR_UNKNOWN_BUILTIN_MODULE"].includes(error.code)) throw error;
    return {};
  }
}

const { Worker, parentPort, workerData } = loadWorkerThreads();
if (typeof Worker !== "function") console.warn("AeLocalizer worker threads unavailable, using asynchronous file copy");

const normalize = value => process.platform === "win32" ? value.toLowerCase() : value;
const directoryKey = directory => normalize(path.resolve(directory));
const changedDirectory = () => Object.assign(new Error("导出目录链或目录身份在校验后发生变化。"), { code: "export_path_rejected", status: 400 });
const changedSource = () => Object.assign(new Error("导出源文件的路径、身份或内容在校验后发生变化。"), { code: "export_source_rejected" });
const exclusiveWrite = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
const sourceRead = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0);
const statOptions = { bigint: true };
const sameIdentity = (a, b) => a.dev === b.dev && a.ino === b.ino;
const sameSource = (actual, expected) => sameIdentity(actual, expected) &&
  (expected.size === undefined || actual.size === expected.size) &&
  (expected.mtimeNs === undefined || actual.mtimeNs === expected.mtimeNs);

function ancestors(directory) {
  const chain = [];
  for (;;) {
    chain.push(directory);
    const parent = path.dirname(directory);
    if (parent === directory) return chain.reverse();
    directory = parent;
  }
}

function checkDirectory(stat, expected) {
  if (!stat.isDirectory() || stat.isSymbolicLink() || expected && !sameIdentity(expected, stat)) throw changedDirectory();
}

// Preflight yields asynchronous reads. Before a mutation the same checks run
// synchronously, and every component must already have a known identity.
function* inspectDirectory(directory, knownDirs, capture, staged) {
  const chain = [];
  try {
    for (const entry of ancestors(directory)) {
      const known = entry === directory && staged || knownDirs.get(directoryKey(entry));
      if (!capture && !known) throw changedDirectory();
      const stat = capture ? yield fs.promises.lstat(entry, statOptions) : fs.lstatSync(entry, statOptions);
      checkDirectory(stat, known);
      const realpath = capture ? known?.realpath ?? entry : known.realpath;
      chain.push({ entry, dev: stat.dev, ino: stat.ino, realpath });
    }
    for (const member of chain) {
      const actual = capture ? yield fs.promises.realpath(member.entry) : fs.realpathSync.native(member.entry);
      if (normalize(actual) !== normalize(member.realpath)) throw changedDirectory();
      member.realpath = actual;
    }
    // A same-path inode replacement can happen during realpath itself.
    for (const member of chain) {
      const stat = capture ? yield fs.promises.lstat(member.entry, statOptions) : fs.lstatSync(member.entry, statOptions);
      checkDirectory(stat, member);
    }
    return { directory, chain };
  } catch { throw changedDirectory(); }
}

async function snapshotExportDirectory(directory, knownDirs = new Map()) {
  return runAsync(inspectDirectory(directory, knownDirs, true));
}

const copyProgress = () => ({ writtenPaths: [], createdDirectories: [], outcomeUncertain: false });

function unsupportedCopyBatch(steps) {
  if (process.platform === "win32") return;
  // POSIX rename can replace an empty directory. Refuse the whole plan before any mutation.
  const step = steps.find(({ kind }) => kind === "mkdir");
  if (!step) return;
  return {
    failure: { code: "export_directory_publish_unsupported", message: "当前平台不支持安全发布新导出目录；请选择已有目录。" },
    progress: { ...copyProgress(), failedPath: step.failedPath ?? step.target, failedDirectory: step.failedDirectory ?? step.target },
  };
}

const yieldToLoop = () => new Promise(resolve => setImmediate(resolve));
const chunkIO = (operation, fd, buffer, offset, length) => new Promise((resolve, reject) => {
  operation(fd, buffer, offset, length, null, (error, count) => error ? reject(error) : resolve(count));
});

function requireAbsent(target) {
  try { fs.lstatSync(target, statOptions); }
  catch (failure) { if (failure.code === "ENOENT") return; throw failure; }
  throw Object.assign(new Error("导出目录已被其他写入占用。"), { code: "EEXIST" });
}

// The renderer yields between chunks. Both executors recheck paths synchronously.
function* copyBatch({ snapshots, steps }, cooperative) {
  const unsupported = unsupportedCopyBatch(steps);
  if (unsupported) return unsupported;
  const knownDirs = new Map(), created = new Set(), progress = copyProgress();
  const verify = (directory, staged) => inspectDirectory(directory, knownDirs, false, staged).next().value;

  function publishDirectory(target, parent) {
    verify(parent);
    requireAbsent(target);
    // Pin identity under a private sibling name before exposing the public name.
    const { realpath } = knownDirs.get(directoryKey(parent));
    const temporary = fs.mkdtempSync(path.join(realpath, ".aeloc-dir-"));
    let expected;
    try {
      const stat = fs.lstatSync(temporary, statOptions);
      checkDirectory(stat);
      expected = { dev: stat.dev, ino: stat.ino, realpath: temporary };
      verify(temporary, expected);
      requireAbsent(target);
      fs.renameSync(temporary, target); // Windows refuses to replace an existing directory.
    } catch (failure) {
      // Only remove the private directory while its original identity is still provable.
      try {
        if (!expected) throw changedDirectory();
        verify(temporary, expected);
        fs.rmdirSync(temporary);
      } catch (error) {
        progress.outcomeUncertain = true;
        console.warn("AeLocalizer could not remove the unpublished directory", temporary, error.message);
      }
      throw failure;
    }
    progress.createdDirectories.push(target);
    expected.realpath = path.join(realpath, path.basename(target));
    verify(target, expected);
    return expected;
  }
  let buffer;
  function* copyVerifiedSource(source, target, parent) {
    let srcFd, destFd, initial;
    let bytesWritten = 0n;
    try {
      try {
        if (normalize(fs.realpathSync.native(source.path)) !== normalize(source.realpath)) throw changedSource();
        srcFd = fs.openSync(source.path, sourceRead);
        initial = fs.fstatSync(srcFd, statOptions);
        if (!initial.isFile() || !sameSource(initial, source)) throw changedSource();
      } catch { throw changedSource(); }
      // The source handle pins the file even if its pathname is replaced during the copy.
      verify(parent);
      try { destFd = fs.openSync(target, exclusiveWrite); }
      catch (failure) {
        progress.outcomeUncertain = failure.code !== "EEXIST";
        throw failure;
      }
      progress.outcomeUncertain = true; // The exclusive open may already have left an empty target.
      // Win32 path checks cannot make the open atomic. Recheck the parent and device before writing.
      verify(parent);
      const parentStat = knownDirs.get(directoryKey(parent));
      if (fs.fstatSync(destFd, statOptions).dev !== parentStat.dev) throw changedDirectory();
      buffer ??= Buffer.allocUnsafe(1024 * 1024);
      for (;;) {
        const count = cooperative ? yield chunkIO(fs.read, srcFd, buffer, 0, buffer.length)
          : fs.readSync(srcFd, buffer, 0, buffer.length, null);
        if (!count) break;
        if (bytesWritten + BigInt(count) > initial.size) throw changedSource();
        for (let offset = 0; offset < count;) {
          const written = cooperative ? yield chunkIO(fs.write, destFd, buffer, offset, count - offset)
            : fs.writeSync(destFd, buffer, offset, count - offset, null);
          if (!written) throw Object.assign(new Error("导出写入未完成。"), { code: "EIO" });
          offset += written;
          bytesWritten += BigInt(written);
        }
        if (cooperative) yield yieldToLoop();
      }
      const final = fs.fstatSync(srcFd, statOptions);
      if (bytesWritten !== initial.size || !sameSource(final, initial)) throw changedSource();
      if (fs.fstatSync(destFd, statOptions).size !== bytesWritten) {
        throw Object.assign(new Error("导出文件长度与实际写入量不一致。"), { code: "EIO" });
      }
    } catch (failure) {
      if (destFd !== undefined && failure.code === "export_source_rejected") {
        progress.incomplete = { path: target, bytesWritten: Number(bytesWritten), expectedBytes: Number(initial.size) };
      }
      throw failure;
    } finally {
      try { if (destFd !== undefined) fs.closeSync(destFd); }
      finally { if (srcFd !== undefined) fs.closeSync(srcFd); }
    }
    progress.outcomeUncertain = false;
    progress.writtenPaths.push(target);
  }

  try {
    for (const { chain } of snapshots) for (const member of chain) {
      const key = directoryKey(member.entry), known = knownDirs.get(key);
      if (!known) knownDirs.set(key, member);
      else if (!sameIdentity(known, member) || normalize(known.realpath) !== normalize(member.realpath)) throw changedDirectory();
    }
    for (const step of steps) {
      if (cooperative) yield yieldToLoop();
      const { target } = step, parent = path.dirname(target);
      progress.failedPath = step.failedPath ?? (step.kind === "copy" ? target : undefined);
      progress.failedDirectory = step.failedDirectory;
      if (step.kind === "workspace") {
        // Reject a root junction retargeted after preflight.
        let boundary;
        try { boundary = fs.realpathSync.native(step.root); }
        catch { throw changedDirectory(); }
        if (normalize(boundary) !== normalize(target)) throw changedDirectory();
      } else if (step.kind === "mkdir") {
        const key = directoryKey(target);
        if (step.reuse && created.has(key)) {
          verify(target); // Never take a new baseline for a shared parent.
        } else {
          if (knownDirs.has(key)) throw changedDirectory();
          knownDirs.set(key, publishDirectory(target, parent));
          created.add(key);
        }
      } else {
        if (parent === target) throw changedDirectory();
        yield* copyVerifiedSource(step.source, target, parent);
      }
      progress.failedPath = progress.failedDirectory = undefined;
    }
    return { progress };
  } catch (failure) {
    return { progress, failure: { code: failure.code, message: failure.message } };
  }
}

function executeCopyBatch(batch) {
  return copyBatch(batch, false).next().value; // No suspension in the worker.
}

async function runAsync(iterator) {
  let step = iterator.next();
  while (!step.done) {
    let value;
    try { value = await step.value; }
    catch (failure) {
      step = iterator.throw(failure); // Preserve the batch's cleanup and failure receipt.
      continue;
    }
    step = iterator.next(value);
  }
  return step.value;
}

function runCopyWorker(batch, { execArgv = [] } = {}) {
  if (typeof Worker !== "function") return runAsync(copyBatch(batch, true));
  const worker = new Worker(__filename, { workerData: batch, execArgv });
  return new Promise((resolve, reject) => {
    let receipt, failure;
    worker.once("message", value => { receipt = value; });
    worker.once("error", error => { failure = error; });
    // Keep the draining owner alive until the worker can no longer write.
    worker.once("exit", code => {
      if (!code && receipt && !failure) resolve(receipt);
      else reject(Object.assign(new Error("复制工作线程退出，无法确认写入结果。"), { cause: failure, code: "copy_worker_exit" }));
    });
  });
}

if (require.main === module && parentPort) parentPort.postMessage(executeCopyBatch(workerData));

module.exports = { executeCopyBatch, runCopyWorker, snapshotExportDirectory, copyProgress, unsupportedCopyBatch };
