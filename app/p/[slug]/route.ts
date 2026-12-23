import { eq } from "drizzle-orm";
import { db } from "@/db";
import { artifacts, projects } from "@/db/schema";
import { splitHtml, type VirtualFile } from "@/lib/files";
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

  const versions: ViewerVersion[] = arts
    .slice()
    .sort((a, b) => a.version - b.version)
    .map((a) => {
      const files: VirtualFile[] = splitHtml(a.html);
      if (a.wiki) files.push({ path: ".wiki.md", content: a.wiki });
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
