const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const { exportBundle } = require("../export.cjs");
const [output, runtime] = process.argv.slice(2);
if (!output || !runtime) throw Error("Pass a scratch directory and directory containing ffmpeg.exe and ffprobe.exe");
const workspace = fs.mkdtempSync(path.join(output, "editors-"));
const ffmpeg = path.join(runtime, "ffmpeg.exe");
const run = (...args) => execFileSync(ffmpeg, ["-loglevel", "error", "-nostdin", ...args], { windowsHide: true });

function mockLegacy(directory, count, expected) {
  const imported = [], marks = [];
  let caption;
  const bin = { children: [] };
  const sequence = {
    name: "测试",
    createCaptionTrack(item) {caption = item.name;return true;},
    markers: {
      getFirstMarker() {return null;},
      createMarker(time) {const marker = {time};marks.push(marker);return marker;}
    }
  };
  const project = {
    activeSequence: sequence, rootItem: {createBin() {return bin;}},
    importFiles(files) {
      imported.push(...files);
      for (const file of files) bin.children.push({name:path.basename(file)});
      bin.children.numItems=bin.children.length;
      return true;
    }
  };
  class File {
    constructor(file) {this.fsName=file; this.exists=fs.existsSync(file);}
    open(){return this.exists;}
    read(){return fs.readFileSync(this.fsName,"utf8");}
    close(){return true;}
  }
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../YingPremiere.jsx"),"utf8"),{
    Folder:{selectDialog(){return {fsName:directory,name:"测试"};}}, File, app:{project},
    confirm(){return true;}, alert(){}
  });
  assert.equal(imported.length, count);
  assert.equal(marks.length, expected);
  assert.match(caption,/\.srt$/);
}

async function mockUxp(directory, count, expected) {
  const buttons = {};
  for (const name of ["choose","import","mark","link","info","status"])
    buttons[name]={addEventListener(_,fn){this.click=fn;}};
  let imported = 0, linked = false;
  const markers = [];
  const collection = {
    getMarkers(){return markers;},
    createAddMarkerAction(name,type,time){return {getName:()=>name,getStart:()=>time};}
  };
  const project = {
    async importFiles(paths){imported=paths.length;return true;},
    async importAllAEComps(file){linked=file==="test.aep";return true;},
    getInsertionBin(){return {};}, getActiveSequence(){return {};},
    lockedAccess(fn){fn();},executeTransaction(fn){fn({addAction(action){markers.push(action);}});return true;}
  };
  const premiere = {Marker:{MARKER_TYPE_COMMENT:'Comment'},Project:{getActiveProject:()=>project},Markers:{getMarkers:()=>collection},
    TickTime:{createWithSeconds:seconds=>({seconds})}};
  const folder = {name:"测试", async getEntry(name){
    const nativePath=path.join(directory,name);
    return {isFile:fs.statSync(nativePath).isFile(),nativePath,read:()=>fs.readFileSync(nativePath,"utf8")};
  }};
  const uxp={storage:{localFileSystem:{getFolder:()=>folder,getFileForOpening:()=>({nativePath:"test.aep"})}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,"../uxp/main.js"),"utf8"),{
    document:{getElementById:id=>buttons[id]},require:id=>id==="uxp"?uxp:premiere
  });
  await buttons.choose.click();
  assert.equal(buttons.import.disabled,false,buttons.status.textContent);
  await buttons.import.click();
  assert.equal(imported,count,buttons.status.textContent);
  await buttons.mark.click();
  await buttons.mark.click();
  assert.equal(markers.length,expected,buttons.status.textContent);
  await buttons.link.click();
  assert.ok(linked);
}

test("two scenes + beats + subtitles + audio + PR bridges",async()=>{
  const movie=path.join(workspace,"渲染.mp4");
  run("-f","lavfi","-i","color=black:size=160x90:r=30:d=1",
    "-f","lavfi","-i","color=white:size=160x90:r=30:d=1",
    "-f","lavfi","-i","aevalsrc='sin(2*PI*90*t)*lt(mod(t+0.25,0.5),0.08)':s=44100:d=2",
    "-filter_complex","[0:v][1:v]concat=n=2:v=1:a=0[vid]","-map","[vid]","-map","2:a",
    "-c:v","libx264","-c:a","aac",movie);
  const job=path.join(workspace,"job.json");
  fs.writeFileSync(job, JSON.stringify({state:"completed",selection:{layers:[{id:3,rangeStart:0.25}]},
    results:[{layerId:3,captions:[{start:0.1,end:0.8,text:"字幕"}]}]}));
  const {directory, manifest, count, markerCount}=await exportBundle({
    workspace,output:workspace,runtime,files:[movie,job],beats:true,split:true,extract:true
  });
  const data=JSON.parse(fs.readFileSync(manifest));
  assert.equal(data.media.length,count);
  assert.equal(data.markers.filter(m=>m.type==="cut"&&m.time===1).length,1);
  assert.ok(data.markers.filter(m=>m.type==="beat").length>=3);
  assert.equal(data.media.filter(m=>m.kind==="video").length,3);
  assert.equal(data.media.filter(m=>m.kind==="audio").length,2);
  const srt = data.media.find(m=>m.kind==="captions");
  assert.match(fs.readFileSync(path.join(directory,srt.name),"utf8"),/00:00:00,350 --> 00:00:01,050/);
  for(const item of data.media.filter(m=>m.kind!=="captions"))
    run("-xerror","-i",path.join(directory,item.name),"-f","null","-");
  mockLegacy(directory,count,markerCount);
  await mockUxp(directory,count,markerCount);
  console.log(JSON.stringify({count,markerCount,markers:data.markers}));
});

test("latest layers are copied without modifying the original", async()=>{
  const dir=path.join(workspace,"layers","任务一");
  fs.mkdirSync(dir,{recursive:true});
  const foreground=path.join(dir,"foreground.png");
  run("-f","lavfi","-i","color=blue@0.5:s=16x16,format=rgba","-frames:v","1",foreground);
  fs.copyFileSync(foreground,path.join(dir,"background.png"));
  const {directory,count}=await exportBundle({workspace,output:workspace});
  assert.equal(count,2);
  assert.deepEqual(fs.readFileSync(foreground),fs.readFileSync(path.join(directory,"002-foreground.png")));
});

test("a job cannot refer to artifacts outside its directory",async()=>{
  const job=path.join(workspace,"layers","foreign.json");
  fs.writeFileSync(job, JSON.stringify({artifacts:[{path:path.join(workspace,"渲染.mp4")}]}));
  await assert.rejects(exportBundle({workspace,output:workspace,files:[job]}),/任务成品必须位于所选任务目录/);
});

const frameName = number => "frame-" + String(number).padStart(8, "0") + ".png";

async function checkSequenceImports(directory, media) {
  const premiereDir = path.join(directory, "Premiere");
  const panel = path.join(premiereDir, "uxp");
  const manifest = JSON.parse(fs.readFileSync(path.join(panel, "manifest.json"), "utf8"));
  assert.match(fs.readFileSync(path.join(panel, manifest.main), "utf8"), /<script src="main\.js"><\/script>/);
  const sequence = media.find(item=>item.kind === "sequence");
  const first = path.join(directory, sequence.firstFrame);
  const regular = media.filter(item=>item.kind !== "sequence").map(item=>path.join(directory, item.name));
  const expected = [
    ...(regular.length ? [{files:regular, numbered:false}] : []),
    {files:[first], numbered:true}
  ];
  const bin = {children:[], getItems(){return this.children;}};
  const calls = [], changes = [];
  function itemFor(file, id) {
    let frameRate = 25;
    return {
      name:path.basename(file), getId:()=>id, getMediaPath:()=>file, getMediaFilePath:()=>file,
      getFootageInterpretation:()=>({frameRate, getFrameRate:()=>frameRate}),
      setOverrideFrameRate(value){changes.push({id, value}); frameRate = value; return 0;},
      createSetOverrideFrameRateAction(value){return ()=>this.setOverrideFrameRate(value);}
    };
  }
  const project = {
    rootItem:{createBin:()=>bin}, getInsertionBin:()=>bin,
    importFiles(files, suppress, target, numbered) {
      assert.equal(suppress, false);
      assert.equal(target, bin);
      calls.push({files:Array.from(files), numbered});
      for (const file of files) bin.children.push(itemFor(file, bin.children.length));
      bin.children.numItems = bin.children.length;
      return true;
    },
    lockedAccess(fn){fn();},
    executeTransaction(fn){fn({addAction:action=>action()}); return true;}
  };
  class File {
    constructor(file) {
      this.fsName = path.normalize(file);
      this.exists = fs.existsSync(file);
      this.length = this.exists ? fs.statSync(file).size : 0;
    }
    open(){return this.exists;}
    read(){return fs.readFileSync(this.fsName, "utf8");}
    close(){return true;}
  }
  class Folder {
    static selectDialog(){return new Folder(directory);}
    constructor(folder){this.fsName = folder; this.exists = fs.existsSync(folder); this.name = path.basename(folder);}
    getFiles(){return fs.readdirSync(this.fsName).map(name=>new File(path.join(this.fsName, name)));}
  }
  let message;
  vm.runInNewContext(fs.readFileSync(path.join(premiereDir, "legacy/YingPremiere.jsx"), "utf8"), {
    File, Folder, app:{project}, alert(text){message = text;}
  });
  assert.deepEqual(calls, expected);
  assert.deepEqual(changes, [{id:regular.length, value:sequence.frameRate}]);
  assert.doesNotMatch(message, /核对帧率/);

  calls.length = changes.length = 0;
  // 素材箱里已有相同路径的素材。UXP 只能修改这次新增的剪辑。
  bin.children = [itemFor(first, 0)];
  const buttons = {};
  for (const id of ["choose","import","mark","link","info","status"])
    buttons[id] = {addEventListener(_, fn){this.click = fn;}};
  function entry(nativePath) {
    const stat = fs.statSync(nativePath);
    return {
      name:path.basename(nativePath), nativePath, isFile:stat.isFile(), isFolder:stat.isDirectory(),
      read:()=>fs.readFileSync(nativePath, "utf8"), getEntry:name=>entry(path.join(nativePath, name)),
      getEntries:()=>fs.readdirSync(nativePath).map(name=>entry(path.join(nativePath, name)))
    };
  }
  const uxp = {storage:{localFileSystem:{getFolder:()=>entry(directory)}}};
  const premiere = {Project:{getActiveProject:()=>project}, FolderItem:{cast:value=>value}, ClipProjectItem:{cast:value=>value}};
  vm.runInNewContext(fs.readFileSync(path.join(panel, "main.js"), "utf8"), {
    document:{getElementById:id=>buttons[id]}, require:id=>id==="uxp" ? uxp : premiere
  });
  await buttons.choose.click();
  assert.equal(buttons.import.disabled, false, buttons.status.textContent);
  await buttons.import.click();
  assert.equal(buttons.status.textContent, "已导入当前素材箱");
  assert.deepEqual(calls, expected);
  assert.deepEqual(changes, [{id:regular.length + 1, value:sequence.frameRate}]);
}

test("a 300-frame matte keeps numbered RGBA frames, source timing and one sequence entry", async()=>{
  const task = path.join(workspace, "抠图");
  const alpha = path.join(task, "layer-3", "alpha");
  fs.mkdirSync(alpha, {recursive:true});
  // 红、绿通道分别保存帧索引的低、高字节，方便解码后检查顺序和重复帧。
  run("-f", "lavfi", "-i", "nullsrc=s=16x16:r=30000/1001,format=rgba,geq=r=mod(N\\,256):g=floor(N/256):b=100:a=128",
    "-frames:v", "300", "-pix_fmt", "rgba", "-start_number", "1", path.join(alpha, "frame-%08d.png"));
  const first = path.join(alpha, frameName(1));
  const still = path.join(task, "背景.png");
  fs.copyFileSync(first, still);
  const frameRate = 30000 / 1001;
  const artifact = {mediaType:"sequence", path:"layer-3/alpha/" + frameName(1), frames:300, frameRate, start:2, duration:10.01};
  fs.writeFileSync(path.join(task, "job.json"), JSON.stringify({state:"completed", results:[
    {artifacts:[artifact], captions:[{start:0, end:1, text:"测试字幕"}]}
  ]}));
  const {directory, manifest, count} = await exportBundle({workspace, output:workspace, files:[still, task, first], fps:24});
  const data = JSON.parse(fs.readFileSync(manifest, "utf8"));
  assert.equal(count, 3);
  assert.equal(data.fps, 24);
  assert.deepEqual(data.media.map(m=>m.kind), ["image", "sequence", "captions"]);
  const sequence = data.media[1];
  assert.deepEqual(sequence, {kind:"sequence", name:"002-matte/frame-00000001.png", firstFrame:"002-matte/frame-00000001.png",
    frames:300, frameRate, start:2, duration:10.01, alpha:true});
  const tsv = fs.readFileSync(path.join(directory, "ying.tsv"), "utf8").split("\n");
  assert.equal(tsv[2], ["sequence", sequence.name, 300, frameRate, "alpha", 2, 10.01].join("\t"));
  const folder = path.dirname(path.join(directory, sequence.name));
  assert.deepEqual(fs.readdirSync(folder).sort(), Array.from({length:300}, (_, i)=>frameName(i+1)));
  for (const n of [1, 150, 300]) {
    assert.deepEqual(fs.readFileSync(path.join(folder, frameName(n))), fs.readFileSync(path.join(alpha, frameName(n))));
  }
  const pixels = run("-xerror", "-framerate", "30000/1001", "-start_number", "1",
    "-i", path.join(folder, "frame-%08d.png"), "-pix_fmt", "rgba", "-f", "rawvideo", "pipe:1");
  assert.equal(pixels.length, 300 * 16 * 16 * 4);
  for (let i = 0; i < 300; i++) {
    const offset = i * 16 * 16 * 4;
    assert.deepEqual([...pixels.subarray(offset, offset + 4)], [i % 256, Math.floor(i / 256), 100, 128]);
  }
  await checkSequenceImports(directory, data.media);
});

test("a missing, empty or out-of-task matte frame rejects the entire bundle", async()=>{
  const task = path.join(workspace, "残缺序列");
  const alpha = path.join(task, "alpha");
  fs.mkdirSync(alpha, {recursive:true});
  const first = path.join(alpha, frameName(1));
  run("-f", "lavfi", "-i", "color=red@0.5:s=16x16,format=rgba", "-frames:v", "1", first);
  fs.copyFileSync(first, path.join(alpha, frameName(3)));
  const job = path.join(task, "job.json");
  const artifact = {mediaType:"sequence", path:first, frames:3, frameRate:25};
  const before = fs.readdirSync(workspace).sort();
  async function reject(overrides, message) {
    fs.writeFileSync(job, JSON.stringify({artifacts:[{...artifact, ...overrides}]}));
    await assert.rejects(exportBundle({workspace, output:workspace, files:[job]}), message);
    assert.deepEqual(fs.readdirSync(workspace).sort(), before);
  }
  await reject({}, /缺少第 2 帧.*frame-00000002\.png/);
  await reject({path:"../alpha/" + frameName(1)}, /任务成品必须位于所选任务目录/);
  await reject({frames:0}, /帧数/);
  await reject({frameRate:0}, /帧率/);
  fs.writeFileSync(path.join(alpha, frameName(2)), "");
  await reject({}, /Alpha.*frame-00000002\.png/);
  fs.copyFileSync(first, path.join(alpha, frameName(2)));
  await reject({frames:4}, /缺少第 4 帧/);
  await reject({frames:2}, /实际帧数/);
});

test("a sequence-only bundle imports with no empty ordinary batch", async()=>{
  const task = path.join(workspace, "纯序列");
  fs.mkdirSync(task);
  run("-f", "lavfi", "-i", "color=green@0.5:s=16x16,format=rgba", "-frames:v", "2", path.join(task, "frame-%08d.png"));
  const artifact = {mediaType:"sequence", path:frameName(1), frames:2, frameRate:24};
  fs.writeFileSync(path.join(task, "job.json"), JSON.stringify({artifacts:[artifact]}));
  const {directory, manifest, count} = await exportBundle({workspace, output:workspace, files:[task]});
  const {media} = JSON.parse(fs.readFileSync(manifest, "utf8"));
  assert.equal(count, 1);
  assert.equal(media[0].duration, 2/24);
  await checkSequenceImports(directory, media);
});

test("coincident cuts and beats mix sample by sample, including overlaps, gaps and clipping", async()=>{
  const job = path.join(workspace, "同时刻提示音.json");
  const cuts = [0.01, 0.06, 0.07, 0.081];
  const beats = [0.01, 0.05, 0.08, 0.2, 0.200001, 0.200002, 0.200003];
  const rate = 24000, length = 480;
  const expected = new Int32Array(4800 + length);
  for (const [times, freq] of [[cuts, 1760], [beats, 880]]) {
    for (const time of times) {
      const start = Math.round(time * rate);
      for (let i = 0; i < length; i++)
        expected[start + i] += Math.round(11000 * Math.sin(2 * Math.PI * freq * i / rate) * (1 - i / length));
    }
  }
  assert.ok(Math.max(...expected) > 32767 && Math.min(...expected) < -32768);
  for (const results of [[{cuts}, {markers:beats}], [{markers:beats}, {cuts}]]) {
    fs.writeFileSync(job, JSON.stringify({results}));
    const {directory, manifest, markerCount} = await exportBundle({workspace, output:workspace, files:[job]});
    const data = JSON.parse(fs.readFileSync(manifest, "utf8"));
    assert.equal(fs.existsSync(path.join(directory, "Premiere")), false);
    assert.equal(markerCount, cuts.length + beats.length);
    assert.deepEqual(data.markers.filter(m=>m.time === 0.01).map(m=>m.type).sort(), ["beat", "cut"]);
    const wav = fs.readFileSync(path.join(directory, data.media[0].name));
    assert.equal(wav.readUInt32LE(24), rate);
    assert.equal(wav.readUInt32LE(40), expected.length * 2);
    assert.equal(wav.length, 44 + expected.length * 2);
    for (let i = 0; i < expected.length; i++)
      assert.equal(wav.readInt16LE(44 + 2 * i), Math.min(32767, Math.max(-32768, expected[i])), "sample " + i);
  }
});
