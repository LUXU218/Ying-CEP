const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../YingAnchors.jsx"), "utf8");

class AVLayer {
  constructor(name, x, y, file="layers.psd") {
    this.name = name;
    this.source = {file:{name:file,fsName:"E:\\folder\\" + file}};
    this.width = 80;
    this.height = 100;
    this.autoOrient = 0;
    this.enabled = true;
    const prop = value => ({value,setValue(next){this.value=next;}});
    this.props = {"ADBE Anchor Point": prop([40,50]),"ADBE Position": prop([x,y]),
      "ADBE Scale":prop([100,100]),"ADBE Rotate Z":prop(0)};
  }
  property(){return {property:k=>this.props[k]};}
  get parent(){return this._parent || null;}
  set parent(next) {
    const p = this.props["ADBE Position"];
    const world = this.parent ? this.parent.sourcePointToComp(p.value) : p.value;
    this._parent = next;
    if (next) {
      const offset = next.sourcePointToComp([0,0]);
      p.value = [world[0]-offset[0],world[1]-offset[1]];
      if (this.breakParenting) p.value[0] += 5;
    } else p.value = world;
  }
  sourcePointToComp([x,y]) {
    const [a,b] = this.props["ADBE Anchor Point"].value;
    const [sx,sy] = this.props["ADBE Scale"].value;
    const [px,py] = this.props["ADBE Position"].value;
    const theta = this.props["ADBE Rotate Z"].value * Math.PI/180;
    const u=(x-a)*sx/100, v=(y-b)*sy/100;
    const point=[px+u*Math.cos(theta)-v*Math.sin(theta),py+u*Math.sin(theta)+v*Math.cos(theta)];
    return this.parent?this.parent.sourcePointToComp(point):point;
  }
}

class CompItem {
  constructor(layers) {
    this.layers=layers;
    layers.forEach((l,i)=>l.index=i+1);
    this.numLayers=layers.length;
    this.width=1920;
    this.height=1080;
  }
  layer(i){return this.layers[i-1];}
}
function execute(layers,ok=true) {
  const result={dialogs:0,alerts:[],begins:0,ends:0};
  class Window {
    add(type,_,text){if(type==="edittext")result.preview=text;return new Window();}
    show(){result.dialogs++;return ok?1:0;}
  }
  const app = {project:{activeItem:new CompItem(layers)},
    beginUndoGroup(){result.begins++;},endUndoGroup(){result.ends++;}};
  vm.runInNewContext(source,{Window, AVLayer, CompItem,AutoOrientType:{NO_AUTO_ORIENT:0},app,alert:m=>result.alerts.push(m)});
  return result;
}
function fixture() {
  const layers = ["face/layers.psd","neck","topwear","front hair","irides-l","eyewhite-l","mouth",
    "earwear","earwear","noise","headwear","earwear-r","ears-r","nose"].map((name,i)=>new AVLayer(name,10+i*4,120-i*12));
  layers[3].props["ADBE Rotate Z"].value=15;
  layers[3].props["ADBE Scale"].value=[-80,110];
  layers[10].locked=true;
  layers[11].props["ADBE Position"].numKeys=2;
  layers[12].props["ADBE Rotate Z"].expressionEnabled=true;
  layers[13].source.file.fsName="E:\\folder\\second.psd";
  return layers;
}
const snapshot = layers => JSON.stringify(layers.map(l=>[l.parent?.name,l.props]));
test("previews before changes and cancellation has no effects",()=>{
  const layers=fixture(), before=snapshot(layers);
  const result=execute(layers,false);
  assert.equal(result.dialogs,1);
  assert.equal(result.begins,0);
  assert.equal(snapshot(layers),before);
});
test("explicit unique parts only, links face and eyes, preserves corners and is idempotent",()=>{
  const layers=fixture();
  const before=layers.map(l=>l.sourcePointToComp([15,30]));
  const result=execute(layers);
  assert.deepEqual(result.alerts,[]);
  assert.equal(result.begins,1);
  assert.equal(result.ends,1);
  assert.equal(layers[0].parent,layers[1]);
  assert.equal(layers[1].parent,layers[2]);
  assert.equal(layers[3].parent,layers[0]);
  assert.equal(layers[4].parent,layers[5]);
  assert.equal(layers[5].parent,layers[0]);
  assert.equal(layers[6].parent,layers[0]);
  assert.equal(layers[0].props["ADBE Anchor Point"].value[1],90);
  for(const layer of layers.slice(7)) assert.equal(layer.parent,null);
  for(const [i,l] of layers.entries()){
    const after=l.sourcePointToComp([15,30]);
    assert.ok(Math.hypot(after[0]-before[i][0],after[1]-before[i][1])<1e-8);
  }
  const after=snapshot(layers);
  assert.equal(execute(layers).begins,0);
  assert.equal(snapshot(layers),after);
});
test("incorrect native parenting restores all pre-edit values",()=>{
  const layers=fixture(), before=snapshot(layers);
  layers[4].breakParenting=true;
  const result=execute(layers);
  assert.equal(result.ends,1);
  assert.match(result.alerts[0],/已恢复原图层/);
  assert.equal(snapshot(layers),before);
});
test("existing rig and full-frame assets are untouched",()=>{
  const layers=[new AVLayer("face",0,0),new AVLayer("hair",0,0),new AVLayer("neck",0,0)];
  layers[1].parent=layers[0];
  layers[2].width=1920;
  layers[2].height=1080;
  const before=snapshot(layers);
  const result=execute(layers);
  assert.equal(result.dialogs,0);
  assert.equal(result.begins,0);
  assert.equal(snapshot(layers),before);
});
test("a later non-PSD child and a hidden duplicate both protect the existing parent",()=>{
  const face=new AVLayer("face",100,100), hair=new AVLayer("hair",100,80);
  const child=new AVLayer("other",0,0,"other.png");
  child.parent=face;
  const layers=[hair,face,new AVLayer("neck",100,110),child];
  const before=snapshot(layers);
  assert.equal(execute(layers).begins,0);
  assert.equal(snapshot(layers),before);
  const duplicate=new AVLayer("脸",100,100);
  duplicate.enabled=false;
  assert.equal(execute([...layers.slice(0,3),duplicate]).begins,0);
});
