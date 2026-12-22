"use strict";

const fs = require("fs").promises;
const path = require("path");
const crypto = require("crypto");
const { promisify } = require("util");
const runPowerShell = promisify(require("child_process").execFile);

// ICU Han-Latin readings at each change of syllable in Chinese pinyin order.
const boundaries = `
吖ya 阿a 錒ke 啊a 哎ai 安an 肮ang 凹ao 薁yu 擙ao 丷ba 挀bai 扳ban 邦bang 勹bao 卑bei 棓bang 焙bei 奔ben 伻beng
屄bi 芘pi 彼bi 咇bie 妼bi 边bian 灬biao 憋bie 癿qie 別bie 汃bin 冫bing 癶bo 蕃fan 餑bo 鲌ba 僰bo 擘bai 檗bo 峬bu
鈈pi 廍bu 嚓ca 偲cai 参can 仓cang 撡cao 冊ce 嵾cen 曽ceng 叉cha 芆chai 辿chan 掺can 搀chan 孱can 棎chan 伥chang
抄chao 车che 抻chen 梣cen 訦chen 阷cheng 吃chi 豉shi 欼chi 充chong 漴zhuang 褈chong 抽chou 出chu 歘chua 揣chuai
巛chuan 刅chuang 吹chui 圌chuan 搥chui 旾chun 逴chuo 婥nao 惙chuo 呲ci 匆cong 凑cou 粗cu 汆cuan 崔cui 邨cun
搓cuo 咑da 溚ta 答da 呆dai 丹dan 当dang 刀dao 嘚de 扥den 灯deng 氐di 坻chi 底di 茋zhi 柢di 嗲die 敁dian 刁diao
爹die 楪ye 殜die 丁ding 丟diu 东dong 吺dou 钭tou 陡dou 厾du 耑duan 垖dui 吨dun 镦dui 蹲dun 多duo 妸e 鋨tie 頟e
堨ye 堮e 诶ei 奀en 鞥eng 儿er 发fa 帆fan 匚fang 飞fei 分fen 瞓shui 奮fen 丰feng 覅fiao 仏fo 紑fou 夫fu 旮ga 釓qiu
噶ga 侅gai 甘gan 冈gang 皋gao 戈ge 鉻luo 给gei 根gen 刯geng 工gong 勾gou 估gu 瓜gua 乖guai 关guan 光guang 归gui
丨gun 呙guo 聒gua 鈛guo 哈ha 咍hai 佄han 扞gan 汗han 夯hang 茠hao 诃he 纥ge 何he 隺hu 寉he 黒hei 拫hen 亨heng
珩hang 胻heng 噷hm 叿hong 唝gong 晎hong 齁hou 乎hu 花hua 砉huo 埖hua 枠zui 画hua 怀huai 欢huan 巟huang 灰hui
硊wei 秽hui 昏hun 碈min 睯hun 珲hui 梡hun 吙huo 丌ji 堲ci 揤ji 加jia 戋jian 江jiang 艽jiao 阶jie 杢jiang 刼jie
诘ji 拮jie 桔ju 桝jie 巾jin 坕jing 冂jiong 丩jiu 氿gui 奺jiu 凥ju 姢juan 噘jue 军jun 葰sui 儁jun 咔ka 开kai 刊kan
阚han 瞰kan 忼kang 尻kao 匼ke 剋kei 肎ken 劥keng 空kong 抠kou 扝ku 夸kua 蒯kuai 宽kuan 匡kuang 亏kui 傀gui 煃kui
坤kun 扩kuo 垃la 来lai 兰lan 啷lang 捞lao 仂le 勒lei 肋le 泪lei 崚leng 哩li 俩lia 奁lian 良liang 撩liao 潦lao
獠liao 橑lao 燎liao 毟lie 峛li 挒lie 拎lin 伶ling 溜liu 囖lo 龙long 瞜lou 噜lu 輅he 塶lu 娈luan 掠lue 抡lun 啰luo
呣m 妈ma 埋mai 唛ma 脈mai 嫚man 牤mang 厖pang 恾mang 猫mao 鉚liu 冃mao 嚒me 呅mei 椚men 呇qi 闷men 擝meng 咪mi
宀mian 喵miao 乜mie 民min 黾mian 勄min 名ming 谬miu 摸mo 嬷ma 謨mo 哞mou 毪mu 拏na 腉nai 佴er 奈nai 囡nan 囔nang
孬nao 疒ne 娞nei 恁nen 能neng 嗯n 妮ni 拈nian 娘niang 鸟niao 捏nie 囜nin 宁ning 妞niu 农nong 羺nou 奴nu 奻nuan
疟nue 黁nun 郍nuo 喔o 讴ou 妑pa 拍pai 眅pan 蹒man 瀊pan 乓pang 彷fang 庞pang 抛pao 呸pei 喷pen 匉peng 淜ping
彭peng 丕pi 陂bei 岯pi 囨pian 剽piao 蔈biao 氕pie 姘pin 乒ping 钋po 剖pou 仆pu 七qi 欹yi 欺qi 洓se 砌qi 掐qia
千qian 伣xian 芡qian 呛qiang 悄qiao 苆qie 亲qin 靑qing 綮qi 靘qing 卭qiong 丘qiu 区qu 奍quan 炔gui 缺que 夋qun
呥ran 穣rang 娆rao 惹re 人ren 扔reng 日ri 戎rong 厹rou 邚ru 挼rua 堧ruan 婑rui 瞤run 捼ruo 婼chuo 渃ruo 仨sa
毢sai 三san 桒sang 掻sao 閪se 森sen 僧seng 杀sha 嗄a 廈sha 筛shai 山shan 嶦zhan 擅shan 伤shang 弰shao 奢she
谁shei 申shen 升sheng 尸shi 酾shai 鳲shi 収shou 书shu 刷shua 衰shuai 闩shuan 双shuang 脽shui 吮shun 说shuo
厶si 似shi 寺si 忪song 凁sou 苏su 狻suan 夊sui 孙sun 唆suo 他ta 阘da 榻ta 囼tai 坍tan 汤tang 埫chong 淌tang 夲tao
焘dao 絛tao 忑te 熥teng 螣te 駦teng 剔ti 天tian 瑱zhen 睼tian 旫tiao 帖tie 厅ting 铤ding 艇ting 囲tong 穜zhong
鮦tong 偷tou 凸tu 湍tuan 推tui 吞tun 乇tuo 圫yu 托tuo 柁duo 砣tuo 屲wa 歪wai 弯wan 尢you 尣wang 危wei 隗kui 骩wei
廆gui 徫wei 亹men 斖wei 昷wen 翁weng 挝wo 乌wu 峿yu 洖wu 夕xi 呷ga 虲xia 仙xian 孅qian 廯xian 乡xiang 灱xiao
些xie 心xin 星xing 饧tang 形xing 凶xiong 芎qiong 讻xiong 休xiu 吁xu 欻chua 湑xu 吅xuan 削xue 噱jue 壆xue 坃xun
丫ya 恹yan 阏e 湮yan 掞shan 焔yan 央yang 玚chang 飏yang 幺yao 倻ye 一yi 囙yin 硍xian 訡yin 龈ken 噖yin 窨xun
酳yin 应ying 哟yo 佣yong 优you 込yu 囦yuan 妧wan 沅yuan 曰yue 晕yun 帀za 災zai 兂zan 酂cuo 瓉zan 匨zang 傮zao
则ze 贼zei 怎zen 増zeng 扎zha 夈zhai 枬zhan 辗nian 颭zhan 张zhang 佋zhao 蜇zhe 鍺duo 襵zhe 贞zhen 帧zheng 浈zhen
凧zheng 之zhi 中zhong 州zhou 婤chou 徟zhou 碡du 肘zhou 朱zhu 柷chu 殶zhu 著zhe 蛀zhu 簗liang 鑄zhu 抓zhua 跩zhuai
专zhuan 妆zhuang 隹zhui 椎chui 锥zhui 宒zhun 拙zhuo 乲zi 宗zong 邹zou 租zu 菹ju 葅zu 钻zuan 厜zui 尊zun 嘬chuai
昨zuo 酢cu 蓙zuo 鿫ao 鿃shan 鿬tian 鿭ni 鿔ge 鿕dan 鿴dong 鿵zhi 鿶lang 鿷an 鿺mai`.trim().split(/\s+/);
const compare = new Intl.Collator("zh-CN-u-co-pinyin").compare;
const readings = new Map();
function syllable(char) {
  const cached = readings.get(char);
  if (cached) return cached;
  let lo = 0, hi = boundaries.length;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (compare(char, boundaries[mid][0]) >= 0) lo = mid;
    else hi = mid;
  }
  const value = boundaries[lo].slice(1);
  readings.set(char, value);
  return value;
}

function searchKeys(text) {
  const words = text.replace(/([a-z])([A-Z])/g, "$1 $2").match(/[\u4e00-\u9fff]|[a-zA-Z0-9]+/g) || [];
  let pinYin = "", initials = "";
  for (const word of words) {
    const sound = word.charCodeAt(0) >= 0x4e00 ? syllable(word) : word.toLowerCase();
    pinYin += sound;
    initials += sound[0];
  }
  return { pinYin, initials };
}

// Only the CEP process tree can identify the correct host when several AE instances run.
async function findEditor(pid) {
  const command = `$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$id = ${pid || process.pid}
for ($n = 0; $n -lt 10; $n++) {
  $p = Get-CimInstance Win32_Process -Filter ('ProcessId='+$id)
  if (!$p -or ($created -and $p.CreationDate -gt $created)) { break }
  if ($p.Name -eq 'AfterFX.exe') {
    $ft = if ($p.CreationDate) { $p.CreationDate.ToFileTimeUtc().ToString() } else { '' }
    [PSCustomObject]@{pid=[int]$id;image=$p.ExecutablePath;created=$ft} | ConvertTo-Json -Compress
    exit
  }
  $created, $id = $p.CreationDate, $p.ParentProcessId
}
throw 'AfterFX.exe was not found in the CEP process tree'`;
  const shell = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await runPowerShell(shell, ["-NoProfile", "-NonInteractive", "-Command", command],
    { windowsHide: true, timeout: 5000 });
  const editor = JSON.parse(stdout);
  if (!editor || !Number.isSafeInteger(editor.pid) || editor.pid <= 0) throw new Error("未获取到有效的 AE 进程 ID。");
  if (pid && editor.pid !== pid) throw new Error("当前 AE 进程已变化。");
  return editor;
}

let cachedAeHost;
function resolveCurrentAeHost() {
  if (process.platform !== "win32") return Promise.resolve(null);
  if (!cachedAeHost) {
    cachedAeHost = findEditor().catch(error => {
      cachedAeHost = undefined;
      console.warn("AeLocalizer could not identify parent AfterFX.exe instance", process.execPath, error.message || error);
      return null;
    });
  }
  return cachedAeHost;
}

async function fallbackDirectories(hostPid, version) {
  const { image } = await findEditor(hostPid);
  const parts = /^(\d+)\.\d+/.exec(version);
  if (!parts || !image) throw new Error("无法确定当前 AE 安装目录。");
  const major = Number(parts[1]), year = major + (major < 22 ? 2003 : 2000);
  const docs = path.join(process.env.USERPROFILE, "Documents", "Adobe");
  const prefs = path.join(process.env.APPDATA, "Adobe", "After Effects", parts[0]);
  return {
    install: path.join(path.dirname(image), "Scripts"),
    panels: path.join(prefs, "ScriptUI Panels"),
    user: [path.join(prefs, "Scripts"), path.join(docs, "After Effects", "Scripts"),
      path.join(docs, "After Effects", parts[0], "Scripts"), path.join(docs, "After Effects " + year, "Scripts")],
  };
}

async function scanScripts(dirs) {
  const scripts = [], seen = new Set(), names = new Map();
  async function visit(directory, source, depth, panel) {
    let entries;
    try {
      if (!(await fs.lstat(directory)).isDirectory()) return;
      if (!depth && (await fs.realpath(directory)).toLowerCase() !== directory.toLowerCase()) {
        return console.warn("Skipping redirected AE script directory", directory);
      }
      entries = await fs.readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (!depth && error.code === "ENOENT") return; // Optional AE folders may never have been created.
      if (!depth || !["EACCES", "ENOENT"].includes(error.code)) throw error;
      return console.warn("AeLocalizer could not scan script folder", directory, error.code);
    }
    for (const entry of entries) {
      const { name: fileName } = entry;
      if (entry.isSymbolicLink() || /[\\/:]/.test(fileName)) continue;
      const file = path.join(directory, fileName);
      if (entry.isDirectory()) {
        if (depth < 3 && !/^(startup|shutdown|\(.*\))$|[. ]$/i.test(fileName)) {
          await visit(file, source, depth + 1, panel || /^ScriptUI Panels$/i.test(fileName));
        }
        continue;
      }
      const match = entry.isFile() && /^(.+)\.jsx(?:bin)?$/i.exec(fileName);
      if (!match) continue;
      const name = match[1];
      const key = file.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const id = "script:" + crypto.createHash("sha256").update(key).digest("hex");
      const category = panel ? "scriptui" : "script";
      const script = { id, name, fileName, path: file, source, category, kind: category, ...searchKeys(name) };
      const menu = name.toLowerCase(), previous = names.get(menu);
      if (panel) script.menuUnique = !previous;
      if (previous && previous.menuUnique) previous.menuUnique = false;
      names.set(menu, script);
      scripts.push(script);
    }
  }
  const roots = new Set([dirs.install, ...dirs.user]);
  if (dirs.panels) roots.add(dirs.panels);
  for (const root of roots) {
    const panel = root === dirs.panels;
    if (!path.isAbsolute(root) || path.basename(root).toLowerCase() !== (panel ? "scriptui panels" : "scripts") ||
        root.split(/[\\/]/).includes("..")) throw new Error("AE 脚本目录无效。");
    await visit(path.normalize(root), root === dirs.install ? "安装目录" : "用户目录", 0, panel);
  }
  return scripts.sort((a, b) => compare(a.name, b.name));
}

module.exports = { scanScripts, findEditor, resolveCurrentAeHost, fallbackDirectories, searchKeys };
