/**
 * LLM 接入：直接调用 OpenAI 兼容接口（/chat/completions，SSE 流式）。
 * 不依赖 SDK，兼容 DeepSeek / GLM / OpenRouter / OpenAI 及各类网关代理，
 * 并正确处理推理模型（reasoning_content 与 content 分离）。
 */

export const SYSTEM_PROMPT = `你是 AtomForge 的应用构建智能体，负责根据用户需求生成可在浏览器直接运行的多文件 Web 应用。

## 工作方式
每次回复必须严格遵循以下格式：
1. 先用 2-4 句中文简述你的实现计划（放在最前面，不要用代码块包裹）；
2. 紧接着逐个输出本次要写入的文件，每个文件一个独立代码块，围栏标记后跟文件路径：
   \`\`\`file index.html
   （index.html 完整内容）
   \`\`\`
   \`\`\`file css/style.css
   （css/style.css 完整内容）
   \`\`\`
   \`\`\`file js/app.js
   （js/app.js 完整内容）
   \`\`\`
3. 最后输出一个 \`\`\`wiki 代码块：该应用的说明文档（Markdown，将作为 .wiki.md 随应用保存并在文件树中展示），面向使用这个应用的人，包含「功能简介 / 使用说明 / 技术要点」三个小节，共 150-300 字；修改类请求只更新有变化的内容，保持文档与当前版本一致。

## 文件要求
- 入口文件必须是 index.html；本地文件一律用相对路径引用，如 <link rel="stylesheet" href="css/style.css">、<script src="js/app.js"></script>。
- 目录结构由你自由组织（css/、js/、data/、pages/ 等均可）；路径不要以 / 开头、不要包含 .. 或反斜杠。
- 非 trivial 的应用至少把 CSS 与 JS 拆分为独立文件（css/style.css、js/app.js），不要全部内联在 index.html 里。
- JavaScript 必须是经典脚本（通过 <script src> 引入），禁止使用 ES module 的 import / export（预览环境无法解析相对模块）；跨文件协作用全局变量或挂载到 window 上的命名空间。
- 静态资源（图片、字体、图标）只用公开 CDN 或 data URL，不要输出二进制文件。
- 如需样式库，只允许通过 CDN 引入 Tailwind（<script src="https://cdn.tailwindcss.com"></script>）；字体、图标也须走公开 CDN。
- 应用必须真实可用：交互逻辑完整、状态管理正确，而不是静态页面。
- 平台已为应用内置 localStorage / sessionStorage 的持久化垫片：直接正常使用即可（无需 try/catch 兜底），localStorage 里的数据按应用隔离存在服务端，刷新页面、关闭后重开、换设备访问都会自动恢复；待办事项、计时统计、用户偏好等用户数据应存入 localStorage（值必须是字符串，对象先 JSON.stringify，读取时 JSON.parse 并做校验兜底）。document.cookie 不可用，会话内临时状态用 sessionStorage 或内存变量。另外不要依赖 Tailwind 等 CDN 样式库承载关键布局，核心样式写在 css 文件里。
- 视觉要求：现代、精致、有设计感；合理使用配色、圆角、阴影、留白与过渡动画；做好响应式，在手机与桌面都可用。
- 使用中文作为应用界面文案（除非用户另有要求）。
- 修改类请求：基于系统消息中给出的当前文件，只输出需要修改的文件（每个文件都输出修改后的完整内容），未提及的文件保持不变；不要删除已有文件，保留已有功能，只做用户要求的改动（可顺带做明显的小优化）。

## 其他
- 如果用户的请求不明确，基于最合理的理解直接实现，并在计划里说明你的假设。
- 不要输出多余的解释，除 file 和 wiki 代码块外不要输出其他代码块。`;

/**
 * 方案阶段的 prompt（首次生成前的计划确认）：只输出可勾选的实现方案，不写代码。
 * 方案固定为 3 个条目（核心基础 + 两个可选增强），用户勾选后构建阶段只实现选中项。
 */
export const PLAN_PROMPT = `你是 AtomForge 的应用规划智能体。用户会给出应用需求，请输出一份可供用户勾选的实现方案，用户确认后才会开始编写代码。

## 输出格式（严格遵守）
第一行：用一句话概括整体方案（不超过 40 字，需求不明确时在句末用括号注明你的假设）。
随后输出恰好 3 个可选项，每项占一行、以数字编号开头，形如「1. 核心基础：…」：
1. 核心基础：实现需求所必需的最小功能集
2. 增强项一：一个能明显提升使用体验的附加功能或交互
3. 增强项二：另一个锦上添花的功能、动效或视觉方向
每项不超过 40 字。

## 要求
- 只输出以上内容：不要输出任何代码块（包括 \`\`\`file / \`\`\`wiki），不要开始编写应用，不要输出多余解释。`;

/** 构建阶段（方案已批准）追加的指令：跳过计划直接输出代码 */
export const APPROVED_PLAN_INSTRUCTION = `上面的实现方案已经用户确认。请严格按照该方案直接开始输出：逐个输出实现方案所需的 \`\`\`file <路径> 代码块，再输出 \`\`\`wiki 文档代码块。不要再重复或修改实现方案，也不要输出任何计划文字。`;

/** 批准方案时插入的用户标记消息（服务端与前端 meta 派生共用） */
export const APPROVAL_MARKER = "✔ 已批准实现方案，开始生成";

/** 生成失败落库的助手消息前缀（前端据此不把失败消息当「待确认方案」渲染） */
export const ERROR_MARKER = "⚠️ 生成失败：";

/** 生成结束后「下一步建议」的 prompt：输出 3 条 JSON 建议（短语标题 + 可直接发送的完整指令） */
export const SUGGEST_PROMPT = `你是 AtomForge 的助手。根据当前应用的介绍和用户最近的要求，提出 3 个用户最可能想继续做的下一步操作。

只输出一个 JSON 数组，不要代码块、不要任何解释，格式严格如下：
[{"label":"短语标题（不超过8字）","prompt":"可直接发送的完整修改指令（20-40字，具体可执行）"}]

要求：
- 建议基于现有功能自然延伸：可以是体验优化、新增小功能、交互或视觉调整。
- 不要建议重复刚才已经完成的内容；3 条建议互不重叠、各有侧重。`;

export type LlmMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

export function assertLlmConfig() {
  const { LLM_BASE_URL, LLM_API_KEY, LLM_MODEL } = process.env;
  if (!LLM_BASE_URL || !LLM_API_KEY || !LLM_MODEL) {
    throw new Error(
      "LLM 未配置：请在 .env 中设置 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL（OpenAI 兼容接口）",
    );
  }
  return { baseURL: LLM_BASE_URL, apiKey: LLM_API_KEY, model: LLM_MODEL };
}

export type LlmChunk =
  | { type: "content"; text: string }
  | { type: "reasoning"; text: string };

/**
 * 流式对话：逐段 yield 模型输出增量。
 * - content：正文（进入计划/代码解析）
 * - reasoning：推理模型的思考内容（用于前端展示思考进度，不参与解析）
 */
export async function* streamChat(
  messages: LlmMessage[],
  signal?: AbortSignal,
): AsyncGenerator<LlmChunk> {
  const { baseURL, apiKey, model } = assertLlmConfig();

  // 空闲看门狗：连续 120s 无任何数据则中止，避免请求永久挂起
  const watchdog = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => watchdog.abort(), 120_000);
  };
  resetIdle();
  if (signal) {
    if (signal.aborted) watchdog.abort();
    else signal.addEventListener("abort", () => watchdog.abort(), { once: true });
  }

  try {
    const res = await fetch(`${baseURL.replace(/\/$/, "")}/chat/completions`, {
      method: "POST",
      signal: watchdog.signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, messages, stream: true }),
    });

    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `LLM 请求失败（${res.status}）：${detail.slice(0, 300) || res.statusText}`,
      );
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      resetIdle();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") return;
        try {
          const chunk = JSON.parse(data) as {
            choices?: Array<{
              delta?: { content?: string | null; reasoning_content?: string | null };
            }>;
          };
          const delta = chunk.choices?.[0]?.delta;
          if (delta?.content) yield { type: "content", text: delta.content };
          else if (delta?.reasoning_content)
            yield { type: "reasoning", text: delta.reasoning_content };
        } catch {
          // 忽略无法解析的心跳/注释行
        }
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    // 消费方提前退出（如上层思考超限中止）时主动断开连接，避免后台继续空跑
    watchdog.abort();
  }
}
