const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");

const root = require("./exchange.cjs")(process.argv[2]);
const exchange = path.join(root, "YingBlender");
fs.mkdirSync(exchange, {recursive: true});

class Window {
  constructor() { this.layout = {layout() {}}; this.visible = false; }
  add(type, _, text) {
    const node = new Window();
    node.text = text;
    if (text) controls[text] = node;
    return node;
  }
  show() { this.visible = true; }
}
class File {
  constructor(p) { this.fsName = path.normalize(p); this.name = path.basename(p); this.parent = {fsName:path.dirname(p)}; }
  get exists() {return fs.existsSync(this.fsName);}
  write(text) {fs.writeFileSync(this.fsName,text); return true;}
  read() {return fs.readFileSync(this.fsName, "utf8");}
  remove() {fs.unlinkSync(this.fsName);return true;}
  rename(name) {fs.renameSync(this.fsName, path.join(this.parent.fsName,name));return true;}
  open() {return true;}
  close() {return true;}
}
class Folder {constructor(p) {this.fsName=p;this.exists=fs.existsSync(p);}}
class CameraLayer {}
class CompItem {}
const controls = {}, comp = new CompItem();
const group = values => ({property(k) {return values[k] ?? null;}});
function prop(value, end) {
  return {
    value, numKeys: end === undefined ? 0 : 2, isTimeVarying: end !== undefined,
    keyTime(i) {return (i-1) * 2 * comp.frameDuration;},
    keyValue(i) {return i===1?value:this.end;}, end,
    keyInInterpolationType:()=>1, keyOutInterpolationType:()=>1,
    keyInTemporalEase:()=>[], keyOutTemporalEase:()=>[],
    valueAtTime(t) {
      if (!this.numKeys) return value;
      const f = t / comp.frameDuration / 2;
      return Array.isArray(value) ? value.map((v,i)=> v+(this.end[i]-v)*f) : value+(this.end-value)*f;
    }
  };
}
const position=prop([960,540,0],[1060,640,200]);
function layer(id, p, camera=false) {
  const tr = group({
    "ADBE Position":p, "ADBE Anchor Point":prop(camera?[960,540,0]:[0,0,0]),
    "ADBE Scale":prop([100,100,100],[100,200,300]), "ADBE Orientation":prop([0,0,0]),
    "ADBE Rotate X":prop(0), "ADBE Rotate Y":prop(0), "ADBE Rotate Z":camera?prop(0):prop(0,90)
  });
  const effects=Object.assign(group({1:Object.assign(group({1:prop(1,3)}),{name:"Radius",matchName:"ADBE Slider Control"})}),{numProperties:1});
  return Object.assign(camera ? new CameraLayer() : {},{
    id, name:"测试 · " + id, threeDLayer:true, autoOrient:camera?1:0, containingComp:comp
  },group({"ADBE Transform Group":tr,"ADBE Camera Options Group":group({"ADBE Camera Zoom":prop(1920,960)}),
    "ADBE Effect Parade":effects}));
}

const model=layer(42,position), camera=layer(21,prop([960,540,-1000]),true);
const fps=24000/1001;
Object.assign(comp,{id:7,width:1920,height:1080,pixelAspect:1,frameDuration:1/fps,frameRate:fps,
  duration:10/fps,workAreaStart:0,workAreaDuration:3/fps,time:1/fps,selectedLayers:[model,camera]});
let task;
const context = {Window, File, Folder, CompItem, CameraLayer, Panel:class {}, LightLayer:class {},
  AutoOrientType:{NO_AUTO_ORIENT:0,CAMERA_OR_POINT_OF_INTEREST:1}, $:{global:{}},
  app:{project:{activeItem:comp,file:new File(path.join(root,"动画.aep")),
    layerByID(id){return [model,camera].find(l=>l.id===id);}},
    scheduleTask(script){task=script;return 1;},cancelTask(){task=null;}}};
vm.createContext(context);
vm.runInContext(fs.readFileSync(path.join(__dirname,"../YingBlender.jsx"),"utf8"),context);

test("live resamples after endpoint edit, follows time and pauses",()=>{
  controls["联动所选层"].onClick();
  const packet = () => JSON.parse(fs.readFileSync(path.join(exchange,"ying-scene.json"),"utf8"));
  assert.ok(task, Object.keys(controls).map(k=>controls[k].text).join(" "));
  assert.equal(packet().layers[0].samples[1].p[0],1010);
  assert.equal(packet().layers[1].samples[2].zoom,960);
  assert.equal(packet().layers[0].samples[1].v0,2);
  comp.selectedLayers=[];
  position.end=[1160,640,200];
  vm.runInContext(task,context);
  assert.equal(packet().layers[0].samples[1].p[0],1060);
  assert.equal(JSON.parse(fs.readFileSync(path.join(exchange,"ying-frame.json")))[2],2);
  const seen=packet().snapshot;
  position.end=[1260,640,200];
  context.Date=class extends Date { constructor(){super(Date.now()+1000);} };
  context.$.global.yingBlender.refresh();
  assert.notEqual(packet().snapshot,seen);
  assert.equal(packet().layers[0].samples[1].p[0],1110);
  const caughtUp=packet().snapshot;
  context.$.global.yingBlender.refresh();
  assert.equal(packet().snapshot,caughtUp);
  delete context.Date;
  position.end=[1160,640,200];
  controls["暂停"].onClick();
  assert.equal(task,null);
  comp.selectedLayers=[model,camera];
  controls["烘焙工作区"].onClick();
  assert.equal(task,null);
  assert.equal(packet().layers.length,2);
});

if (process.argv[3] === "return") test("imports reverse motion and PNG into new AE layers",()=>{
  let pos, image, scale, depth = 0;
  context.app.beginUndoGroup=()=>depth++;
  context.app.endUndoGroup=()=>depth--;
  context.ImportOptions=class {constructor(file){this.file=file;}};
  context.app.project.importFile=options=>({file:options.file,width:1920,height:1080});
  comp.layers={
    addNull(){return {property(){return {property(k){return {setValue(){},
      setValuesAtTimes(t,v){if(k==="ADBE Position")pos=v;}};}};}};},
    add(footage){image=footage.file; return {property(){return {property(){return {setValue(v){scale=v;}};}};}};}
  };
  controls["导入 Blender 运动"].onClick();
  assert.ok(pos,Object.values(controls).map(c=>c.text).join(" "));
  assert.ok(Math.abs(pos[2][0]-1160)<0.001);
  controls["导入渲染帧"].onClick();
  assert.ok(image.exists);
  assert.equal(scale[0],100);
  assert.equal(depth,0);
});

test("offset work area reads static axes once and only bakes animated channels",()=>{
  const folder = controls[path.normalize(root)+"/YingBlender"];
  const out = path.join(root,"offset");
  fs.mkdirSync(out,{recursive:true});
  const saved = {...comp}, oldProject = context.app.project, oldPath = folder.text;
  const reads = {axis:0,position:0,constant:0};
  const x=prop(0,2), y=prop(30);
  x.valueAtTime=t=>{reads.position++; return t*fps;};
  y.valueAtTime=()=>{reads.constant++; return 30;};
  x.keyValue=()=>{throw Error("a one-shot bake does not inspect keyframe handles");};
  const position={isSeparationLeader:true,dimensionsSeparated:true,propertyValueType:6412,
    getSeparationFollower(i){reads.axis++;return [x,y][i];}};
  function flat(id,p) {
    const transform=group({"ADBE Position":p,"ADBE Anchor Point":prop([8,6]),
      "ADBE Scale":prop([-80,115]),"ADBE Rotate Z":prop(0)});
    return {id,name:"二维"+id,autoOrient:0,containingComp:comp,...group({"ADBE Transform Group":transform})};
  }
  const child=flat(1,position), parent=flat(2,prop([960,540]));
  child.parent=parent;
  context.PropertyValueType={ThreeD_SPATIAL:6413};
  context.app.project={...oldProject,layerByID:id=>[child,parent][id-1]};
  const count=1200;
  Object.assign(comp,{duration:(count+100)/fps,workAreaStart:100/fps,workAreaDuration:count/fps,selectedLayers:[child,parent]});
  folder.text=out;
  try {
    controls["烘焙工作区"].onClick();
    while(task) {
      const next=task;
      task=null;
      vm.runInContext(next,context);
    }
    const packet=JSON.parse(fs.readFileSync(path.join(out,"ying-scene.json"),"utf8"));
    assert.equal(packet.first,101);
    assert.equal(packet.last,count+100);
    const [animated,fixed]=packet.layers;
    assert.equal(animated.samples.length,count);
    assert.equal(fixed.samples.length,1);
    assert.deepEqual(reads,{axis:2,position:count,constant:1});
    assert.deepEqual(animated.samples[0].a,[8,6,0]);
    assert.deepEqual(animated.samples[0].s,[-80,115,100]);
    assert.deepEqual(animated.samples[0].p.slice(1),[30,0]);
    assert.ok(Math.abs(animated.samples[0].p[0]-100)<1e-8);
    assert.ok(Math.abs(animated.samples[count-1].p[0]-(count+99))<1e-8);
  } finally {
    Object.assign(comp,saved);
    context.app.project=oldProject;
    folder.text=oldPath;
    controls["暂停"].onClick();
  }
});

test("return validates frame numbers, FPS and zoom before creating a layer and batches AE keys",()=>{
  const folder=controls[path.normalize(root)+"/YingBlender"];
  const out=path.join(root,"return"), oldPath=folder.text;
  fs.mkdirSync(out,{recursive:true});
  folder.text=out;
  const created=[];
  let depth=0;
  function create(){
    const keys={};
    const layer={keys,property(){return {property(name){return {
      setValue(v){keys[name]=v;},
      setValuesAtTimes(t,v){assert.ok(!(name in keys));keys[name]=[t,v];}
    };}};}};
    created.push(layer);
    return layer;
  }
  comp.layers={addCamera:create,addNull:create};
  context.app.beginUndoGroup=()=>depth++;
  context.app.endUndoGroup=()=>depth--;
  function send(kind,rate,frames,lens){
    const header=["YING1",context.app.project.file.fsName,comp.id,1920,1080,rate,kind];
    const rows=frames.map(f=>[f,900,500,40,1,2,3,90,110,100,lens].join("\t"));
    fs.writeFileSync(path.join(out,"ying-motion.tsv"),"\uFEFF"+[header.join("\t"),...rows].join("\r\n"));
    controls["导入 Blender 运动"].onClick();
  }
  send("CAMERA","NaN",[1],900);
  send("CAMERA",fps,[3,3],900);
  send("CAMERA",fps,[3],0);
  send("EMPTY",fps,[3.5],0);
  send("EMPTY",fps,[11],0);
  assert.equal(created.length,0);
  send("CAMERA",fps,[3,4],900);
  send("EMPTY",fps,[3,4],0);
  assert.equal(created.length,2);
  const [camera,nullLayer]=created;
  assert.equal(camera.autoOrient,0);
  assert.deepEqual([...camera.keys["ADBE Camera Zoom"][1]],[900,900]);
  assert.deepEqual([...camera.keys["ADBE Position"][0]],[2*comp.frameDuration,3*comp.frameDuration]);
  assert.deepEqual([...nullLayer.keys["ADBE Anchor Point"]],[0,0,0]);
  assert.deepEqual([...nullLayer.keys["ADBE Scale"][1][0]],[90,110,100]);
  assert.equal(nullLayer.startTime,0);
  assert.equal(nullLayer.outPoint,comp.duration);
  assert.equal(depth,0);
  folder.text=oldPath;
});

for (const version of [17,18]) test("AE " + version + " session references survive reordering and reject replacement", ()=>{
  const legacyRoot=path.join(root,"legacy"+version);
  const out=path.join(legacyRoot,"YingBlender");
  fs.mkdirSync(out,{recursive:true});
  const folder = controls[path.normalize(root)+"/YingBlender"];
  folder.text=out;
  const status=controls["请在两端选择同一个联动目录。"];
  const packet=()=>JSON.parse(fs.readFileSync(path.join(out,"ying-scene.json"),"utf8"));
  context.app.version=String(version)+".0";
  context.app.project.file=new File(path.join(legacyRoot,"角色.aep"));
  delete context.app.project.layerByID;
  context.isValid=layer=>!layer.invalid;
  context.PropertyValueType={ThreeD_SPATIAL:6413};
  const axes=[prop(0,100),prop(0,100),prop(0,200)];
  const separated={isSeparationLeader:true, dimensionsSeparated:true, propertyValueType:6413,
    get value(){throw Error("separated position must be read through its followers");},
    getSeparationFollower(i){return axes[i];}};
  const child=layer(11,separated), parent=layer(12,prop([960,540,0])), lens=layer(13,prop([960,540,-1000]),true);
  const parentProps=parent.property("ADBE Transform Group");
  parent.property=name=>name==="ADBE Transform Group"?group({
    "ADBE Position":parentProps.property("ADBE Position"),
    "ADBE Anchor Point":prop([0,0,0]),"ADBE Scale":prop([100,100,100]),
    "ADBE Orientation":prop([0,0,0]),"ADBE Rotate X":prop(0),"ADBE Rotate Y":prop(0),"ADBE Rotate Z":prop(0)
  }):null;
  child.parent=parent;
  const shape=prop({closed:true,vertices:[[1,1],[101,1],[1,101]],
    inTangents:[[0,0],[0,0],[0,0]],outTangents:[[0,0],[0,0],[0,0]]});
  const pathGroup=Object.assign(group({"ADBE Vector Shape":shape}),{matchName:"ADBE Vector Shape - Group"});
  const nested=Object.assign(group({
    "ADBE Vector Transform Group":group({
      "ADBE Vector Anchor":prop([1,1]),"ADBE Vector Position":prop([2,3]),"ADBE Vector Scale":prop([200,100]),
      "ADBE Vector Rotation":prop(0),"ADBE Vector Skew":prop(0)
    }),
    "ADBE Vectors Group":Object.assign(group({1:pathGroup}),{numProperties:1})
  }),{matchName:"ADBE Vector Group",canSetEnabled:true,enabled:true});
  const childGet=child.property;
  child.property=name=>name==="ADBE Root Vectors Group"?Object.assign(group({1:nested}),{numProperties:1}):childGet(name);
  [child,parent,lens].forEach((layer,i)=>{
    Object.defineProperty(layer,"id",{get(){throw Error("legacy host has no Layer.id");}});
    layer.index=i+1;
  });
  comp.layer=()=>{throw Error("no index lookup allowed");};
  comp.selectedLayers=[child,lens,parent];
  controls["图片与贝塞尔路径"].value=true;
  controls["联动所选层"].onClick();
  assert.ok(task,status.text);
  assert.match(status.text,/仅本次会话/);
  const initial=packet();
  assert.equal(initial.layers.length,3);
  assert.equal(new Set(initial.layers.map(l=>l.id)).size,3);
  assert.ok(initial.layers.every(l=>/^session-/.test(l.id)));
  assert.equal(initial.layers[0].parent,initial.layers[1].id);
  assert.equal(initial.layers[0].samples[1].p[0],50);
  assert.deepEqual(initial.layers[0].paths[0].points[1][0],[202,3]);
  assert.equal(initial.layers[0].samples[2].v0,3);
  assert.equal(initial.layers[2].samples[2].zoom,960);
  const replacement=layer(11,prop([500,600,700]));
  replacement.index=1;
  child.index=4;
  child.name="重排后的模型";
  comp.selectedLayers=[replacement];
  axes[0].end=200;
  vm.runInContext(task,context);
  const changed=packet();
  assert.deepEqual(changed.layers.map(l=>l.id),initial.layers.map(l=>l.id));
  assert.equal(changed.layers[0].samples[1].p[0],100);
  assert.notEqual(changed.snapshot,initial.snapshot);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out,"ying-frame.json")))[3],changed.snapshot);
  controls["暂停"].onClick();
  comp.selectedLayers=[child,lens,parent];
  controls["联动所选层"].onClick();
  assert.deepEqual(packet().layers.map(l=>l.id),initial.layers.map(l=>l.id));
  const last=packet();
  child.invalid=true;
  comp.selectedLayers=[replacement];
  const next=task;
  task=null;
  vm.runInContext(next,context);
  assert.equal(task,null);
  assert.match(status.text,/图层已移除/);
  assert.deepEqual(packet(),last);
});
