import { asc, eq } from "drizzle-orm";
import { db } from "@/db";
import { artifacts, messages, projects } from "@/db/schema";
import { parseFilesJson, splitHtml, type VirtualFile } from "@/lib/files";
import { buildMetaFiles } from "@/lib/meta";
import { notFoundHtml, renderMarkdown } from "@/lib/markdown";
import { viewerHtml, type ViewerVersion } from "@/lib/share";

type Params = { params: Promise<{ slug: string }> };

/**
 * 公开分享页：查看器（参考 atoms.dev share page）。
 * 预览 / 代码 / 文档三个页签 + 版本切换 + 全屏运行 + 创作同款，
 * 应用本体在沙箱 iframe 中运行；纯应用页在 /p/<slug>/raw。
 */
export async function GET(_req: Request, { params }: Params) {
  const { slug } = await params;

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.publishedSlug, slug));
  if (!project || project.currentVersion == null) {
    return notFound();
  }

  const arts = await db
    .select()
    .from(artifacts)
    .where(eq(artifacts.projectId, project.id));
  if (!arts.some((a) => a.version === project.currentVersion)) {
    return notFound();
  }

  // .atomforge/ 元数据文件由项目数据派生（与工作区文件树一致），随代码页签只读展示
  const msgs = await db
    .select()
    .from(messages)
    .where(eq(messages.projectId, project.id))
    .orderBy(asc(messages.createdAt));
  const metaFiles = buildMetaFiles(
    project,
    msgs,
    arts.map((a) => ({ ...a, files: parseFilesJson(a.files) })),
  );

  const versions: ViewerVersion[] = arts
    .slice()
    .sort((a, b) => a.version - b.version)
    .map((a) => {
      // 真实多文件优先；旧版本（files 为 null）回退虚拟拆分
      const files: VirtualFile[] = parseFilesJson(a.files) ?? splitHtml(a.html);
      if (a.wiki) files.push({ path: ".wiki.md", content: a.wiki });
      files.push(...metaFiles);
      return {
        v: a.version,
        html: a.html,
        files,
        wikiHtml: a.wiki ? renderMarkdown(a.wiki) : "",
      };
    });

  return new Response(
    viewerHtml({
      name: project.name,
      slug,
      current: project.currentVersion,
      versions,
    }),
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    },
  );
}

function notFound() {
  return new Response(notFoundHtml(), {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
