import { eq } from "drizzle-orm";
import { db } from "@/db";
import { artifacts, projects } from "@/db/schema";
import { withAppStorage } from "@/lib/files";
import { notFoundHtml } from "@/lib/markdown";

type Params = { params: Promise<{ slug: string }> };

/** 纯应用页：不带查看器框架、直接运行应用本身（查看器「全屏运行」打开的就是它） */
export async function GET(_req: Request, { params }: Params) {
  const { slug } = await params;

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.publishedSlug, slug));
  if (!project || project.currentVersion == null) {
    return new Response(notFoundHtml(), {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const arts = await db
    .select()
    .from(artifacts)
    .where(eq(artifacts.projectId, project.id));
  const current = arts.find((a) => a.version === project.currentVersion);
  if (!current) {
    return new Response(notFoundHtml(), {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const home = `${process.env.PUBLIC_BASE_URL ?? ""}/p/${slug}`;
  const badge = `<a href="${home}" target="_blank" rel="noopener" style="position:fixed;right:14px;bottom:14px;z-index:2147483647;background:#111827;color:#e5e7eb;font:12px/1.6 system-ui,sans-serif;padding:6px 12px;border-radius:9999px;text-decoration:none;opacity:.85;box-shadow:0 2px 8px rgba(0,0,0,.25)">⚡ Built with AtomForge</a>`;
  // 全屏页是顶层文档（真实 origin），localStorage 直接可用：垫片按 slug 加前缀
  // 隔离各应用的存储键，让生成的应用在这里也能持久化用户数据
  const stored = withAppStorage(current.html, { ns: `p/${slug}`, mode: "local" });
  const html = stored.includes("</body>")
    ? stored.replace("</body>", `${badge}\n</body>`)
    : stored + badge;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
