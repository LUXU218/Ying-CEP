"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");

const isFile = file => fs.statSync(file, {throwIfNoEntry:false})?.isFile();

function registry(key) {
  const result = spawnSync(path.join(process.env.SystemRoot, "System32", "reg.exe"),
    ["query", key, "/ve"], {windowsHide:true,encoding:"utf8"});
  if (result.error) throw result.error;
  return result.stdout.match(/REG_(?:EXPAND_)?SZ\s+([^\r\n]+)/i)?.[1].trim()
    .replace(/%([^%]+)%/g, (value, key) => process.env[key] || value);
}

function autoDetect() {
  for (const root of new Set([process.env.ProgramW6432, process.env.ProgramFiles].filter(Boolean))) {
    const file = path.join(root, "Blender Foundation", "Blender 5.3", "blender.exe");
    if (isFile(file)) return file;
  }
  const portable = [];
  for (const drive of ["C", "D", "E", "F"]) {
    const base = drive + ":\\Blender";
    if (!fs.existsSync(base)) continue;
    portable.push(path.join(base,"blender.exe"));
    for (const item of fs.readdirSync(base, {withFileTypes:true})) {
      if (!item.isDirectory() || !/^blender-5\.3(?:[.-]|$)/i.test(item.name)) continue;
      const file = path.join(base,item.name,"blender.exe");
      if (isFile(file)) return file;
    }
  }
  const files = ["HKCU","HKLM"].map(hive =>
    registry(hive + "\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\blender.exe"));
  for (const key of ["Applications\\blender.exe", registry("HKCR\\.blend")].filter(Boolean)) {
    const command = registry("HKCR\\" + key + "\\shell\\open\\command");
    files.push(command?.match(/^"?(.+?[\\/]blender\.exe)(?:"|\s|$)/i)?.[1]);
  }
  const found = files.concat(portable).filter(file => file && path.isAbsolute(file) && isFile(file));
  return found.find(file => /blender[ -]5\.3(?:[.\\/-]|$)/i.test(file)) || found[0];
}

function checkExecutable(file) {
  if (!path.isAbsolute(file) || path.basename(file).toLowerCase() !== "blender.exe") throw Error("请选择 blender.exe。");
  const result = spawnSync(file, ["--version"], {windowsHide:true,encoding:"utf8"});
  if (result.error) throw result.error;
  if (result.status || !/^Blender 5\.3(?:\.|\s)/m.test(result.stdout)) throw Error("请选择 Blender 5.3 的 blender.exe。");
}

function prepare(directory, project) {
  if (!path.isAbsolute(directory) || !isFile(path.join(directory, "ying-scene.json")))
    throw Error("请在 AE 发送图层后再启动。");
  const args = ["--factory-startup", "--disable-autoexec"];
  let copy;
  if (project) {
    if (!path.isAbsolute(project) || !/\.blend$/i.test(project)) throw Error("请选择 .blend 工程。");
    // A sibling copy keeps Blender's //-relative resources valid and makes Ctrl+S target the copy.
    copy = project.slice(0,-6) + ".Ying-" + randomUUID().slice(0,8) + ".blend";
    fs.copyFileSync(project, copy, fs.constants.COPYFILE_EXCL);
    args.push(copy);
  }
  args.push("--python", path.join(__dirname, "ying_blender.py"), "--", "--ying-pair", directory,
    project ? "copy" : "demo");
  return {args,copy};
}

function launch(executable, directory, project) {
  checkExecutable(executable);
  const {args,copy} = prepare(directory, project);
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { detached:true, stdio:"ignore",
      env:{...process.env,BLENDER_USER_RESOURCES:path.join(directory,".blender-session")} });
    child.once("error", error=>reject(Error(error.message + (copy ? " · 副本位于 " + copy : ""))));
    child.once("spawn", ()=>{ child.unref(); resolve(); });
  });
}

async function main([directory, project, explicit]) {
  const executable = explicit || autoDetect();
  if (!executable) { console.log("MISSING"); return; }
  await launch(executable, directory, project);
  console.log("STARTED");
}

module.exports = { autoDetect, checkExecutable, prepare, launch };
if (require.main === module) main(process.argv.slice(2)).catch(error=>{
  console.log("ERROR|" + encodeURIComponent(error.message));
  process.exitCode = 1;
});
