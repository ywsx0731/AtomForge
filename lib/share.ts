/**
 * 公开分享页查看器（对标 atoms.dev 的 share page）：
 * 顶栏（项目名 / 版本切换 / 页签 / 全屏运行 / 创作同款）+ 沙箱 iframe 预览
 * （预览注入 localStorage 持久化垫片，应用数据按 slug 存在查看器本地）
 * + 只读代码树（真实多文件，旧版本回退虚拟拆分 + .wiki.md）+ 渲染好的应用文档。
 * 输出自包含 HTML，全部数据以 JSON 注入，版本切换纯前端完成。
 */

import { APP_STORE_SHIM_JS, type VirtualFile } from "@/lib/files";

export type ViewerVersion = {
  v: number;
  /** 完整应用 HTML（iframe srcdoc） */
  html: string;
  /** 服务端准备好的文件列表（含 .wiki.md，若有） */
  files: VirtualFile[];
  /** 服务端预渲染的 wiki HTML（无文档时为空串） */
  wikiHtml: string;
};

export type ViewerPayload = {
  name: string;
  slug: string;
  current: number;
  versions: ViewerVersion[];
};

export function viewerHtml(p: ViewerPayload): string {
  return `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.name)} · AtomForge</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#0a0a0b;color:#d4d4d4;font:14px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;height:100vh;display:flex;flex-direction:column}
  a{text-decoration:none}
  header{display:flex;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid #27272a;flex-wrap:wrap;flex-shrink:0}
  .logo{color:#a78bfa;font-weight:600;font-size:13px;white-space:nowrap}
  .logo:hover{color:#c4b5fd}
  .name{color:#fafafa;font-weight:600;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:32vw}
  select{background:#18181b;color:#d4d4d4;border:1px solid #2c2c30;border-radius:8px;padding:4px 8px;font-size:12px;outline:none;cursor:pointer}
  .tabs{display:flex;gap:4px}
  .tab{border:none;background:none;color:#737373;font:inherit;font-size:13px;padding:5px 12px;border-radius:8px;cursor:pointer}
  .tab:hover{background:#18181b;color:#d4d4d4}
  .tab.on{background:#202027;color:#fff}
  .spacer{flex:1}
  .btn{border:1px solid #2c2c30;background:#18181b;color:#d4d4d4;font:inherit;font-size:12px;padding:5px 12px;border-radius:8px;cursor:pointer;white-space:nowrap}
  .btn:hover{background:#202027}
  .btn.primary{background:#7c5cff;border-color:#7c5cff;color:#fff;font-weight:500}
  .btn.primary:hover{opacity:.9}
  .btn:disabled{opacity:.5;cursor:default}
  main{flex:1;min-height:0;display:flex}
  .pane{flex:1;min-width:0;display:none}
  .pane.on{display:flex}
  iframe{flex:1;border:none;background:#fff;width:100%}
  /* 代码页签 */
  .tree{width:200px;flex-shrink:0;overflow:auto;border-right:1px solid #27272a;padding:8px 6px;font-size:12px}
  .trow{display:flex;align-items:center;gap:6px;padding:5px 8px;border-radius:7px;color:#8b8b93;cursor:pointer;white-space:nowrap}
  .trow:hover{background:#18181b}
  .trow.on{background:rgba(124,92,255,.16);color:#c4b5fd}
  .tdir{color:#737373;font-weight:500}
  .trow .lines{margin-left:auto;font-size:10px;color:#4b4b55}
  .codewrap{flex:1;min-width:0;overflow:auto;background:#0d0d11}
  .codeinner{display:flex;min-width:100%;width:max-content}
  .gutter{position:sticky;left:0;background:#0d0d11;border-right:1px solid #1c1c22;padding:12px 8px 12px 0;text-align:right;color:#3f3f4a;font:11px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre;user-select:none}
  pre.code{margin:0;padding:12px 16px;font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;color:#c9c9d1;white-space:pre}
  .rohint{font-size:11px;color:#5b5b66}
  /* 文档页签 */
  .doc{flex:1;overflow:auto;padding:32px 20px 80px}
  .doc-inner{max-width:720px;margin:0 auto}
  .doc h1,.doc h2,.doc h3{color:#fafafa;line-height:1.3;margin:1.6em 0 .5em}
  .doc h1{font-size:24px;margin-top:0}
  .doc h2{font-size:19px;border-bottom:1px solid #27272a;padding-bottom:6px}
  .doc h3{font-size:16px}
  .doc code{background:#1c1c1f;border:1px solid #2c2c30;border-radius:5px;padding:1px 6px;font-size:.88em;font-family:ui-monospace,monospace;color:#c4b5fd}
  .doc pre{background:#141416;border:1px solid #27272a;border-radius:10px;padding:14px 16px;overflow:auto}
  .doc pre code{background:none;border:none;padding:0;color:#a1a1aa}
  .doc ul{padding-left:1.3em}
  .doc p{margin:.6em 0}
  .muted{color:#737373}
</style></head><body>
<header>
  <a class="logo" href="${esc(`${process.env.PUBLIC_BASE_URL ?? ""}/`)}" target="_blank" rel="noopener">⚛ AtomForge</a>
  <span class="name" id="name"></span>
  <select id="ver"></select>
  <div class="tabs" id="tabs">
    <button class="tab on" data-tab="preview">预览</button>
    <button class="tab" data-tab="code">代码</button>
    <button class="tab" data-tab="doc">文档</button>
  </div>
  <span class="spacer"></span>
  <span class="rohint" id="hint"></span>
  <button class="btn" id="full">⛶ 全屏运行</button>
  <button class="btn primary" id="fork">✦ 创作同款</button>
</header>
<main>
  <div class="pane on" id="pane-preview"><iframe id="frame" title="应用预览" sandbox="allow-scripts allow-forms allow-modals allow-popups"></iframe></div>
  <div class="pane" id="pane-code">
    <div class="tree" id="tree"></div>
    <div class="codewrap"><div class="codeinner"><div class="gutter" id="gutter"></div><pre class="code" id="code"></pre></div></div>
  </div>
  <div class="pane" id="pane-doc"><div class="doc"><div class="doc-inner" id="doc"></div></div></div>
</main>
<script type="application/json" id="payload">${json(p)}</script>
<script>
var P = JSON.parse(document.getElementById("payload").textContent);
/* 应用数据持久化：预览 iframe 是沙箱（origin 为 null），注入存储垫片后数据经
   postMessage 回传到本页，按 slug 存进 localStorage，刷新/切版本后回灌 */
var AF_SHIM = ${JSON.stringify(APP_STORE_SHIM_JS)};
function storeKey() { return "af_store:p/" + P.slug; }
function injectStore(html) {
  var snap = {};
  try { snap = JSON.parse(localStorage.getItem(storeKey()) || "{}"); } catch (e) {}
  var cfg = JSON.stringify({ ns: "p/" + P.slug, mode: "bridge", snapshot: snap }).replace(/</g, "\\u003c");
  return "<script>window.__AF_STORE_CONFIG__=" + cfg + ";" + AF_SHIM + "</" + "script>" + html;
}
window.addEventListener("message", function (e) {
  var d = e.data;
  if (!d || d.__af_store !== 1 || typeof d.data !== "object") return;
  try { localStorage.setItem(storeKey(), JSON.stringify(d.data)); } catch (err) {}
});
var verIdx = 0;
for (var i = 0; i < P.versions.length; i++) if (P.versions[i].v === P.current) verIdx = i;

var $ = function (id) { return document.getElementById(id); };
var frame = $("frame"), tree = $("tree"), gutter = $("gutter"), codeEl = $("code"), docEl = $("doc"), hint = $("hint");
var activePath = null;

$("name").textContent = P.name;
document.title = P.name + " · AtomForge";

var sel = $("ver");
for (var i = P.versions.length - 1; i >= 0; i--) {
  var o = document.createElement("option");
  o.value = i;
  o.textContent = "v" + P.versions[i].v + (P.versions[i].v === P.current ? "（当前）" : "");
  sel.appendChild(o);
}
sel.value = verIdx;
sel.onchange = function () { verIdx = +sel.value; activePath = null; render(); };

$("full").onclick = function () { window.open("/p/" + P.slug + "/raw", "_blank"); };

$("fork").onclick = function () {
  var b = $("fork");
  if (b.disabled) return;
  b.disabled = true;
  b.textContent = "创作中…";
  fetch("/api/p/" + P.slug + "/fork", { method: "POST" })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (d && d.id) location.href = "/project/" + d.id;
      else throw new Error((d && d.error) || "复制失败");
    })
    .catch(function () {
      b.disabled = false;
      b.textContent = "✦ 创作同款";
      hint.textContent = "复制失败，请稍后重试";
    });
};

document.querySelectorAll(".tab").forEach(function (t) {
  t.onclick = function () {
    document.querySelectorAll(".tab").forEach(function (x) { x.classList.remove("on"); });
    t.classList.add("on");
    ["preview", "code", "doc"].forEach(function (k) {
      $("pane-" + k).classList.toggle("on", k === t.dataset.tab);
    });
  };
});

function cur() { return P.versions[verIdx]; }

function render() {
  frame.srcdoc = injectStore(cur().html);
  buildTreeEl();
  if (!activePath) activePath = cur().files.length ? cur().files[0].path : null;
  showFile();
  docEl.innerHTML = cur().wikiHtml || '<p class="muted">该版本没有附带项目文档。</p>';
}

/* 文件树（目录可嵌套：根文件在前，目录按名排序、默认展开） */
function buildTreeEl() {
  tree.innerHTML = "";
  appendNodes(tree, makeTree(cur().files), 0);
}

function makeTree(files) {
  return makeTreeRel(files.map(function (f) { return { path: f.path, rel: f.path, content: f.content }; }));
}
/* rel 只用于逐层分组；节点始终携带完整 path（showFile 按它定位文件） */
function makeTreeRel(items) {
  var nodes = [];
  var dirs = {};
  var order = [];
  items.forEach(function (f) {
    var i = f.rel.indexOf("/");
    if (i === -1) { nodes.push({ type: "file", name: f.rel, path: f.path, content: f.content }); return; }
    var d = f.rel.slice(0, i);
    if (!dirs[d]) { dirs[d] = []; order.push(d); }
    dirs[d].push({ path: f.path, rel: f.rel.slice(i + 1), content: f.content });
  });
  order.sort().forEach(function (d) {
    nodes.push({ type: "dir", name: d, path: d, children: makeTreeRel(dirs[d]) });
  });
  return nodes;
}

function appendNodes(container, nodes, depth) {
  nodes.forEach(function (n) {
    if (n.type === "dir") {
      var head = document.createElement("div");
      head.className = "trow tdir";
      if (depth) head.style.paddingLeft = (8 + depth * 14) + "px";
      head.textContent = "▼ " + n.name + "/";
      container.appendChild(head);
      appendNodes(container, n.children, depth + 1);
      return;
    }
    var el = document.createElement("div");
    el.className = "trow" + (n.path === activePath ? " on" : "");
    if (depth) el.style.paddingLeft = (8 + depth * 14) + "px";
    var nm = document.createElement("span");
    nm.textContent = n.name;
    var l = document.createElement("span");
    l.className = "lines";
    l.textContent = n.content.split("\\n").length + " 行";
    el.appendChild(nm); el.appendChild(l);
    el.onclick = function () { activePath = n.path; buildTreeEl(); showFile(); };
    container.appendChild(el);
  });
}

function showFile() {
  var f = null;
  cur().files.forEach(function (x) { if (x.path === activePath) f = x; });
  if (!f) { gutter.textContent = ""; codeEl.textContent = ""; return; }
  var lines = f.content.split("\\n");
  gutter.textContent = lines.map(function (_, i) { return i + 1; }).join("\\n");
  codeEl.textContent = f.content;
  hint.textContent = f.path === ".wiki.md"
    ? "智能体生成的项目文档（只读）"
    : f.path.indexOf(".atomforge/") === 0
      ? "项目元数据（只读，随对话与版本自动更新）"
      : "智能体生成的应用代码（只读）";
}

render();
</script></body></html>`;
}

/** 注入 <script type="application/json">：转义 < 防止应用代码里的 </script> 提前闭合标签 */
function json(p: ViewerPayload): string {
  return JSON.stringify(p).replace(/</g, "\\u003c");
}

function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
