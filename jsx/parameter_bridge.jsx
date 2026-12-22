// 参数桥脚本:由本程序写入请求(AE 经 AfterFX.exe -r 执行,或后续 CEP 桥);
// 移植自 After-Effects-Plugin-Localizer(MIT License,Copyright (c) 2026 verse)。
(function(){
    var request=@@REQUEST@@,result={changed:0},lib=null,done=[],instanceDone=[];
    // Tells the program AE entered this script and how far it got, so a timeout can name the step it stopped at.
    function stage(name){try{var mark=new File(new File(request.output).parent.fsName+'/started');if(mark.open('w')){mark.write(name);mark.close();}}catch(markError){}}

    function permitted(){return new File(request.permit).exists&&new Date().getTime()<request.expires;}
    function quoted(s){return '"'+String(s).replace(/\\/g,'\\\\').replace(/"/g,'\\"').replace(/\r/g,'\\r').replace(/\n/g,'\\n').replace(/[\x00-\x1f]/g,function(c){return '\\u'+('0000'+c.charCodeAt(0).toString(16)).slice(-4);})+'"';}
    function projectToken(){var source=app.project.file?app.project.file.fsName:'unsaved',hash=2166136261;for(var i=1;i<=app.project.numItems;i++)source+='|'+app.project.item(i).id;for(var j=0;j<source.length;j++){hash^=source.charCodeAt(j);hash+=(hash<<1)+(hash<<4)+(hash<<7)+(hash<<8)+(hash<<24);}return (hash>>>0).toString(16);}
    function selectionState(c){
        var rows=[];
        if(!(c instanceof CompItem))return {compId:null,layers:[]};
        var layers=c.selectedLayers;
        for(var i=0;i<layers.length;i++){var l=layers[i];rows.push({index:l.index,id:typeof l.id==='number'?l.id:null,name:String(l.name)});}
        rows.sort(function(a,b){return a.index-b.index;});return {compId:c.id,layers:rows};
    }
    function selectionJson(s){var rows=[];for(var i=0;i<s.layers.length;i++){var l=s.layers[i];rows.push('{"index":'+l.index+',"id":'+l.id+',"name":'+quoted(l.name)+'}');}return '{"compId":'+s.compId+',"layers":['+rows.join(',')+']}';}
    function effectCatalog(){
        var list=app.effects,rows=[];
        for(var i=0;i<list.length;i++){
            if(!permitted())throw new Error('请求已取消');
            var entry=list[i];
            var category=entry.category?String(entry.category):'';
            if(!category||!entry.matchName||!entry.displayName)continue;
            rows.push('{"matchName":'+quoted(entry.matchName)+',"displayName":'+quoted(entry.displayName)+',"category":'+quoted(category)+'}');
        }
        return rows;
    }
    function effectFilter(names) {
        var result = {};
        for (var i = 0; i < names.length; i++) result['$' + names[i]] = true;
        return result;
    }
    function registeredEffectTitles(names, aliases) {
        var titles = {};
        if (!(names instanceof Array) || !names.length || !app.effects) return titles;
        var allowed = effectFilter(names), list = app.effects;
        // An instance name can have been renamed in the project. Use the
        // installed effect's registered title for the verified match name.
        for (var i = 0; i < list.length; i++) {
            var entry = list[i], match = String(entry.matchName || '');
            var name = String(entry.displayName || '').replace(/^\s+|\s+$/g, '');
            if (!match || !name) continue;
            var key = '$' + match;
            if (allowed[key]) {
                if (typeof titles[key] === 'undefined') titles[key] = name;
                else if (titles[key] !== name) titles[key] = null;
            }
        }
        for (var nativeMatchName in aliases) {
            if (!Object.prototype.hasOwnProperty.call(aliases, nativeMatchName)) continue;
            var nativeKey = '$' + nativeMatchName, canonicalKey = '$' + aliases[nativeMatchName];
            if (!allowed[nativeKey] || !allowed[canonicalKey]) continue;
            if (typeof titles[nativeKey] === 'undefined') titles[nativeKey] = titles[canonicalKey];
            if (typeof titles[canonicalKey] === 'undefined') titles[canonicalKey] = titles[nativeKey];
        }
        return titles;
    }
    function selectedEffects(comp, selection) {
        var rows = [], references = {};
        for (var i = 0; i < selection.layers.length; i++) {
            if (!permitted()) throw new Error('请求已取消');
            var layer = selection.layers[i];
            var stack = comp.layer(layer.index).property('ADBE Effect Parade');
            if (!stack) continue;
            var layerEffects = references[layer.index] = [];
            for (var j = 1; j <= stack.numProperties; j++) {
                if (!permitted()) throw new Error('请求已取消');
                var effect = stack.property(j);
                layerEffects.push(effect);
                rows.push({
                    compId: selection.compId, layerIndex: layer.index, layerId: layer.id, layerName: layer.name,
                    effectIndex: j, matchName: String(effect.matchName), name: String(effect.name)
                });
            }
        }
        return {rows: rows, references: references};
    }
    function readSearchSession() {
        $.global.AeLocalizerEffectSearch = null;
        var comp = app.project.activeItem, selected = selectionState(comp), layers = [];
        for (var i = 0; i < selected.layers.length; i++) layers.push(comp.layer(selected.layers[i].index));
        result.effects = effectCatalog();
        var inspected = selectedEffects(comp, selected);
        result.instances = inspected.rows;
        result.selectionSnapshot = selected;
        result.projectToken = request.requestId;
        // Separate projects can share the same path, item IDs and layer names. Keep the original
        // AE objects in the script engine so a later edit can check their identity and validity.
        $.global.AeLocalizerEffectSearch = {
            token: request.requestId, comp: comp, layers: layers, effects: inspected.references
        };
    }
    function sameAeReference(original, current) {
        try {
            return isValid(original) && original === current;
        } catch (invalidObject) {
            // AE can throw when a retained scripting reference outlives the native object.
            return false;
        }
    }
    function matchesEffectSnapshot(reference, row) {
        try {
            // AE can return different JavaScript wrappers for one live effect and invalidate
            // the retained reference when that effect is deleted or its group is rebuilt.
            return isValid(reference) && reference.propertyIndex === row.effectIndex &&
                String(reference.matchName) === row.matchName && String(reference.name) === row.name;
        } catch (invalidObject) {
            return false;
        }
    }
    function checkedSearchSelection(comp, read) {
        if (!(comp instanceof CompItem) || !request.projectToken || !read || read.token !== request.projectToken ||
                !sameAeReference(read.comp, comp)) {
            throw new Error('工程或合成已变化，请重新打开快速找效果');
        }
        var selected = selectionState(comp), snapshot = request.selectionSnapshot;
        if (!snapshot || selectionJson(selected) !== selectionJson(snapshot) || read.layers.length !== selected.layers.length) {
            throw new Error('选中的图层已变化，请重新打开快速找效果');
        }
        for (var i = 0; i < selected.layers.length; i++) {
            if (!sameAeReference(read.layers[i], comp.layer(selected.layers[i].index))) {
                throw new Error('选中的图层已变化，请重新打开快速找效果');
            }
        }
        return selected;
    }
    function removeSearchEffect() {
        var operation = request.operations[0];
        if (request.operations.length !== 1 || !operation || !(operation.stack instanceof Array)) {
            throw new Error('请求的效果实例无效');
        }
        var read = $.global.AeLocalizerEffectSearch, comp = app.project.activeItem;
        var selected = checkedSearchSelection(comp, read), inspected = selectedEffects(comp, selected);
        var current = inspected.rows, layerRows = [];
        for (var i = 0; i < current.length; i++) {
            if (current[i].layerIndex === operation.layerIndex) layerRows.push(current[i]);
        }
        var index = operation.effectIndex, expected = operation.stack;
        if (!layerRows[index - 1] || layerRows.length !== expected.length) {
            throw new Error('图层效果已变化，请重新打开快速找效果');
        }
        var target = layerRows[index - 1], identical = 0;
        for (var j = 0; j < layerRows.length; j++) {
            var row = layerRows[j], previous = expected[j];
            if (!previous || row.matchName !== previous.matchName || row.name !== previous.name) {
                throw new Error('图层效果已变化，请重新打开快速找效果');
            }
            if (row.matchName === target.matchName && row.name === target.name) identical++;
        }
        // Reordering two identical entries would otherwise leave the same snapshot.
        if (identical > 1) throw new Error('同一图层有两个名称完全相同的效果，请先在 AE 中给要删除的效果改名');
        var originalStack = read.effects && read.effects[operation.layerIndex];
        var original = originalStack && originalStack[index - 1];
        if (!matchesEffectSnapshot(original, target)) {
            throw new Error('图层效果已变化，请重新打开快速找效果');
        }
        var layer = comp.layer(target.layerIndex);
        if (layer.locked) throw new Error('请先解锁图层「' + target.layerName + '」');
        if (!permitted()) throw new Error('请求已取消');
        app.beginUndoGroup('删除效果');
        try {
            original.remove();
            result.changed = 1;
        } finally {
            app.endUndoGroup();
        }
        // Removing a property can invalidate AE references to other effects in the same group.
        read.effects = null;
        var remaining = selectedEffects(comp, selected);
        read.effects = remaining.references;
        result.instances = remaining.rows;
    }
    function applySearchEffect(){
        var match=request.operations[0],active=app.project.activeItem;
        if(request.operations.length!==1||typeof match!=='string'||!match)throw new Error('请求的效果标识无效');
        if(!(active instanceof CompItem))throw new Error('请先在 AE 中打开一个合成');
        checkedSearchSelection(active, $.global.AeLocalizerEffectSearch);
        var layers=active.selectedLayers;
        if(!layers.length)throw new Error('请先在合成中选中要添加效果的图层');
        var available=false,catalog=app.effects;
        for(var i=0;i<catalog.length;i++){
            if(catalog[i].category&&String(catalog[i].matchName)===match){available=true;break;}
        }
        if(!available)throw new Error('当前 AE 已无法使用这个效果');
        var targets=[],added=[];
        for(var j=0;j<layers.length;j++){
            var stack=layers[j].property('ADBE Effect Parade');
            if(layers[j].locked||!stack||!stack.canAddProperty(match))throw new Error('所选图层「'+layers[j].name+'」不能添加这个效果');
            targets.push(layers[j]);
        }
        if(!permitted())throw new Error('请求已取消');
        app.beginUndoGroup('添加效果');
        try{
            for(var k=0;k<targets.length;k++){
                if(!permitted())throw new Error('请求已取消');
                var effects=targets[k].property('ADBE Effect Parade'),index=effects.numProperties+1;
                added.push({layer:targets[k],index:index});
                var inserted=effects.addProperty(match);
                if(!inserted||String(inserted.matchName)!==match)throw new Error('添加效果后核对失败');
                added[added.length-1].index=inserted.propertyIndex;
                result.changed++;
            }
        }catch(addError){
            result.applyRollbackFailed=0;
            for(var n=added.length-1;n>=0;n--){
                try{
                    var applied=added[n],stack=applied.layer.property('ADBE Effect Parade');
                    if(stack.numProperties<applied.index)continue;
                    var entry=stack.property(applied.index);
                    if(!entry||String(entry.matchName)!==match)throw new Error('新增效果的身份已变化');
                    entry.remove();
                }catch(removeError){result.applyRollbackFailed++;}
            }
            result.changed=result.applyRollbackFailed;
            throw addError;
        }finally{app.endUndoGroup();}
        if(request.collectAddedParameters===true&&permitted()){
            var addedRead={remaining:1024,until:Math.min(request.expires-250,new Date().getTime()+350)};
            result.parameters=[];
            try{
                for(var a=0;a<added.length;a++){
                    var addedStack=added[a].layer.property('ADBE Effect Parade');
                    var addedEffect=addedStack.property(added[a].index);
                    if(!addedEffect||String(addedEffect.matchName)!==match)throw new Error('新增效果无法重新确认');
                    collectEffectParameters(addedEffect,true,addedRead);
                }
            }catch(readError){result.parameters=null;}
        }
    }
    function checkReadBudget(budget) {
        if (budget && (budget.remaining-- <= 0 || new Date().getTime() >= budget.until)) {
            throw new Error('已达到参数读取上限');
        }
    }
    function collectParameter(matchName,param,nested,budget,parameters,checkAllowed){
        if(checkAllowed&&!checkAllowed())throw new Error('请求已取消');
        checkReadBudget(budget);
        var name=param.name;
        if(name)parameters.push({id:'['+quoted(matchName)+','+quoted(param.matchName)+']',name:String(name)});
        if(nested&&param.propertyType!==PropertyType.PROPERTY){
            for(var child=1;child<=param.numProperties;child++)collectParameter(matchName,param.property(child),true,budget,parameters,checkAllowed);
        }
    }
    function collectEffectParameters(effect,nested,budget,parameters,checkAllowed){
        if(!parameters){parameters=result.parameters;checkAllowed=permitted;}
        var matchName=effect.matchName, count=effect.numProperties;
        for(var paramIndex=1;paramIndex<=count;paramIndex++){
            collectParameter(matchName,effect.property(paramIndex),nested,budget,parameters,checkAllowed);
        }
    }
    function collectParameters(layer,nested,allowed,language){
        if(!permitted())throw new Error('请求已取消');
        var effects=layer.property('ADBE Effect Parade');if(!effects)return;
        for(var effectIndex=1;effectIndex<=effects.numProperties;effectIndex++){
            if(!permitted())throw new Error('请求已取消');
            var effect=effects.property(effectIndex);
            var key='$' + String(effect.matchName);
            if(allowed&&!allowed[key])continue;
            if(result.observedEffects)result.observedEffects[key]=true;
            if(!language||language[key])collectEffectParameters(effect,nested);
        }
    }

    function watchLeaseLive(path) {
        try {
            var lease = new File(path);
            var modified = lease.exists && lease.modified;
            var age = modified && new Date().getTime() - modified.getTime();
            return Boolean(modified && age >= -2000 && age < 12000);
        } catch (unavailable) { return false; }
    }
    function readLayerId(layer) {
        try {
            var id = layer.id;
            return typeof id === 'number' ? '$' + id : '';
        } catch (unsupported) { return ''; }
    }
    function watchBudgetReady(budget) {
        return budget.remaining > 0 && new Date().getTime() < budget.until;
    }
    function matchPreviousWatchLayer(entry, previous, index, budget) {
        if (typeof entry.prior !== 'undefined') return true;
        if (!previous || entry.id) {
            entry.prior = previous ? previous.ids[entry.id] || null : null;
            return true;
        }
        var rows = previous.layers, layer = entry.row.layer;
        if (entry.nextPrior === 0 && rows[index] && sameAeReference(rows[index].layer, layer)) {
            entry.prior = rows[index];
            return true;
        }
        // Older builds lack Layer.id. Resume the reference search after a reordering.
        while (entry.nextPrior < rows.length) {
            if (!watchBudgetReady(budget)) return false;
            budget.remaining--;
            var old = rows[entry.nextPrior++];
            if (sameAeReference(old.layer, layer)) {
                entry.prior = old;
                return true;
            }
        }
        entry.prior = null;
        return true;
    }
    function sampleEffectWatch(scan, previous, allowed, budget, includeExisting) {
        var snapshot = scan.snapshot, candidates = scan.candidates;
        while (scan.index <= scan.layerCount) {
            if (!watchBudgetReady(budget)) return false;
            if (!scan.layer) {
                budget.remaining--;
                var layer = snapshot.comp.layer(scan.index), id = readLayerId(layer);
                var stack = layer.property('ADBE Effect Parade');
                scan.layer = {row: {layer: layer, counts: {}, tracked: {}}, id: id, nextPrior: 0,
                              stack: stack, effectCount: stack ? stack.numProperties : 0,
                              nextEffect: 1, instances: {}};
            }
            var entry = scan.layer, row = entry.row, instances = entry.instances;
            if (!matchPreviousWatchLayer(entry, previous, scan.index - 1, budget)) return false;
            while (entry.nextEffect <= entry.effectCount) {
                if (!watchBudgetReady(budget)) return false;
                budget.remaining--;
                var effect = entry.stack.property(entry.nextEffect++), key = '$' + effect.matchName;
                if (!allowed[key]) continue;
                if (!instances[key]) instances[key] = [];
                instances[key].push(effect);
            }
            for (var name in instances) {
                if (!Object.prototype.hasOwnProperty.call(instances, name)) continue;
                var current = row.counts[name] = instances[name].length;
                if (!previous && !includeExisting) continue; // Default: baseline only.
                var oldCount = entry.prior ? entry.prior.counts[name] || 0 : 0;
                var oldTracks = entry.prior && entry.prior.tracked[name] || [];
                // The effect group's wrappers can change when an instance is added or removed.
                // Compare counts by match name and keep only the surviving confirmed additions.
                var tracked = Math.max(0, oldTracks.length + current - oldCount);
                if (tracked) {
                    var tracks = row.tracked[name] = current < oldCount ? [] : oldTracks.slice();
                    for (var j = 0; j < tracked; j++) {
                        if (!tracks[j]) tracks[j] = {parameters: [], initial: !previous, complete: false};
                        candidates.push({key: name, effect: instances[name][current - tracked + j], readback: tracks[j]});
                    }
                }
            }
            snapshot.layers.push(row);
            if (entry.id) snapshot.ids[entry.id] = row;
            scan.layer = null;
            scan.index++;
        }
        return true;
    }
    function parameterJson(parameters) {
        var entries = [];
        for (var i = 0; i < parameters.length; i++) {
            var row = parameters[i];
            entries.push('{"id":'+quoted(row.id)+',"name":'+quoted(row.name)+'}');
        }
        return entries;
    }
    function observedJson(effects) {
        var entries = [];
        for (var key in effects) {
            if (Object.prototype.hasOwnProperty.call(effects, key)) entries.push(quoted(key.slice(1)));
        }
        return entries.join(',');
    }
    function effectTitlesJson(observed, titles) {
        var entries = [];
        for (var key in observed) {
            if (Object.prototype.hasOwnProperty.call(observed, key) && titles[key]) {
                entries.push('{"matchName":'+quoted(key.slice(1))+',"name":'+quoted(titles[key])+'}');
            }
        }
        return entries.join(',');
    }
    function watchPathIsAbsolute(path) {
        if (typeof path !== 'string') return false;
        // ExtendScript can parse a slash inside a regexp character class as a delimiter.
        var normalized = path.replace(/\\/g, '/');
        if (normalized.slice(0, 2) === '//') {
            var components = normalized.slice(2).split('/');
            return Boolean(components[0] && components[1]);
        }
        return /^[a-z]:/i.test(normalized) && normalized.charAt(2) === '/';
    }
    function startEffectWatch() {
        var watch = request.watch;
        if (!watch || typeof watch.token !== 'string' || !/^[a-f0-9]{32}$/.test(watch.token) ||
                !watchPathIsAbsolute(watch.lease) || !watchPathIsAbsolute(watch.output) ||
                watch.output === watch.lease || !(watch.effects instanceof Array) || !watchLeaseLive(watch.lease)) {
            throw new Error('新增效果观察请求无效或已过期');
        }
        var allowed = effectFilter(watch.effects);
        var language = watch.languageFilter instanceof Array ? effectFilter(watch.languageFilter) : allowed;
        var titles = registeredEffectTitles(watch.titleFilter, watch.effectAliases || {});
        var old = $.global.AeLocalizerEffectWatch;
        if (old) old.stop();

        var snapshot = null, scan = null, sequence = 0, task = null, nextCandidate = 0;
        var listener = {token: watch.token, stop: stop, tick: tick};
        function stop() {
            snapshot = null;
            scan = null;
            if ($.global.AeLocalizerEffectWatch === listener) $.global.AeLocalizerEffectWatch = null;
            if (task !== null) {
                try { app.cancelTask(task); } catch (unavailable) {}
                task = null;
            }
            try {
                var output = new File(watch.output);
                if (output.exists) output.remove();
            } catch (unavailable) {}
        }
        // Send ASCII across the legacy ExternalObject string boundary. The
        // payload remains normal JSON; the watch lease path uses UTF-16 hex.
        function hexUnit(c) { return ('0000'+c.charCodeAt(0).toString(16)).slice(-4); }
        var leaseHex = watch.lease.replace(/[\s\S]/g, hexUnit);
        function publish(status, parameters, observed) {
            var next = sequence + 1;
            var body = '{"token":'+quoted(watch.token)+',"sequence":'+next+
                       ',"state":'+quoted(status)+',"observedEffects":['+observedJson(observed)+
                       '],"effectTitles":['+effectTitlesJson(observed, titles)+
                       '],"parameters":['+parameterJson(parameters).join(',')+']}';
            body = body.replace(/[^\x00-\x7f]/g, function(c){return '\\u'+hexUnit(c);});
            if (identityLib.watchReport(leaseHex, watch.token, body) !== 1) return false;
            sequence = next;
            return true;
        }
        function tick() {
            if ($.global.AeLocalizerEffectWatch !== listener) return;
            if (!watchLeaseLive(watch.lease)) { stop(); return; }
            var status = 'waiting', parameters = [], observed = {};
            try {
                var project = app.project, comp = project && project.activeItem;
                // Observing a different composition invalidates the old baseline, even if its read fails.
                if (snapshot && !sameAeReference(snapshot.comp, comp)) {
                    snapshot = null;
                    nextCandidate = 0;
                }
                if (comp instanceof CompItem && !project.renderQueue.rendering) {
                    // Read a large composition over several ticks. A revision
                    // change invalidates the partial pass before it can be used.
                    var revision = project.revision;
                    if (!scan || typeof revision !== 'number' || scan.revision !== revision ||
                            !sameAeReference(scan.snapshot.comp, comp)) {
                        scan = {snapshot: {comp: comp, layers: [], ids: {}}, candidates: [], revision: revision,
                                index: 1, layerCount: comp.numLayers, layer: null, complete: false};
                    }
                    var budget = {remaining: 6000, until: new Date().getTime() + 75};
                    if (!scan.complete) scan.complete = sampleEffectWatch(scan, snapshot, allowed, budget, watch.includeExisting === true);
                    if (!sameAeReference(comp, app.project.activeItem) || revision !== app.project.revision) {
                        scan = null;
                    } else if (!scan.complete) {
                        status = 'reading';
                    } else {
                        snapshot = scan.snapshot;
                        status = 'watching';
                        var candidates = scan.candidates, count = candidates.length;
                        nextCandidate = count ? nextCandidate % count : 0;
                        // A large effect may consume the available time. Start after it on the next tick.
                        for (var i = 0; i < count && watchBudgetReady(budget); i++) {
                            var candidate = candidates[nextCandidate], rows = [];
                            nextCandidate = (nextCandidate + 1) % count;
                            if (!language[candidate.key]) continue;
                            if (candidate.readback.initial && candidate.readback.complete) continue;
                            try {
                                collectEffectParameters(candidate.effect, true, budget, rows, null);
                                candidate.readback.parameters = rows;
                                candidate.readback.complete = true;
                            } catch (unavailable) {
                                if (rows.length > candidate.readback.parameters.length) candidate.readback.parameters = rows;
                            }
                        }
                        // A full scan may consume the last operation. Give the
                        // confirmed candidates the next tick while the revision holds.
                        if (!count || i > 0 || typeof revision !== 'number') scan = null;
                        var seen = {};
                        for (var c = 0; c < count; c++) {
                            // Persist the identity established by the effect stack even if
                            // the native property list is empty or incomplete.
                            observed[candidates[c].key] = true;
                            var saved = candidates[c].readback.parameters;
                            for (var p = 0; p < saved.length; p++) {
                                var key = saved[p].id + '\x1f' + saved[p].name;
                                if (seen[key]) continue;
                                seen[key] = true;
                                parameters.push(saved[p]);
                            }
                        }
                    }
                } else {
                    scan = null;
                }
            } catch (unavailable) { scan = null; } // Keep the last complete baseline after an interrupted read.
            if (!watchLeaseLive(watch.lease)) { stop(); return; }
            try { return publish(status, parameters, observed); } catch (unavailable) { return false; }
        }
        $.global.AeLocalizerEffectWatch = listener;
        try {
            var initialReport = tick();
            if ($.global.AeLocalizerEffectWatch !== listener) throw new Error('新增效果观察许可已过期');
            if (!initialReport) throw new Error('AE 无法写入自动监听结果');
            // A queued call belonging to an older lease must not sample for the replacement.
            var call = "if($.global.AeLocalizerEffectWatch&&$.global.AeLocalizerEffectWatch.token==='"+
                watch.token+"')$.global.AeLocalizerEffectWatch.tick()";
            var registered = app.scheduleTask(call, 750, true);
            if (typeof registered !== 'number' || !isFinite(registered) || registered <= 0 ||
                    Math.floor(registered) !== registered) throw new Error('AE 未确认新增效果观察任务');
            task = registered;
        } catch (failure) {
            stop();
            throw failure;
        }
    }
    try{
        if(!permitted())throw new Error('请求已过期或取消，未执行');
        // Older ExtendScript engines do not guarantee a global JSON object. Parse only our helper's fixed record.
        var identityLib=new ExternalObject('lib:'+request.identityHelper),rawIdentity=String(identityLib.identity());
        var im=/^\{"pid":([0-9]+),"creationTime":"([0-9a-f]{16})","image":"((?:[^"\\\x00-\x1f]|\\u[0-9a-f]{4})*)"\}$/.exec(rawIdentity);
        if(!im)throw new Error('无法确认实际 AE 进程身份，未执行请求');
        var actual={pid:Number(im[1]),creationTime:im[2],image:im[3].replace(/\\u([0-9a-f]{4})/g,function(_,hex){return String.fromCharCode(parseInt(hex,16));})};
        function sameHost(a,b){return a&&b&&a.pid===b.pid&&a.creationTime===b.creationTime&&String(a.image).replace(/\\/g,'/').toLowerCase()===String(b.image).replace(/\\/g,'/').toLowerCase();}
        if(!sameHost(actual,request.targetHost))return;
        result.hostIdentity=actual;stage('start');
        var scriptVersion=String(app.version),versionMatches=scriptVersion===request.hostVersion;
        var aliases=request.hostVersionAliases||[];
        for(var vi=0;!versionMatches&&vi<aliases.length;vi++)versionMatches=scriptVersion===aliases[vi];
        if((request.hostVersion===null&&request.action!=='addEffect')||
            (request.hostVersion!==null&&!versionMatches))
            throw new Error('AE 构建不匹配（预期 '+request.hostVersion+'，脚本返回 '+scriptVersion.substring(0,48)+'）');
        if(request.qaProjects){var owned=false;for(var qi=0;qi<request.qaProjects.length;qi++)if(app.project.file&&app.project.file.fsName.toLowerCase()===new File(request.qaProjects[qi]).fsName.toLowerCase())owned=true;if(!owned)throw new Error('验证只能操作软件自有QA工程');}
        if(request.action!=='effectSearch'&&request.action!=='watchEffects'&&app.project.renderQueue.rendering){
            if (request.action === 'applyEffect' || request.action === 'removeEffect') {
                throw new Error('请停止渲染后再操作图层效果');
            }
            throw new Error('请停止渲染后再修改参数名称');
        }
        if(request.action==='instanceCatalog'||request.action==='instanceNames'){
            stage('instances');result.projectToken=projectToken();result.instances=[];
            for(var ci=1;ci<=app.project.numItems;ci++){
                if(!permitted())throw new Error('请求已取消');
                var c=app.project.item(ci);if(!(c instanceof CompItem))continue;
                for(var li=1;li<=c.numLayers;li++){
                    var layer=c.layer(li),parade=layer.property('ADBE Effect Parade');if(!parade)continue;
                    for(var ei=1;ei<=parade.numProperties;ei++){
                        var fx=parade.property(ei),lid=typeof layer.id==='number'?layer.id:null;
                        result.instances.push({compId:c.id,layerIndex:li,layerId:lid,layerName:String(layer.name),effectIndex:ei,matchName:String(fx.matchName),name:String(fx.name)});
                    }
                }
            }
            if(request.action==='instanceNames'){
                if(!request.projectToken||request.projectToken!==result.projectToken)throw new Error('工程已切换，请重新应用效果名称');
                var targets=[];
                for(var oi=0;oi<request.operations.length;oi++){
                    var op=request.operations[oi],target=null,hostLayer=null;
                    for(var ic=1;ic<=app.project.numItems;ic++)if(app.project.item(ic).id===op.compId){
                        var hostComp=app.project.item(ic);
                        for(var il=1;il<=hostComp.numLayers;il++){
                            var candidate=hostComp.layer(il);
                            if(op.layerId!==null?candidate.id===op.layerId:(il===op.layerIndex&&String(candidate.name)===op.layerName)){hostLayer=candidate;break;}
                        }
                        break;
                    }
                    if(hostLayer){var hostParade=hostLayer.property('ADBE Effect Parade');if(hostParade&&op.effectIndex<=hostParade.numProperties)target=hostParade.property(op.effectIndex);}
                    if(!target||String(target.matchName)!==op.matchName||String(target.name)!==op.before)throw new Error('效果实例已移动或被改名，未覆盖');
                    targets.push(target);
                }
                try{
                    if(targets.length)app.beginUndoGroup('AE 效果标题汉化');
                    for(var ti=0;ti<targets.length;ti++){
                        if(!permitted()||projectToken()!==request.projectToken)throw new Error('请求已取消或工程已切换');
                        var change=request.operations[ti];
                        if(String(targets[ti].name)!==change.before||String(targets[ti].matchName)!==change.matchName)throw new Error('效果标题在写入前发生变化');
                        instanceDone.push({target:targets[ti],before:change.before,after:change.after});targets[ti].name=change.after;
                        if(String(targets[ti].name)!==change.after)throw new Error('效果标题写入回读不一致');
                        result.changed++;
                    }
                }finally{if(targets.length)app.endUndoGroup();}
            }
        }else if(request.action==='watchEffects'){
            stage('collect');
            startEffectWatch();
        }else if(request.action==='effectSearch'){
            stage('collect');
            readSearchSession();
        }else if(request.action==='applyEffect'){
            stage('addEffect');
            applySearchEffect();
        }else if(request.action==='removeEffect'){
            stage('removeEffect');
            removeSearchEffect();
        }else if(request.action==='addEffect'){
            stage('addEffect');result.skipped=0;
            var match=request.operations[0],title=request.operations.length>1?request.operations[1]:'',active=app.project.activeItem;
            if(request.operations.length<1||request.operations.length>2||typeof match!=='string'||!match||typeof title!=='string')throw new Error('请求的效果标识无效');
            if(!(active instanceof CompItem))throw new Error('请先在 AE 中打开一个合成');
            var chosen=active.selectedLayers;
            if(!chosen.length)throw new Error('请先在合成中选中要添加效果的图层');
            app.beginUndoGroup('添加效果');
            try{
                for(var ai=0;ai<chosen.length;ai++){
                    var stack=chosen[ai].property('ADBE Effect Parade');
                    if(!stack||!stack.canAddProperty(match)){result.skipped++;continue;}
                    // AE 2021 titles a new effect with the plug-in's own name even after its effects list was renamed:
                    // give it the name AE's list shows now (title), as later versions do by themselves.
                    var added=stack.addProperty(match);if(title&&added&&String(added.name)!==title)added.name=title;
                    result.changed++;
                }
            }finally{app.endUndoGroup();}
            if(!result.changed)throw new Error('所选图层不能添加这个效果（可能是摄像机、灯光或效果未加载）');
        }else if(request.action==='catalog'||request.action==='selection'){
            stage('collect');result.projectToken=projectToken();
            result.readScope=request.readScope||'project';
            if(result.readScope!=='selected'&&result.readScope!=='project'&&result.readScope!=='composition')throw new Error('未知参数读取范围');
            result.parameters=[];
            if(result.readScope==='selected'){
                result.selectionSnapshot=selectionState(app.project.activeItem);
                if(request.action==='catalog'&&result.selectionSnapshot.compId!==null){
                    var selectedComp=app.project.activeItem;
                    for(var si=0;si<result.selectionSnapshot.layers.length;si++)collectParameters(selectedComp.layer(result.selectionSnapshot.layers[si].index));
                }
                if(projectToken()!==result.projectToken||selectionJson(selectionState(app.project.activeItem))!==selectionJson(result.selectionSnapshot))throw new Error('读取期间工程或选中图层发生变化，请重新读取参数');
            }else if(result.readScope==='composition'&&request.action==='catalog'){
                var activeComp=app.project.activeItem;
                if(!(activeComp instanceof CompItem))throw new Error('请先在 AE 中打开要补译的合成');
                var activeCompId=activeComp.id;
                result.observedEffects={};
                var allowed=request.effectFilter instanceof Array?effectFilter(request.effectFilter):null;
                var language=request.languageFilter instanceof Array?effectFilter(request.languageFilter):null;
                for(var activeLayer=1;activeLayer<=activeComp.numLayers;activeLayer++){
                    collectParameters(activeComp.layer(activeLayer),true,allowed,language);
                }
                result.effectTitles=effectTitlesJson(result.observedEffects,
                    registeredEffectTitles(request.titleFilter,request.effectAliases||{}));
                var currentComp=app.project.activeItem;
                if(projectToken()!==result.projectToken||!(currentComp instanceof CompItem)||currentComp.id!==activeCompId)throw new Error('读取期间工程或当前合成发生变化，请重新补译');
                result.selectionSnapshot={compId:activeCompId,layers:[]};
            }else if(request.action==='catalog'){
                for(var itemIndex=1;itemIndex<=app.project.numItems;itemIndex++){
                    var comp=app.project.item(itemIndex);if(!(comp instanceof CompItem))continue;
                    for(var layerIndex=1;layerIndex<=comp.numLayers;layerIndex++)collectParameters(comp.layer(layerIndex));
                }
            }
        }else{
          if(request.action!=='codec'&&(!request.projectToken||request.projectToken!==projectToken()))throw new Error('工程已切换，请重新读取参数后再应用');
          if(request.action==='codec'&&request.operations.length)throw new Error('编码查询不能修改参数');
          stage('loadHelper');lib=new ExternalObject('lib:'+request.helper);
          stage('configure');
          if(request.adapter){var a=request.adapter;result.codec=lib.setLabel('configure',a.flt,a.tdb,a.layout,a.codec);if(request.action!=='codec'&&result.codec!==(a.encoding==='utf8'?1:2))throw new Error('编码核验不匹配');}
          if(request.operations.length)stage('labels');
          for(var i=0;i<request.operations.length;i++){
            if(!permitted())throw new Error('请求已取消');
            var op=request.operations[i];
            if(typeof op.afterPf==='string'&&typeof op.beforeDisplay==='string')lib.setLabel(op.address,op.guid,op.parent,op.before,op.after,op.afterPf,op.beforeDisplay);
            else lib.setLabel(op.address,op.guid,op.parent,op.before,op.after);
            done.push(op);result.changed++;
          }
        }
    }catch(e){
        result.error=String(e);result.rollbackFailed=result.applyRollbackFailed||0;
        for(var ij=instanceDone.length-1;ij>=0;ij--){var prior=instanceDone[ij];try{var current=String(prior.target.name);if(current!==prior.after&&current!==prior.before)throw new Error('实例回滚守卫不符');prior.target.name=prior.before;if(String(prior.target.name)!==prior.before)throw new Error('实例回滚回读不符');}catch(instanceRollback){result.rollbackFailed++;}}
        for(var j=done.length-1;j>=0;j--){var prev=done[j];try{if(typeof prev.afterPf==='string'&&typeof prev.beforeDisplay==='string')lib.setLabel(prev.address,prev.guid,prev.parent,prev.afterPf,prev.beforeDisplay,prev.before,prev.after);else lib.setLabel(prev.address,prev.guid,prev.parent,prev.after,prev.before);}catch(rollback){result.rollbackFailed++;}}
    }
    stage('result');
    var file=new File(request.output);file.encoding='UTF-8';
    if(file.open('w')){
        var entries=result.parameters?parameterJson(result.parameters):[];
        var instanceEntries=[];if(result.instances)for(var ri=0;ri<result.instances.length;ri++){var row=result.instances[ri];instanceEntries.push('{"compId":'+row.compId+',"layerIndex":'+row.layerIndex+',"layerId":'+row.layerId+',"layerName":'+quoted(row.layerName)+',"effectIndex":'+row.effectIndex+',"matchName":'+quoted(row.matchName)+',"name":'+quoted(row.name)+'}');}
        file.write('{"hostIdentity":'+(result.hostIdentity?'{"pid":'+result.hostIdentity.pid+',"creationTime":'+quoted(result.hostIdentity.creationTime)+',"image":'+quoted(result.hostIdentity.image)+'}':'null')+',"changed":'+result.changed+',"requestId":'+quoted(request.requestId||'')+',"action":'+quoted(request.action)+(result.codec?',"codec":'+result.codec:'')+(typeof result.skipped==='number'?',"skipped":'+result.skipped:'')+(result.projectToken?',"projectToken":'+quoted(result.projectToken):'')+(result.readScope?',"readScope":'+quoted(result.readScope):'')+(result.selectionSnapshot?',"selectionSnapshot":'+selectionJson(result.selectionSnapshot):'')+(result.effects?',"effects":['+result.effects.join(',')+']':'')+(result.instances?',"instances":['+instanceEntries.join(',')+']':'')+(result.observedEffects?',"observedEffects":['+observedJson(result.observedEffects)+']':'')+(result.effectTitles?',"effectTitles":['+result.effectTitles+']':'')+(result.parameters?',"parameters":['+entries.join(',')+']':'')+(result.error?',"error":'+quoted(result.error)+',"rollbackFailed":'+result.rollbackFailed:'')+'}');file.close();
    }
})();
