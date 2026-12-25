import { and, desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { artifacts, messages, projects } from "@/db/schema";
import { SUGGEST_PROMPT, streamChat, type LlmMessage } from "@/lib/llm";

export const maxDuration = 60;

const FALLBACK = [
  { label: "优化视觉样式", prompt: "优化整体视觉样式，让它更现代精致、更有设计感" },
  { label: "增加一个功能", prompt: "为应用增加一个实用的附加功能，并保持现有风格一致" },
  { label: "手机端适配", prompt: "优化手机端的响应式布局与触控交互体验" },
];

/**
 * 生成结束后的「下一步建议」：基于应用文档（或 HTML 摘要）+ 最近用户消息，
 * 让模型产出 3 条 {label, prompt}。失败/超时时返回通用兜底建议，前端始终有内容可展示。
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    projectId?: string;
  } | null;
  if (!body?.projectId) {
    return NextResponse.json({ error: "projectId 不能为空" }, { status: 400 });
  }

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, body.projectId));
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  // 建议基于当前版本（跟随 currentVersion 指针，与对话迭代基准一致）
  const [latest] = project.currentVersion != null
    ? await db
        .select()
        .from(artifacts)
        .where(
          and(
            eq(artifacts.projectId, project.id),
            eq(artifacts.version, project.currentVersion),
          ),
        )
        .limit(1)
    : await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.projectId, project.id))
        .orderBy(desc(artifacts.version))
        .limit(1);
  if (!latest) {
    return NextResponse.json({ suggestions: [] });
  }

  const recent = await db
    .select()
    .from(messages)
    .where(eq(messages.projectId, project.id))
    .orderBy(desc(messages.createdAt))
    .limit(4);

  const context = [
    `应用名称：${project.name}`,
    latest.wiki
      ? `应用文档（.wiki.md）：\n${latest.wiki.slice(0, 2500)}`
      : `应用 HTML 摘要：\n${latest.html.slice(0, 2500)}`,
    recent.length
      ? `用户最近的消息：\n${recent
          .reverse()
          .map((m) => `- ${m.role === "user" ? "用户" : "助手"}：${m.content.slice(0, 200)}`)
          .join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const llmMessages: LlmMessage[] = [
    { role: "system", content: SUGGEST_PROMPT },
    { role: "user", content: context },
  ];

  // 45s 超时兜底：建议是锦上添花，不能让用户等太久
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 45_000);
  try {
    let full = "";
    for await (const chunk of streamChat(llmMessages, timeout.signal)) {
      if (chunk.type === "content") full += chunk.text;
    }
    const suggestions = parseSuggestions(full);
    return NextResponse.json({
      suggestions: suggestions.length ? suggestions : FALLBACK,
    });
  } catch {
    return NextResponse.json({ suggestions: FALLBACK });
  } finally {
    clearTimeout(timer);
  }
}

/** 从模型输出里抠出 JSON 数组并校验字段；失败返回空数组 */
function parseSuggestions(text: string): { label: string; prompt: string }[] {
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start === -1 || end <= start) return [];
  try {
    const arr = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr
      .map((x) => x as { label?: unknown; prompt?: unknown })
      .filter(
        (x): x is { label: string; prompt: string } =>
          typeof x.label === "string" &&
          typeof x.prompt === "string" &&
          x.label.trim() !== "" &&
          x.prompt.trim() !== "",
      )
      .slice(0, 3)
      .map((x) => ({ label: x.label.trim(), prompt: x.prompt.trim() }));
  } catch {
    return [];
  }
}
