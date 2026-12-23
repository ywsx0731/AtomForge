/**
 * 虚拟文件树：把智能体生成的单文件 HTML 拆分为 index.html / css / js 展示与编辑，
 * 保存或预览时重组回完整 HTML。约束：split → assemble（无编辑）必须逐字节还原原文。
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
