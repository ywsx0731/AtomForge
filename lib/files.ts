/**
 * 文件工具：
 * - 真实多文件项目（新版）：assemblePreview 组装为可预览单文档，buildTree 递归建树。
 * - 旧版单文件项目的虚拟拆分兼容：splitHtml 把内联 style/script 拆为 index.html /
 *   css / js 展示，assembleFiles 重组回完整 HTML。约束：split → assemble（无编辑）
 *   必须逐字节还原原文。
 *
 * 拆分方式：index.html 中每个被拆出的位置替换为真实的引用标签（与常规多文件项目
 * 一致，代码查看时三个文件各自完整可读）：
 *   <style…>…</style>   → <link… rel="stylesheet" href="css/style.css">
 *   <script…>…</script> → <script… src="js/app.js"></script>
 * 原标签的属性原样保留在引用标签上，重组时按路径定位并还原为内联标签。
 */

export type VirtualFile = { path: string; content: string };

export const INDEX_HTML = "index.html";

type Extracted = { path: string; tag: "style" | "script"; attrs: string; content: string };

/** 提取内联 <style> 与无 src 的 <script>；外链（CDN）与过短的块原样保留 */
function extractBlocks(html: string): { html: string; blocks: Extracted[] } {
  const blocks: Extracted[] = [];
  let styleNo = 0;
  let scriptNo = 0;

  let out = html.replace(
    /<style\b([^>]*)>([\s\S]*?)<\/style>/gi,
    (whole, attrs: string, css: string) => {
      if (css.trim().length < 20) return whole;
      styleNo += 1;
      const path = styleNo === 1 ? "css/style.css" : `css/style-${styleNo}.css`;
      blocks.push({ path, tag: "style", attrs, content: css });
      return `<link${attrs} rel="stylesheet" href="${path}">`;
    },
  );

  out = out.replace(
    /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
    (whole, attrs: string, js: string) => {
      if (/\bsrc\s*=/i.test(attrs)) return whole; // CDN 外链保留在 index.html
      if (js.trim().length < 20) return whole;
      scriptNo += 1;
      const path = scriptNo === 1 ? "js/app.js" : `js/app-${scriptNo}.js`;
      blocks.push({ path, tag: "script", attrs, content: js });
      return `<script${attrs} src="${path}"></script>`;
    },
  );

  return { html: out, blocks };
}

/** 单文件 HTML → 虚拟文件列表（index.html 恒在首位） */
export function splitHtml(html: string): VirtualFile[] {
  const { html: skeleton, blocks } = extractBlocks(html);
  return [
    { path: INDEX_HTML, content: skeleton },
    ...blocks.map((b) => ({ path: b.path, content: b.content })),
  ];
}

/** 文件列表 → 完整单文件 HTML（无编辑时与 splitHtml 的输入逐字节一致） */
export function assembleFiles(files: VirtualFile[]): string {
  const index = files.find((f) => f.path === INDEX_HTML);
  if (!index) return files.map((f) => f.content).join("\n");

  let html = index.content;
  for (const f of files) {
    if (f.path === INDEX_HTML) continue;
    const escPath = f.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const isCss = f.path.startsWith("css/");
    // 拆分时生成的形式是 <link{attrs} rel="stylesheet" href="path"> /
    // <script{attrs} src="path"></script>，m[1] 即原内联标签的属性（逐字节还原）
    const refRe = isCss
      ? new RegExp(`<link\\b([^>]*?)\\srel="stylesheet"\\s*href="${escPath}"([^>]*)>`, "i")
      : new RegExp(`<script\\b([^>]*?)\\ssrc="${escPath}"([^>]*)></script>`, "i");
    const m = html.match(refRe);
    if (!m) continue;
    const attrs = m[1];
    const tag = isCss ? "style" : "script";
    const replacement = `<${tag}${attrs}>${f.content}</${tag}>`;
    html = html.replace(refRe, replacement.replace(/\$/g, "$$$$"));
  }
  // 未匹配的残余引用标签（对应文件被删除等极端情况）直接清除，避免死链接残留
  html = html.replace(/<link\b[^>]*href="css\/[^"]*"[^>]*>/gi, "");
  html = html.replace(/<script\b[^>]*src="js\/[^"]*"[^>]*><\/script>/gi, "");
  return html;
}

/**
 * 文件列表 → 可预览单文档：以 index.html 为底，把引用到的本地 css/js
 * 内联回去（按 href/src 值定位，标签属性保留；未被引用的文件不内联）。
 * 预览 iframe srcDoc、发布 raw、fork 都消费这个组装结果。
 */
export function assemblePreview(files: VirtualFile[]): string {
  const index = files.find((f) => f.path === INDEX_HTML);
  if (!index) return files.map((f) => f.content).join("\n");

  let html = index.content;
  for (const f of files) {
    if (f.path === INDEX_HTML) continue;
    const escPath = f.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (/\.css$/i.test(f.path)) {
      const re = new RegExp(`<link\\b([^>]*?)\\shref=["']${escPath}["']([^>]*)>`, "gi");
      // 虚拟拆分产生的 <link attrs rel="stylesheet" href> 还原时去掉 rel，避免泄漏进 <style>
      html = html.replace(re, (_m, pre: string, post: string) => {
        const attrs = `${pre}${post}`.replace(/\srel="stylesheet"/gi, "");
        return `<style${attrs}>${f.content}</style>`;
      });
    } else if (/\.(js|mjs)$/i.test(f.path)) {
      const re = new RegExp(`<script\\b([^>]*?)\\ssrc=["']${escPath}["']([^>]*)>\\s*</script>`, "gi");
      html = html.replace(re, (_m, pre: string, post: string) => `<script${pre}${post}>${f.content}</script>`);
    }
  }
  return html;
}

/**
 * 应用数据持久化垫片：预览环境（sandbox iframe / 发布页）里垫一层
 * localStorage / sessionStorage，让生成的应用可以真实保存用户数据。
 * - bridge 模式（沙箱 iframe，origin 为 null）：同步读从注入的快照
 *   window.__AF_STORE_CONFIG__.snapshot，写操作防抖 postMessage 给父页面，
 *   由父页面按项目存入自己的 localStorage，刷新/重开后回灌。
 * - local 模式（发布 raw 页，真实 origin）：直接读写真实 localStorage，
 *   键加 "<ns>::" 前缀按应用隔离。
 * sessionStorage 语义上就是会话级，垫成内存对象（沙箱里真实 sessionStorage
 * 同样不可用，垫掉可避免应用抛 SecurityError）。
 */
export const APP_STORE_SHIM_JS = `(function(){
if (window.__afStoreShim) return;
window.__afStoreShim = 1;
var cfg = window.__AF_STORE_CONFIG__ || {};
var ns = cfg.ns || "default";
var mode = cfg.mode || "bridge";
function makeStore(initial, persist) {
  var data = {};
  var init = initial || {};
  for (var k in init) if (Object.prototype.hasOwnProperty.call(init, k)) data[k] = String(init[k]);
  var store = {
    getItem: function (k) { k = String(k); return Object.prototype.hasOwnProperty.call(data, k) ? data[k] : null; },
    setItem: function (k, v) { data[String(k)] = String(v); persist(data); },
    removeItem: function (k) { delete data[String(k)]; persist(data); },
    clear: function () { data = {}; persist(data); },
    key: function (i) { var ks = Object.keys(data); return i >= 0 && i < ks.length ? ks[i] : null; }
  };
  Object.defineProperty(store, "length", { get: function () { return Object.keys(data).length; } });
  return store;
}
function shadow(name, store) {
  try { Object.defineProperty(window, name, { configurable: true, get: function () { return store; } }); } catch (e) {}
}
var flushTimer = null;
function bridgePersist(data) {
  if (flushTimer) return; // data 是同一个被持续修改的对象，触发时即为最新快照
  flushTimer = setTimeout(function () {
    flushTimer = null;
    try { window.parent.postMessage({ __af_store: 1, ns: ns, data: JSON.parse(JSON.stringify(data)) }, "*"); } catch (e) {}
  }, 250);
}
var real = null;
try { real = window.localStorage; } catch (e) {}
var ls;
if (mode === "local" && real) {
  var pre = ns + "::";
  var init = {};
  try {
    for (var i = 0; i < real.length; i++) {
      var rk = real.key(i);
      if (rk && rk.indexOf(pre) === 0) init[rk.slice(pre.length)] = real.getItem(rk);
    }
  } catch (e) {}
  ls = makeStore(init, function (data) {
    try {
      var seen = {};
      for (var k in data) { real.setItem(pre + k, data[k]); seen[pre + k] = 1; }
      var stale = [];
      for (var j = 0; j < real.length; j++) { var kk = real.key(j); if (kk && kk.indexOf(pre) === 0 && !seen[kk]) stale.push(kk); }
      for (var s = 0; s < stale.length; s++) real.removeItem(stale[s]);
    } catch (e) {}
  });
} else {
  ls = makeStore(cfg.snapshot, mode === "bridge" ? bridgePersist : function () {});
}
var ss = makeStore({}, function () {});
shadow("localStorage", ls);
shadow("sessionStorage", ss);
})();`;

/** 把持久化垫片注入应用 HTML：<head> 开标签后（先于应用脚本执行），无 <head> 则置顶 */
export function withAppStorage(
  html: string,
  opts: { ns: string; mode: "bridge" | "local"; snapshot?: Record<string, string> },
): string {
  const cfg = JSON.stringify({
    ns: opts.ns,
    mode: opts.mode,
    snapshot: opts.snapshot ?? {},
  }).replace(/</g, "\\u003c");
  const tag = `<script>window.__AF_STORE_CONFIG__=${cfg};${APP_STORE_SHIM_JS}</script>`;
  // 优先插在 <head> 开标签后；没有 <head> 时插到 <html> 后（不能置顶到 DOCTYPE
  // 之前，否则文档进入怪异模式）
  const m = html.match(/<head[^>]*>/i) ?? html.match(/<html[^>]*>/i);
  // 用函数替换避免应用 HTML 中的 $ 序列被替换语法误解释
  if (m) return html.replace(m[0], () => `${m[0]}${tag}`);
  return tag + html;
}

/**
 * 项目文件路径校验：相对路径、无目录穿越、必须带扩展名。
 * 允许字母数字下划线、.、- 与 / 分隔（如 index.html、css/style.css、data/cards.json）。
 */
export function isValidProjectPath(path: string): boolean {
  return (
    path.length > 0 &&
    path.length <= 120 &&
    !path.includes("..") &&
    !path.includes("\\") &&
    !path.startsWith("/") &&
    /^[\w][\w.-]*(\/[\w.-]+)*\.[A-Za-z0-9]{1,8}$/.test(path)
  );
}

/** 从 artifacts.files JSON 列解析文件列表；空/损坏数据返回 null（回退虚拟拆分） */
export function parseFilesJson(json: string | null | undefined): VirtualFile[] | null {
  if (!json) return null;
  try {
    const arr = JSON.parse(json) as unknown;
    if (!Array.isArray(arr)) return null;
    const files: VirtualFile[] = [];
    for (const item of arr) {
      const f = item as Partial<VirtualFile>;
      if (typeof f?.path !== "string" || typeof f?.content !== "string") return null;
      files.push({ path: f.path, content: f.content });
    }
    return files;
  } catch {
    return null;
  }
}

/** 文件树节点：目录可任意深度嵌套（dir.path 为根起算的完整路径，用于折叠/渲染 key） */
export type FileTreeNode =
  | { type: "dir"; name: string; path: string; children: FileTreeNode[] }
  | { type: "file"; name: string; path: string; lines: number };

/** 把扁平路径列表构建为目录树（css/、js/、data/pages/ 等任意层级） */
export function buildTree(files: VirtualFile[], prefix = ""): FileTreeNode[] {
  const dirs = new Map<string, VirtualFile[]>();
  const roots: VirtualFile[] = [];
  for (const f of files) {
    // 相对当前层级的路径仅用于判定下一层目录名；节点始终保留完整 path（选中/保存按它定位）
    const rel = prefix && f.path.startsWith(`${prefix}/`) ? f.path.slice(prefix.length + 1) : f.path;
    const slash = rel.indexOf("/");
    if (slash === -1) roots.push(f);
    else {
      const dir = rel.slice(0, slash);
      if (!dirs.has(dir)) dirs.set(dir, []);
      dirs.get(dir)!.push(f);
    }
  }
  const nodes: FileTreeNode[] = [...roots.map(toNode)];
  for (const [dir, children] of [...dirs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const full = prefix ? `${prefix}/${dir}` : dir;
    nodes.push({ type: "dir", name: dir, path: full, children: buildTree(children, full) });
  }
  return nodes;
}

function toNode(f: VirtualFile): FileTreeNode {
  return {
    type: "file",
    name: f.path.includes("/") ? f.path.slice(f.path.lastIndexOf("/") + 1) : f.path,
    path: f.path,
    lines: f.content ? f.content.split("\n").length : 0,
  };
}
