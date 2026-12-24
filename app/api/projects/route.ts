import { nanoid } from "nanoid";
import { desc } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { projects } from "@/db/schema";

export async function GET() {
  // 列表不取 progress（生成进度草稿可能很大，仪表盘用不到）
  const rows = await db
    .select({
      id: projects.id,
      name: projects.name,
      publishedSlug: projects.publishedSlug,
      currentVersion: projects.currentVersion,
      createdAt: projects.createdAt,
      updatedAt: projects.updatedAt,
    })
    .from(projects)
    .orderBy(desc(projects.updatedAt))
    .limit(100);
  return NextResponse.json({ projects: rows });
}

export async function POST(req: Request) {
  const body = (await req.json()) as { prompt?: string };
  const prompt = body.prompt?.trim();
  if (!prompt) {
    return NextResponse.json({ error: "prompt 不能为空" }, { status: 400 });
  }

  const id = nanoid(12);
  const name = prompt.length > 24 ? `${prompt.slice(0, 24)}…` : prompt;
  const now = Math.floor(Date.now() / 1000);

  await db
    .insert(projects)
    .values({ id, name, createdAt: now, updatedAt: now });

  return NextResponse.json({ project: { id, name } });
}
