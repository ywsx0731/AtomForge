/**
 * 流式内容解析：智能体输出 = 计划文本 + 若干 ```file <路径> 文件代码块（+ ```wiki 文档）。
 * 兼容旧格式：裸 ```html 单文件块。服务端与客户端共用，保证落库内容与前端展示一致。
 */

import type { VirtualFile } from "@/lib/files";

export type ParsedResponse = {
  plan: string; // 代码块之前的计划/说明文本
  files: VirtualFile[] | null; // ```file <路径> 块解析出的文件列表；无 ```file 块时为 null
  html: string | null; // 旧格式兜底：裸 ```html 单文件块；无代码块时为 null
  wiki: string | null; // ```wiki 代码块内的应用文档（保存为 .wiki.md）；缺失时为 null
};

/** 解析完整的模型输出 */
export function parseFullResponse(text: string): ParsedResponse {
  const wiki = extractFence(text, "wiki");
  // wiki 块可能跟在代码块之后，先剔除再解析，避免闭合围栏匹配错位
  const cleaned = wiki ? text.replace(/```wiki\s*\n[\s\S]*?\n?```/i, "") : text;

  // 真实多文件格式：```file <路径> ... ```
  const fileRe = /```file[ \t]+([^\n`]+)\n([\s\S]*?)\n?```/g;
  const files: VirtualFile[] = [];
  let firstStart = -1;
  let m: RegExpExecArray | null;
  while ((m = fileRe.exec(cleaned))) {
    if (firstStart === -1) firstStart = m.index;
    const path = m[1].trim();
    const content = m[2].replace(/\n$/, "");
    if (path) files.push({ path, content });
  }
  if (files.length > 0) {
    const plan = cleaned.slice(0, firstStart).trim();
    return { plan, files, html: null, wiki };
  }

  // 旧格式兜底：裸 ```html 单文件块
  const marker = /```html\s*\n?/i;
  const hm = marker.exec(cleaned);
  if (!hm) return { plan: cleaned.trim(), files: null, html: null, wiki };

  const plan = cleaned.slice(0, hm.index).trim();
  const rest = cleaned.slice(hm.index + hm[0].length);
  const closeIdx = rest.lastIndexOf("```");
  const html = (closeIdx === -1 ? rest : rest.slice(0, closeIdx)).trim();
  return { plan, files: null, html, wiki };
}

/** 提取指定语言的围栏代码块内容（```lang ... ```），不存在时返回 null */
function extractFence(text: string, lang: string): string | null {
  const m = new RegExp("```" + lang + "\\s*\\n([\\s\\S]*?)\\n?```", "i").exec(text);
  return m ? m[1].trim() : null;
}

/** 流式期间的单文件状态：done=false 表示该块尚未闭合（正在写入） */
export type StreamFile = { path: string; code: string; done: boolean };

export type StreamState = {
  plan: string;
  files: StreamFile[];
};

/**
 * 增量解析器：逐块喂入流式 delta，返回当前的计划文本与文件列表。
 * state() 每次都基于完整 buffer 重新扫描（无跨调用状态），流式期间
 * 未闭合的块即"正在编写的文件"。裸 ```html 识别为 index.html 单文件（兼容旧展示）。
 */
export class StreamParser {
  private buffer = "";

  /** 喂入一个 delta，返回 { plan, files } 的当前累积状态 */
  push(delta: string): StreamState {
    this.buffer += delta;
    return this.state();
  }

  state(): StreamState {
    const lines = this.buffer.split("\n");
    const planLines: string[] = [];
    const files: StreamFile[] = [];
    let cur: StreamFile | null = null;
    let inWiki = false;

    for (const line of lines) {
      if (inWiki) continue; // wiki 文档不参与流式展示
      if (/^\s*```/.test(line)) {
        if (cur) {
          // ```wiki 同时充当上一块的闭合围栏
          cur.done = true;
          cur = null;
          if (/^\s*```wiki/i.test(line)) inWiki = true;
          continue;
        }
        const m = /^\s*```\s*([\w-]*)\s*(.*)$/.exec(line);
        const lang = (m?.[1] ?? "").toLowerCase();
        const rest = (m?.[2] ?? "").trim();
        if (lang === "file" && rest) {
          cur = { path: rest, code: "", done: false };
          files.push(cur);
          continue;
        }
        if (lang === "html") {
          // 旧格式兜底：裸 ```html 当作 index.html 单文件
          cur = { path: "index.html", code: "", done: false };
          files.push(cur);
          continue;
        }
        if (lang === "wiki") {
          inWiki = true;
          continue;
        }
        // 计划文本里的其他围栏（示例代码等）照常显示；半截的 ```f 也如此，闭合后会正确分割
        planLines.push(line);
        continue;
      }
      if (cur) cur.code += (cur.code ? "\n" : "") + line;
      else planLines.push(line);
    }

    return { plan: planLines.join("\n").trim(), files };
  }

  get isWritingCode(): boolean {
    return this.state().files.length > 0;
  }
}
