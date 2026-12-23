import { eq } from "drizzle-orm";
import { db } from "@/db";
import { artifacts, projects } from "@/db/schema";
import { esc, notFoundHtml, renderMarkdown } from "@/lib/markdown";

type Params = { params: Promise<{ slug: string }> };

/**
 * 公开的 .wiki.md 文档页：智能体生成的应用说明，分享链接的访客可读。
 * Markdown 渲染复用 lib/markdown.ts（标题/加粗/行内代码/代码块/列表），无额外依赖。
 */
export async function GET(_req: Request, { params }: Params) {
  const { slug } = await params;

  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.publishedSlug, slug));
  const current = project?.currentVersion
    ? (
        await db
          .select()
          .from(artifacts)
          .where(eq(artifacts.projectId, project.id))
      ).find((a) => a.version === project.currentVersion)
    : undefined;

  if (!current) {
    return new Response(notFoundHtml(), {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const body = current.wiki
    ? renderMarkdown(current.wiki)
    : `<p class="muted">该版本没有附带项目文档。</p>`;

  const html = `<!DOCTYPE html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(project.name)} · 项目文档</title>
<style>
  body{margin:0;background:#0a0a0b;color:#d4d4d4;font:15px/1.75 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif}
  main{max-width:720px;margin:0 auto;padding:48px 20px 80px}
  h1,h2,h3{color:#fafafa;line-height:1.3;margin:1.6em 0 .5em}
  h1{font-size:26px;margin-top:0}
  h2{font-size:20px;border-bottom:1px solid #27272a;padding-bottom:6px}
  code{background:#1c1c1f;border:1px solid #2c2c30;border-radius:5px;padding:1px 6px;font-size:.88em;font-family:ui-monospace,monospace;color:#c4b5fd}
  pre{background:#141416;border:1px solid #27272a;border-radius:10px;padding:14px 16px;overflow:auto}
  pre code{background:none;border:none;padding:0;color:#a1a1aa}
  ul{padding-left:1.3em}
  li{margin:.25em 0}
  .muted{color:#737373}
  .bar{display:flex;align-items:center;gap:10px;margin-bottom:8px}
  .bar a{color:#a78bfa;text-decoration:none;font-size:13px}
  .bar a:hover{text-decoration:underline}
  .tag{font-size:12px;color:#737373;background:#18181b;border:1px solid #27272a;border-radius:9999px;padding:2px 10px}
</style></head><body><main>
<div class="bar"><span class="tag">.wiki.md</span><span class="tag">${esc(project.name)} · v${current.version}</span><a href="${process.env.PUBLIC_BASE_URL ?? ""}/">⚡ AtomForge</a></div>
${body}
</main></body></html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}
