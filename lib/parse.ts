/**
 * 流式内容解析：智能体输出 = 计划文本 + 一个 ```html 代码块。
 * 服务端与客户端共用，保证落库内容与前端展示一致。
 */

export type ParsedResponse = {
  plan: string; // 代码块之前的计划/说明文本
  html: string | null; // 代码块内的 HTML；无代码块时为 null
  wiki: string | null; // ```wiki 代码块内的应用文档（保存为 .wiki.md）；缺失时为 null
};

/** 解析完整的模型输出 */
export function parseFullResponse(text: string): ParsedResponse {
  const wiki = extractFence(text, "wiki");
  // wiki 块可能跟在 html 块之后，先剔除再解析 html，避免闭合围栏匹配错位
  const cleaned = wiki ? text.replace(/```wiki\s*\n[\s\S]*?\n?```/i, "") : text;

  const marker = /```html\s*\n?/i;
  const m = marker.exec(cleaned);
  if (!m) return { plan: cleaned.trim(), html: null, wiki };

  const plan = cleaned.slice(0, m.index).trim();
  const rest = cleaned.slice(m.index + m[0].length);
  const closeIdx = rest.lastIndexOf("```");
  const html = (closeIdx === -1 ? rest : rest.slice(0, closeIdx)).trim();
  return { plan, html, wiki };
}

/** 提取指定语言的围栏代码块内容（```lang ... ```），不存在时返回 null */
function extractFence(text: string, lang: string): string | null {
  const m = new RegExp("```" + lang + "\\s*\\n([\\s\\S]*?)\\n?```", "i").exec(text);
  return m ? m[1].trim() : null;
}

/**
 * 增量解析器：逐块喂入流式 delta，返回当前的计划文本与代码。
 * 用于前端实时渲染"智能体正在写代码"的效果。
 */
export class StreamParser {
  private buffer = "";
  private inCode = false;

  /** 喂入一个 delta，返回 { plan, code } 的当前累积状态 */
  push(delta: string): { plan: string; code: string } {
    this.buffer += delta;
    return this.state();
  }

  state(): { plan: string; code: string } {
    const marker = "```html";
    const lower = this.buffer.toLowerCase();
    const idx = lower.indexOf(marker);
    if (idx === -1) {
      // 还可能出现 ```h 这种半截标记，简单起见照常显示，完成后会正确分割
      this.inCode = false;
      return { plan: this.buffer, code: "" };
    }
    this.inCode = true;
    const plan = this.buffer.slice(0, idx).trim();
    let after = this.buffer.slice(idx + marker.length);
    if (after.startsWith("\n")) after = after.slice(1);
    // 用第一个闭合围栏：html 块后可能跟着 ```wiki 块，lastIndexOf 会把 wiki 内容误算进代码
    const closeIdx = after.indexOf("\n```");
    const code = closeIdx === -1 ? after : after.slice(0, closeIdx);
    return { plan, code };
  }

  get isWritingCode(): boolean {
    return this.inCode;
  }
}
