import { asc, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { artifacts, messages, projects } from "@/db/schema";
import {
  APPROVAL_MARKER,
  APPROVED_PLAN_INSTRUCTION,
  assertLlmConfig,
  streamChat,
  PLAN_PROMPT,
  SYSTEM_PROMPT,
} from "@/lib/llm";
import { parseFullResponse } from "@/lib/parse";

export const maxDuration = 300;

export async function POST(req: Request) {
  const body = (await req.json()) as {
    projectId?: string;
    message?: string;
    approvePlan?: boolean;
    /** 用户在批准卡片中勾选的方案条目（构建阶段只实现选中项） */
    selectedOptions?: string[];
    /** 用户批准时附加的补充要求 */
    extra?: string;
  };
  const projectId = body.projectId;
  const userText = body.message?.trim();
  if (!projectId || (!userText && !body.approvePlan)) {
    return NextResponse.json(
      { error: "projectId 与 message 不能为空" },
      { status: 400 },
    );
  }

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  try {
    assertLlmConfig();
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : "LLM 未配置" },
      { status: 400 },
    );
  }

  // 防重复提交：短时间内相同内容的用户消息视为重复请求
  // （双开标签页 / 双击发送时，前端的"最后一条是用户消息"判断存在竞态）
  const [lastMsg] = await db
    .select()
    .from(messages)
    .where(eq(messages.projectId, projectId))
    .orderBy(desc(messages.createdAt))
    .limit(1);
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    userText &&
    lastMsg &&
    lastMsg.role === "user" &&
    lastMsg.content === userText &&
    nowSec - lastMsg.createdAt < 30
  ) {
    return NextResponse.json(
      { error: "相同请求正在生成中，请稍候" },
      { status: 429 },
    );
  }

  const [latestArtifact] = await db
    .select()
    .from(artifacts)
    .where(eq(artifacts.projectId, projectId))
    .orderBy(desc(artifacts.version))
    .limit(1);

  // 首次生成（还没有任何版本）走两阶段：先出实现方案，用户批准后再写代码
  const planPhase = !latestArtifact && !body.approvePlan;
  const buildPhase = !latestArtifact && !!body.approvePlan;

  let approvedPlan = "";
  if (buildPhase) {
    const planMsg = [
      ...(await db
        .select()
        .from(messages)
        .where(eq(messages.projectId, projectId))
        .orderBy(asc(messages.createdAt))),
    ]
      .reverse()
      .find((m) => m.role === "assistant" && m.artifactVersion == null);
    if (!planMsg) {
      return NextResponse.json(
        { error: "没有待确认的实现方案，请先发送需求" },
        { status: 400 },
      );
    }
    approvedPlan = planMsg.content;
  }

  // 记录用户消息（批准动作用一条标记消息，便于刷新后区分"等待批准"与"构建中"；
  // 带补充要求时追加在标记后，meta 派生会按前缀跳过）
  const extraText = body.extra?.trim() ?? "";
  const approvalText = extraText
    ? `${APPROVAL_MARKER}\n补充：${extraText}`
    : APPROVAL_MARKER;
  await db.insert(messages).values({
    id: nanoid(16),
    projectId,
    role: "user",
    content: userText ?? approvalText,
    createdAt: Math.floor(Date.now() / 1000),
  });

  // 组装对话历史：历史消息 + 当前最新 HTML 上下文
  const history = await db
    .select()
    .from(messages)
    .where(eq(messages.projectId, projectId))
    .orderBy(asc(messages.createdAt));

  const llmMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [
    planPhase
      ? { role: "system", content: PLAN_PROMPT }
      : { role: "system", content: SYSTEM_PROMPT },
  ];

  if (latestArtifact) {
    llmMessages.push({
      role: "system",
      content: `当前应用（版本 v${latestArtifact.version}）的完整 HTML 如下：\n\`\`\`html\n${latestArtifact.html}\n\`\`\`${
        latestArtifact.wiki
          ? `\n\n当前的项目文档（.wiki.md，请在本次回复中同步更新它）：\n\`\`\`wiki\n${latestArtifact.wiki}\n\`\`\``
          : ""
      }`,
    });
  }

  for (const m of history) {
    if (m.role === "user") {
      llmMessages.push({ role: "user", content: m.content });
    } else {
      // 助手历史只保留计划文本，避免 HTML 重复占用上下文
      llmMessages.push({
        role: "assistant",
        content: m.artifactVersion
          ? `${m.content}\n\n（已生成版本 v${m.artifactVersion}，代码见上方系统消息中的最新版本）`
          : m.content,
      });
    }
  }

  if (buildPhase) {
    // 有勾选条目时只实现选中项；未携带勾选信息则按整份方案实现
    const chosen = (body.selectedOptions ?? [])
      .map((s) => s.trim())
      .filter(Boolean);
    llmMessages.push({
      role: "system",
      content: chosen.length
        ? `上面的实现方案已经用户确认。用户从方案中选定了以下条目：\n${chosen.map((s) => `- ${s}`).join("\n")}\n请严格按照选定的条目直接开始输出：先输出完整的 \`\`\`html 代码块，再输出 \`\`\`wiki 文档代码块。不要实现未选定的条目，不要再重复或修改实现方案，也不要输出任何计划文字。`
        : APPROVED_PLAN_INSTRUCTION,
    });
  }

  // 流式转发给客户端，同时累积完整输出用于落库
  const llmStream = streamChat(llmMessages);

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let full = "";
      let reasoningChars = 0;
      let lastReported = 0;
      // 客户端断开（刷新页面/关标签）后 enqueue 会抛错：
      // 吞掉异常继续生成，保证结果照常落库，其他标签页/刷新后的页面可轮询到
      const send = (obj: unknown) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`));
        } catch {
          // 客户端已断开，忽略
        }
      };

      try {
        for await (const chunk of llmStream) {
          if (chunk.type === "content") {
            full += chunk.text;
            send({ type: "delta", text: chunk.text });
          } else {
            // 推理模型的思考内容：不参与解析，仅向前端汇报进度（每 200 字同步一次）
            reasoningChars += chunk.text.length;
            if (reasoningChars - lastReported >= 200) {
              lastReported = reasoningChars;
              send({ type: "reasoning", chars: reasoningChars });
            }
            if (reasoningChars > 150_000) {
              throw new Error(
                "模型思考时间过长，已中止。请重试，或换一个更具体的描述。",
              );
            }
          }
        }

        if (!full.trim()) {
          send({ type: "error", message: "模型未返回内容，请重试或更换模型" });
          return;
        }

        const parsed = parseFullResponse(full);

        if (planPhase) {
          // 方案阶段：只落一条方案消息（不产生版本），前端据此弹出批准卡片
          const now = Math.floor(Date.now() / 1000);
          await db.batch([
            db.insert(messages).values({
              id: nanoid(16),
              projectId,
              role: "assistant",
              content: parsed.plan || full,
              createdAt: now,
            }),
            db
              .update(projects)
              .set({ updatedAt: now })
              .where(eq(projects.id, projectId)),
          ]);
          send({ type: "plan_ready" });
          return;
        }

        let version: number | null = null;

        if (parsed.html) {
          const [maxArt] = await db
            .select({ v: artifacts.version })
            .from(artifacts)
            .where(eq(artifacts.projectId, projectId))
            .orderBy(desc(artifacts.version))
            .limit(1);
          version = (maxArt?.v ?? 0) + 1;
          const now = Math.floor(Date.now() / 1000);

          await db.batch([
            db.insert(artifacts).values({
              id: nanoid(16),
              projectId,
              version,
              html: parsed.html,
              wiki: parsed.wiki,
              createdAt: now,
            }),
            db.insert(messages).values({
              id: nanoid(16),
              projectId,
              role: "assistant",
              content: parsed.plan || approvedPlan,
              artifactVersion: version,
              createdAt: now,
            }),
            db
              .update(projects)
              .set({ currentVersion: version, updatedAt: now })
              .where(eq(projects.id, projectId)),
          ]);
        } else {
          // 模型未输出代码（如纯说明），仍保存助手消息
          await db.insert(messages).values({
            id: nanoid(16),
            projectId,
            role: "assistant",
            content: parsed.plan || full,
            createdAt: Math.floor(Date.now() / 1000),
          });
        }

        send({ type: "done", version });
      } catch (e) {
        send({
          type: "error",
          message: e instanceof Error ? e.message : "生成失败，请重试",
        });
      } finally {
        try {
          controller.close();
        } catch {
          // 客户端已断开时流可能已关闭
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
