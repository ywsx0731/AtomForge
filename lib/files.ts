/**
 * 虚拟文件树：把智能体生成的单文件 HTML 拆分为 index.html / css / js 展示与编辑，
 * 保存或预览时重组回完整 HTML。约束：split → assemble（无编辑）必须逐字节还原原文。
 *
 * 拆分方式：index.html 中每个被拆出的位置留一对注释标记：
 *   <!--atomforge:attrs:...--><!--atomforge:file:css/style.css-->   （attrs 为空时省略前一个）
 * 重组时按标记还原为 <style>/<script> 并原样恢复属性。
 */

export type VirtualFile = { path: string; content: string };

export const INDEX_HTML = "index.html";

const FILE_MARK = /<!--atomforge:file:([^>]+?)-->/g;
const ATTRS_MARK = "<!--atomforge:attrs:";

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
      return `${attrs.trim() ? `<!--atomforge:attrs:${attrs}-->` : ""}<!--atomforge:file:${path}-->`;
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
      return `${attrs.trim() ? `<!--atomforge:attrs:${attrs}-->` : ""}<!--atomforge:file:${path}-->`;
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
    const marker = `<!--atomforge:file:${f.path}-->`;
    const pos = html.indexOf(marker);
    if (pos === -1) continue;

    const tag = f.path.startsWith("css/") ? "style" : "script";
    const replacement = `<${tag}${attrsBefore(html, pos)}>${f.content}</${tag}>`;
    html = html.slice(0, pos) + replacement + html.slice(pos + marker.length);
  }
  // 未匹配的残余标记（对应文件被删除等极端情况）直接清除
  html = html.replace(FILE_MARK, "");
  html = html.replace(/<!--atomforge:attrs:[\s\S]*?-->/g, "");
  return html;
}

/** 取紧贴在 pos 之前的 attrs 注释内容（无则返回空串） */
function attrsBefore(html: string, pos: number): string {
  const a = html.lastIndexOf(ATTRS_MARK, pos - 1);
  if (a === -1) return "";
  const end = html.indexOf("-->", a);
  if (end === -1 || end + 3 !== pos) return "";
  return html.slice(a + ATTRS_MARK.length, end);
}

/** 文件树节点（目录一层嵌套，子节点必为文件） */
export type FileTreeNode =
  | { type: "dir"; name: string; children: FileTreeFile[] }
  | { type: "file"; name: string; path: string; lines: number };

export type FileTreeFile = { type: "file"; name: string; path: string; lines: number };

/** 把扁平路径列表构建为目录树（css/ js/ 等一级目录） */
export function buildTree(files: VirtualFile[]): FileTreeNode[] {
  const dirs = new Map<string, VirtualFile[]>();
  const roots: VirtualFile[] = [];
  for (const f of files) {
    const slash = f.path.indexOf("/");
    if (slash === -1) roots.push(f);
    else {
      const dir = f.path.slice(0, slash);
      if (!dirs.has(dir)) dirs.set(dir, []);
      dirs.get(dir)!.push(f);
    }
  }
  const nodes: FileTreeNode[] = [...roots.map(toNode)];
  for (const [dir, children] of [...dirs.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    nodes.push({ type: "dir", name: dir, children: children.map(toNode) });
  }
  return nodes;
}

function toNode(f: VirtualFile): FileTreeFile {
  return {
    type: "file",
    name: f.path.includes("/") ? f.path.slice(f.path.indexOf("/") + 1) : f.path,
    path: f.path,
    lines: f.content ? f.content.split("\n").length : 0,
  };
}
