import { nanoid } from "nanoid";
import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { artifacts, messages, projects } from "@/db/schema";

type Params = { params: Promise<{ slug: string }> };

/**
 * 创作同款：公开分享页访客一键把应用复制为自己的项目（免登录）。
 * 复制全部消息与版本（内容不变），副本不自动发布，进入工作台即可继续迭代。
 */
export async function POST(_req: Request, { params }: Params) {
  const { slug } = await params;

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.publishedSlug, slug));
  if (!project || project.currentVersion == null) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  const [arts, msgs] = await Promise.all([
    db.select().from(artifacts).where(eq(artifacts.projectId, project.id)),
    db.select().from(messages).where(eq(messages.projectId, project.id)),
  ]);

  const id = nanoid(12);
  const now = Math.floor(Date.now() / 1000);
  await db.batch([
    db.insert(projects).values({
      id,
      name: project.name,
      currentVersion: project.currentVersion,
      createdAt: now,
      updatedAt: now,
    }),
    ...arts.map((a) =>
      db.insert(artifacts).values({
        id: nanoid(16),
        projectId: id,
        version: a.version,
        html: a.html,
        files: a.files,
        wiki: a.wiki,
        createdAt: a.createdAt,
      }),
    ),
    ...msgs.map((m) =>
      db.insert(messages).values({
        id: nanoid(16),
        projectId: id,
        role: m.role,
        content: m.content,
        artifactVersion: m.artifactVersion,
        createdAt: m.createdAt,
      }),
    ),
  ]);

  return NextResponse.json({ id });
}
