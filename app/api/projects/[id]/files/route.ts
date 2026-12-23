import { and, desc, eq } from "drizzle-orm";
import { nanoid } from "nanoid";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { artifacts, messages, projects } from "@/db/schema";
import { assembleFiles, INDEX_HTML, type VirtualFile } from "@/lib/files";

type Params = { params: Promise<{ id: string }> };

/** 校验前端提交的文件列表：路径合法、index.html 必须存在 */
function parseFiles(input: unknown): VirtualFile[] | null {
  if (!Array.isArray(input)) return null;
  const files: VirtualFile[] = [];
  for (const item of input) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as VirtualFile).path !== "string" ||
      typeof (item as VirtualFile).content !== "string"
    ) {
      return null;
    }
    const path = (item as VirtualFile).path;
    // 只允许拆分器产出的路径形态，防止路径穿越或写入任意文件
    if (!/^(index\.html|css\/[\w-]+\.css|js\/[\w-]+\.js)$/.test(path)) return null;
    files.push({ path, content: (item as VirtualFile).content });
  }
  return files.some((f) => f.path === INDEX_HTML) ? files : null;
}

/** 保存手动编辑：把虚拟文件列表重组为完整 HTML，存为新版本 */
export async function POST(req: Request, { params }: Params) {
  const { id } = await params;
  const body = (await req.json()) as { files?: unknown; baseVersion?: number };
  const files = parseFiles(body.files);
  if (!files) {
    return NextResponse.json({ error: "files 格式不合法" }, { status: 400 });
  }

  const [project] = await db.select().from(projects).where(eq(projects.id, id));
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404 });
  }

  const html = assembleFiles(files);
  if (!html.trim()) {
    return NextResponse.json({ error: "index.html 内容为空" }, { status: 400 });
  }

  // 文档不随手动编辑改动：从基准版本沿用 .wiki.md
  const baseVersion = body.baseVersion;
  const [base] = baseVersion
    ? await db
        .select({ wiki: artifacts.wiki })
        .from(artifacts)
        .where(and(eq(artifacts.projectId, id), eq(artifacts.version, baseVersion)))
    : [];

  const [maxArt] = await db
    .select({ v: artifacts.version })
    .from(artifacts)
    .where(eq(artifacts.projectId, id))
    .orderBy(desc(artifacts.version))
    .limit(1);
  const version = (maxArt?.v ?? 0) + 1;
  const now = Math.floor(Date.now() / 1000);
  const baseNote = body.baseVersion ? `基于 v${body.baseVersion}` : "基于最新版本";

  await db.batch([
    db.insert(artifacts).values({ id: nanoid(16), projectId: id, version, html, wiki: base?.wiki ?? null, createdAt: now }),
    db.insert(messages).values({
      id: nanoid(16),
      projectId: id,
      role: "assistant",
      content: `手动编辑代码，${baseNote}，已保存为新版本 v${version}`,
      artifactVersion: version,
      createdAt: now,
    }),
    db
      .update(projects)
      .set({ currentVersion: version, updatedAt: now })
      .where(and(eq(projects.id, id))),
  ]);

  return NextResponse.json({ version });
}
