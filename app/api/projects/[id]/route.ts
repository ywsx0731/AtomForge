import { and, asc, desc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { artifacts, messages, projects } from "@/db/schema";
import { parseFilesJson } from "@/lib/files";

type Params = { params: Promise<{ id: string }> };

export async function GET(_req: Request, { params }: Params) {
  const { id } = await params;
  const [project] = await db.select().from(projects).where(eq(projects.id, id));
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  const [msgs, arts] = await Promise.all([
    db
      .select()
      .from(messages)
      .where(eq(messages.projectId, id))
      .orderBy(asc(messages.createdAt)),
    db
      .select()
      .from(artifacts)
      .where(eq(artifacts.projectId, id))
      .orderBy(desc(artifacts.version)),
  ]);

  return NextResponse.json({
    project,
    messages: msgs,
    artifacts: arts.map((a) => ({ ...a, files: parseFilesJson(a.files) })),
  });
}

export async function DELETE(_req: Request, { params }: Params) {
  const { id } = await params;
  await db.delete(projects).where(and(eq(projects.id, id)));
  return NextResponse.json({ ok: true });
}
