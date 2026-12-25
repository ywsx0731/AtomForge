import { and, asc, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { artifacts, messages, projects } from "@/db/schema";
import {
  APPROVAL_MARKER,
  APPROVED_PLAN_INSTRUCTION,
  assertLlmConfig,
  ERROR_MARKER,
  streamChat,
  PLAN_PROMPT,
  SYSTEM_PROMPT,
} from "@/lib/llm";
import { assemblePreview, parseFilesJson, splitHtml, INDEX_HTML } from "@/lib/files";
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

  // 迭代基准版本：跟随 currentVersion 指针（回滚到历史版本后继续修改，应基于
  // 回滚到的版本而非版本号最高的版本）；指针缺失或指向的版本不存在时回退最新版兜底
  let [latestArtifact] = project.currentVersion != null
    ? await db
        .select()
        .from(artifacts)
        .where(
          and(
            eq(artifacts.projectId, projectId),
            eq(artifacts.version, project.currentVersion),
          ),
        )
        .limit(1)
    : [undefined];
  if (!latestArtifact) {
    [latestArtifact] = await db
      .select()
      .from(artifacts)
      .where(eq(artifacts.projectId, projectId))
      .orderBy(desc(artifacts.version))
      .limit(1);
  }

  // 基准文件集：真实多文件优先；旧版本（files 为 null）回退虚拟拆分。
  // 迭代合并与上下文注入共用这一份。
  const latestFiles = latestArtifact
    ? parseFilesJson(latestArtifact.files) ?? splitHtml(latestArtifact.html)
    : null;

  // 回滚提示：基准不是最高版本说明用户主动回滚过——对话历史里仍保留着更高版本的
  // 改动意图，模型容易把已撤销的改动「捡回来」，需明确告知以当前文件内容为唯一基准
  let rollbackNote = "";
  if (latestArtifact && project.currentVersion != null) {
    const [maxArt] = await db
      .select({ version: artifacts.version })
      .from(artifacts)
      .where(eq(artifacts.projectId, projectId))
      .orderBy(desc(artifacts.version))
      .limit(1);
    if (maxArt && maxArt.version > latestArtifact.version) {
      rollbackNote = `\n\n注意：该应用此前迭代到过 v${maxArt.version}，但用户已主动回滚到 v${latestArtifact.version}——更高版本中的改动已全部撤销。请严格以上方文件内容为唯一基准修改，不要从对话历史中恢复更高版本里的任何改动（除非用户在本次请求中明确提出）。`;
    }
  }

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

  if (latestArtifact && latestFiles) {
    llmMessages.push({
      role: "system",
      content: `当前应用（版本 v${latestArtifact.version}）由以下文件组成：\n${latestFiles
        .map((f) => `\`\`\`file ${f.path}\n${f.content}\n\`\`\``)
        .join("\n")}${
        latestArtifact.wiki
          ? `\n\n当前的项目文档（.wiki.md，请在本次回复中同步更新它）：\n\`\`\`wiki\n${latestArtifact.wiki}\n\`\`\``
          : ""
      }${rollbackNote}`,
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
        ? `上面的实现方案已经用户确认。用户从方案中选定了以下条目：\n${chosen.map((s) => `- ${s}`).join("\n")}\n请严格按照选定的条目直接开始输出：逐个输出实现方案所需的 \`\`\`file <路径> 代码块，再输出 \`\`\`wiki 文档代码块。不要实现未选定的条目，不要再重复或修改实现方案，也不要输出任何计划文字。`
        : APPROVED_PLAN_INSTRUCTION,
    });
  }

  // ⚡ 插队丢弃：被中止的那次生成不落库，它的用户消息悬空在历史末尾
  //（此时最后两条都是 user）。不明确忽略的话，模型会把这条悬空请求当作待办，
  // 在本次回复里顺手实现（线上实测：插队消息的回复里把被丢弃的需求也做了）
  const prev = history[history.length - 2];
  // 悬空请求忽略：历史末尾连续两条用户消息，说明前一条的生成没有产出
  //（被停止/插队丢弃/失败或断连）。不明确忽略的话，模型会把这条悬空请求
  // 当作待办，在本次回复里顺手实现（线上实测）。正常对话不会出现连续两条
  // 用户消息（生成中发送会进队列），因此这里一律注入，无需前端传开关
  if (
    history.length >= 2 &&
    prev?.role === "user" &&
    history[history.length - 1]?.role === "user"
  ) {
    llmMessages.push({
      role: "system",
      content: `重要：历史末尾第二条用户消息「${prev.content.slice(0, 200)}」的生成已被用户停止或因故未完成。请完全忽略那条消息的需求：不要实现、不要回答、不要提及它，只响应最后一条用户消息。`,
    });
  }

  // 停止后重发：历史里已有方案（可能还有批准标记）但没有任何版本 —— 批准后的
  // 生成被中止了。此时重发的消息会再次进入方案阶段，若不明确要求重新规划，
  // 模型看到「已批准」会跳过规划直接输出代码，而 plan 阶段的输出不落版本，
  // 代码就被当成方案文本塞进批准卡片（线上实测）
  if (planPhase && history.some((m) => m.role === "assistant" && m.artifactVersion == null)) {
    llmMessages.push({
      role: "system",
      content:
        "注意：历史中已存在一份实现方案，但此前批准后的生成被用户中止，没有产出任何版本。用户已重新提交（可能修改过的）需求，请基于最新用户消息重新输出一份完整的实现方案（保持原格式：核心基础 + 两个可选增强条目），不要输出任何代码，也不要复述旧方案。",
    });
  }

  // 流式转发给客户端，同时累积完整输出用于落库
  const llmStream = streamChat(llmMessages);

  // 本次生成的起始时间：cancel_at 只对「标记晚于本次开始」的停止请求生效。
  // 不在开始时清标记 —— 停止后立刻重发的场景下旧实例可能还没轮询到标记，
  // 新请求若清掉它，旧生成会漏停（改为按时间戳判定，旧标记对新生成天然失效）
  const startedAt = Math.floor(Date.now() / 1000);

  // 残留标记清理：只清久远到不可能仍有生成在读取的标记（生成最长 300s + 余量）。
  // 新近的旧标记保留 —— 它可能正被被插队中止的旧实例等待轮询
  const [residualFlag] = await db
    .select({ c: projects.cancelAt })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (residualFlag?.c && startedAt - residualFlag.c > 420) {
    await db.update(projects).set({ cancelAt: null }).where(eq(projects.id, projectId));
  }

  // 新生成开始：清掉可能残留的旧进度草稿（上次生成被硬杀时来不及自己清，
  // 不清的话刷新页面会短暂看到上一次生成的进度）
  await db.update(projects).set({ progress: null }).where(eq(projects.id, projectId));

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

      // 进度草稿：节流（≥3s）把累积输出落库，供刷新后的页面轮询并继续展示
      // 生成进度（本地 SSE 流随页面刷新丢失，草稿是跨页面/跨标签页的进度来源）
      let lastDraftAt = 0;
      const writeDraft = async () => {
        const nowMs = Date.now();
        if (nowMs - lastDraftAt < 3000) return;
        lastDraftAt = nowMs;
        try {
          await db
            .update(projects)
            .set({
              progress: JSON.stringify({
                t: full,
                r: reasoningChars,
                at: Math.floor(nowMs / 1000),
              }),
            })
            .where(eq(projects.id, projectId));
        } catch {
          // 草稿写入失败不影响生成本体
        }
      };
      const clearDraft = async () => {
        try {
          await db
            .update(projects)
            .set({ progress: null })
            .where(eq(projects.id, projectId));
        } catch {
          // 收尾清理失败无碍
        }
      };

      try {
        // 停止检测：每 2s 查一次 cancel_at 标记（DB 是跨 serverless 实例的共享存储）
        let lastFlagCheck = Date.now();
        for await (const chunk of llmStream) {
          const nowMs = Date.now();
          if (nowMs - lastFlagCheck > 2000) {
            lastFlagCheck = nowMs;
            const [flag] = await db
              .select({ c: projects.cancelAt })
              .from(projects)
              .where(eq(projects.id, projectId));
            if (flag?.c && flag.c >= startedAt) {
              // 用户请求停止（标记晚于本次开始）：不落库本次结果，清掉标记后通知前端
              await db
                .update(projects)
                .set({ cancelAt: null })
                .where(eq(projects.id, projectId));
              await clearDraft();
              send({ type: "stopped" });
              return;
            }
          }
          if (chunk.type === "content") {
            full += chunk.text;
            send({ type: "delta", text: chunk.text });
            await writeDraft();
          } else {
            // 推理模型的思考内容：不参与解析，仅向前端汇报进度（每 200 字同步一次）
            reasoningChars += chunk.text.length;
            if (reasoningChars - lastReported >= 200) {
              lastReported = reasoningChars;
              send({ type: "reasoning", chars: reasoningChars });
              await writeDraft();
            }
            if (reasoningChars > 150_000) {
              throw new Error(
                "模型思考时间过长，已中止。请重试，或换一个更具体的描述。",
              );
            }
          }
        }

        if (!full.trim()) {
          await clearDraft();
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
          await clearDraft();
          return;
        }

        let version: number | null = null;

        // 本次输出的文件：```file 块优先；裸 ```html 兜底为 index.html 单文件
        const incoming =
          parsed.files ??
          (parsed.html ? [{ path: INDEX_HTML, content: parsed.html }] : null);

        if (incoming) {
          const [maxArt] = await db
            .select({ v: artifacts.version })
            .from(artifacts)
            .where(eq(artifacts.projectId, projectId))
            .orderBy(desc(artifacts.version))
            .limit(1);
          version = (maxArt?.v ?? 0) + 1;
          const now = Math.floor(Date.now() / 1000);

          // 按路径覆盖合并到基准文件集：迭代只重写有变化的文件，其余原样保留
          const merged = new Map<string, string>();
          for (const f of latestFiles ?? []) merged.set(f.path, f.content);
          for (const f of incoming) merged.set(f.path, f.content);
          const files = [...merged].map(([path, content]) => ({ path, content }));
          const html = assemblePreview(files);

          await db.batch([
            db.insert(artifacts).values({
              id: nanoid(16),
              projectId,
              version,
              html,
              files: JSON.stringify(files),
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
        await clearDraft();
      } catch (e) {
        const msg = e instanceof Error ? e.message : "生成失败，请重试";
        await clearDraft();
        send({ type: "error", message: msg });
        // 失败也落库：客户端可能已刷新/断开收不到 SSE 错误，若什么都不存，
        // 页面会永远显示「正在生成中」（孤儿用户消息，线上实测）
        try {
          await db.insert(messages).values({
            id: nanoid(16),
            projectId,
            role: "assistant",
            content: `${ERROR_MARKER}${msg}`,
            createdAt: Math.floor(Date.now() / 1000),
          });
        } catch {
          // 落库失败忽略（SSE 错误已发出）
        }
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
