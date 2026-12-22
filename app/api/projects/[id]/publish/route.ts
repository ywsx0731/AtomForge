import { and, eq, isNull, or } from "drizzle-orm";
import { customAlphabet } from "nanoid";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { projects } from "@/db/schema";

type Params = { params: Promise<{ id: string }> };

const slug = customAlphabet("23456789abcdefghjkmnpqrstuvwxyz", 10);

/** 一键发布：生成公开分享 slug */
export async function POST(_req: Request, { params }: Params) {
  const { id } = await params;

  const [project] = await db.select().from(projects).where(eq(projects.id, id));
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }
  if (project.currentVersion == null) {
    return NextResponse.json(
      { error: "还没有可发布的应用，请先生成" },
      { status: 400 },
    );
  }

  const newSlug = project.publishedSlug ?? slug();
  if (project.publishedSlug == null) {
    await db
      .update(projects)
      .set({ publishedSlug: newSlug })
      .where(and(eq(projects.id, id), or(isNull(projects.publishedSlug))));
  }

  return NextResponse.json({ slug: newSlug });
}
