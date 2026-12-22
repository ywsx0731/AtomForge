import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { projects } from "@/db/schema";

type Params = { params: Promise<{ id: string }> };

/** 回滚：把项目当前版本指针切到历史版本 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = (await req.json()) as { version?: number };
  const version = body.version;
  if (!version) {
    return NextResponse.json({ error: "version 不能为空" }, { status: 400 });
  }

  const updated = await db
    .update(projects)
    .set({ currentVersion: version, updatedAt: Math.floor(Date.now() / 1000) })
    .where(and(eq(projects.id, id)))
    .returning({ currentVersion: projects.currentVersion });

  if (updated.length === 0) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  return NextResponse.json({ currentVersion: updated[0].currentVersion });
}
