import { eq } from "drizzle-orm";
import { db } from "@/db";
import { artifacts, projects } from "@/db/schema";

type Params = { params: Promise<{ slug: string }> };

/** 公开分享页：返回已发布应用的完整 HTML */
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

  const badge = `<a href="${process.env.PUBLIC_BASE_URL ?? ""}/" target="_blank" rel="noopener" style="position:fixed;right:14px;bottom:14px;z-index:2147483647;background:#111827;color:#e5e7eb;font:12px/1.6 system-ui,sans-serif;padding:6px 12px;border-radius:9999px;text-decoration:none;opacity:.85;box-shadow:0 2px 8px rgba(0,0,0,.25)">⚡ Built with AtomForge</a>`;
  const html = current.html.includes("</body>")
    ? current.html.replace("</body>", `${badge}\n</body>`)
    : current.html + badge;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function notFoundHtml() {
  return `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8"><title>未找到</title></head>
<body style="font-family:system-ui;display:flex;align-items:center;justify-content:center;height:100vh;color:#6b7280">
<div style="text-align:center"><p style="font-size:40px;margin:0">🔌</p><p>该链接不存在或应用已下线</p></div></body></html>`;
}
