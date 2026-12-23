/**
 * 分享页共用的极简 Markdown / HTML 工具（无依赖、服务端渲染用）。
 * renderMarkdown 只覆盖智能体文档实际用到的子集：标题/加粗/行内代码/代码块/列表。
 */

export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderMarkdown(md: string): string {
  const lines = esc(md).split("\n");
  const out: string[] = [];
  let inCode = false;
  let inList = false;
  const closeList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };
  for (const line of lines) {
    if (line.startsWith("```")) {
      closeList();
      out.push(inCode ? "</code></pre>" : "<pre><code>");
      inCode = !inCode;
      continue;
    }
    if (inCode) {
      out.push(line);
      continue;
    }
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    if (h) {
      closeList();
      const level = h[1].length;
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${inline(line.replace(/^[-*]\s+/, ""))}</li>`);
      continue;
    }
    closeList();
    if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  if (inCode) out.push("</code></pre>");
  return out.join("\n");
}

function inline(s: string): string {
  return s
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

/** 分享页 404 兜底（应用不存在 / 未发布 / 已下线） */
export function notFoundHtml(): string {
  return `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>未找到</title></head>
<body style="font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;color:#6b7280">
<div style="text-align:center"><p style="font-size:40px;margin:0">🔌</p><p>该链接不存在或应用已下线</p></div></body></html>`;
}
