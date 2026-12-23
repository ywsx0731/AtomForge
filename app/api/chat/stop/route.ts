import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { projects } from "@/db/schema";

export const maxDuration = 60;

/**
 * 停止生成：给项目写入 cancel_at 标记。
 * 正在进行的 /api/chat 生成循环每 2s 轮询一次该标记，看到后中止且不落库。
 * 通过 DB 传递是因为 Vercel 上停止请求与生成请求可能落在不同实例。
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as {
    projectId?: string;
  } | null;
  if (!body?.projectId) {
    return NextResponse.json({ error: "projectId 不能为空" }, { status: 400 });
  }

  const [project] = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, body.projectId));
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  await db
    .update(projects)
    .set({ cancelAt: Math.floor(Date.now() / 1000) })
    .where(eq(projects.id, body.projectId));
  return NextResponse.json({ ok: true });
}
