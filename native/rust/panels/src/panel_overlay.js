/* AE Localizer UI 1.4.0. No prototype hooks, remote requests, or value changes. */
(function () {
    'use strict';
    if (window.__aelUI140) return;
    window.__aelUI140 = true;
    var pack = /*DICTIONARY*/{};
    var target = pack[0], dict = pack[1] || {};
    var src = document.currentScript && document.currentScript.src, cep = window.__adobe_cep__;
    var refreshType = 'com.aelocalizer.cep.panel.refresh';
    var attrs = ['title','placeholder','aria-label','aria-description','alt','data-tooltip','data-tip','data-hint','data-original-title','data-bs-title'];
    var tags = /^(SCRIPT|STYLE|NOSCRIPT|CODE|PRE|SVG|CANVAS|IFRAME|XMP|TEMPLATE)$/;
    var queue = new Set(), timer = null;
    function skip(el, attribute) {
        while (el && el.nodeType === 1) {
            if (tags.test(el.tagName) || !attribute && /^(TEXTAREA|INPUT)$/.test(el.tagName) || el.isContentEditable || el.getAttribute('contenteditable') !== null && el.getAttribute('contenteditable') !== 'false' || /monaco|ace_editor|CodeMirror/.test(el.className || '')) return true;
            el = el.parentElement;
        }
        return false;
    }
    function translate(value) {
        if (!value || !value.trim()) return value;
        var key = value.trim();
        return Object.prototype.hasOwnProperty.call(dict,key) ? value.replace(key, function () { return dict[key]; }) : value;
    }
    function text(node) {
        if (skip(node.parentElement)) return;
        var old = node.__aelLast140, value = node.nodeValue;
        var original = old && old.last === value ? old.original : value;
        var next = translate(original);
        node.__aelLast140 = next === original ? null : { original: original, last: next };
        if (next !== value) node.nodeValue = next;
    }
    function attributes(node) {
        if (skip(node,true)) return;
        var last = node.__aelAttrs140 || (node.__aelAttrs140 = {});
        attrs.forEach(function (name) {
            var value = node.getAttribute(name), old = last[name];
            if (!value) { delete last[name]; return; }
            var original = old && old.last === value ? old.original : value;
            var next = translate(original);
            if (next === original) delete last[name];
            else last[name] = { original: original, last: next };
            if (value !== next) node.setAttribute(name,next);
        });
    }
    function walk(root) {
        if (root.nodeType === 3) { text(root); return; }
        if (root.nodeType !== 1 || skip(root,true)) return;
        attributes(root);
        var walker = document.createTreeWalker(root,NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,{
            acceptNode: function (node) { return node.nodeType === 1 && skip(node,true) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; }
        },false), node;
        while ((node = walker.nextNode())) { if (node.nodeType === 3) text(node); else attributes(node); }
    }
    function flush() {
        var roots = queue;
        queue = new Set();
        timer = null;
        roots.forEach(function (node) {
            if (!document.documentElement.contains(node)) return;
            // A pending ancestor covers the whole subtree. Check just the parent
            // chain so appending many siblings does not compare every pair.
            for (var parent = node.parentNode; parent; parent = parent.parentNode) {
                if (roots.has(parent)) return;
            }
            walk(node);
        });
    }
    function enqueue(node) {
        queue.add(node);
        if (timer === null) timer = setTimeout(flush, 40);
    }
    // CEP 事件只通知更新。仅解析当前页面已加载的本地覆盖层中的 JSON，不执行文件或事件提供的脚本。
    function readDictionary(restore) {
        if (!/^file:\/\/\/[a-z]:\//i.test(src) || !window.cep || !window.cep.fs) throw new Error('CEP file API unavailable');
        var file = decodeURIComponent(src.split(/[?#]/)[0].slice(8)).replace(/\//g, '\\');
        var fs = window.cep.fs, result = fs.readFile(file);
        if (restore && result.err === fs.ERR_NOT_FOUND && result.err) return {};
        if (result.err) throw new Error('Cannot read overlay: ' + result.err);
        var line = /^    var pack = JSON\.parse\((.+)\);\r?$/m.exec(result.data);
        var data = line && JSON.parse(JSON.parse(line[1]));
        if (!Array.isArray(data) || data[0] !== target || !data[1] || typeof data[1] !== 'object' ||
            Array.isArray(data[1]) || Object.keys(data[1]).some(function (key) { return typeof data[1][key] !== 'string'; })) {
            throw new Error('Unexpected overlay dictionary');
        }
        if (restore) throw new Error('Overlay still installed');
        return data[1];
    }
    function refresh(event) {
        var request;
        try { request = JSON.parse(event.data); }
        catch (error) { console.warn('Invalid localization event', error); return; }
        if (!request || request.target !== target || typeof request.id !== 'string') return;
        var ack = { target: target, id: request.id, senderId: 'overlay', ok: false };
        try {
            dict = readDictionary(request.restore === true);
            walk(document.documentElement);
            ack.ok = true;
        } catch (error) { console.warn('Cannot refresh panel localization', error); }
        cep.dispatchEvent({ type: refreshType + '.result', scope: 'APPLICATION', data: JSON.stringify(ack) });
    }
    function init() {
        walk(document.documentElement);
        var observer = new MutationObserver(function (changes) {
            changes.forEach(function (m) {
                if (m.type === 'childList') Array.prototype.forEach.call(m.addedNodes,enqueue);
                else enqueue(m.target);
            });
        });
        observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true,attributes:true,attributeFilter:attrs});
        if (target && cep && cep.addEventListener) cep.addEventListener(refreshType,refresh);
        window.addEventListener('unload', function () {
            observer.disconnect();
            if (target && cep && cep.removeEventListener) cep.removeEventListener(refreshType,refresh);
            if (timer !== null) clearTimeout(timer);
            queue.clear();
        });
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded',init);else init();
})();
