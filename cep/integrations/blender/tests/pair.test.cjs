const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {autoDetect, checkExecutable, prepare} = require("../launch.cjs");

const root = require("./exchange.cjs")(process.argv[2]);
if (process.argv[2] === undefined) {
  execFileSync(process.execPath, [path.join(__dirname, "bridge.test.cjs"), root], {windowsHide:true});
}
const dir = path.join(root, "YingBlender");
const executable = autoDetect();
assert.ok(executable,"Blender 5.3 not found");
checkExecutable(executable);
console.log("Detected",executable);
function run(args) {
  const command=["-b","--python-exit-code","1",...args];
  console.log(JSON.stringify(command));
  const env = {...process.env, BLENDER_USER_RESOURCES:path.join(root, ".blender-session"), TEMP:root, TMP:root, TMPDIR:root};
  console.log(execFileSync(executable, command, {windowsHide:true,encoding:"utf8",env}));
}
const original = path.join(root,"角色 测试.blend");
if (fs.existsSync(original)) throw Error("Use a new QA directory for this test.");
run(["--factory-startup","--disable-autoexec","--python-expr",
  'import bpy;bpy.ops.wm.save_as_mainfile(filepath='+JSON.stringify(original)+')']);
const source=fs.readFileSync(original);
for(const input of ["",original]) {
  const { args, copy }=prepare(dir,input);
  if(copy) {
    assert.notEqual(original,copy);
    assert.deepEqual(fs.readFileSync(copy),source);
  }
  const verify='import bpy; s=bpy.context.scene; assert s.ying_path=='+JSON.stringify(dir)+
    '; assert s.ying_target and s.frame_current==2 and s.camera.type=="CAMERA"; assert len(bpy.context.object.constraints)=='+
    (copy?"0":"1")+'; print("PASS: directory, linked scene, camera and model policy")';
  args.splice(args.indexOf("--"),0,"--python-expr",verify);
  run(args);
  assert.deepEqual(fs.readFileSync(original),source);
}
