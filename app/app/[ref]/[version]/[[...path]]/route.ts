import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { artifacts, projects } from "@/db/schema";
import {
  INDEX_HTML,
  isValidProjectPath,
  parseFilesJson,
  splitHtml,
  withAppStorage,
} from "@/lib/files";
import { notFoundHtml } from "@/lib/markdown";

type Params = { params: Promise<{ ref: string; version: string; path?: string[] }> };

/**
 * 执行后端沙箱：生成的应用不再以 srcDoc 塞进 iframe，而是由后端按真实 URL
 * 托管文件服务（/app/<项目id|slug>/<版本>/<文件路径>）。工作台预览与分享查看器
 * 的 iframe 用 src 指向这里，多文件相对路径（css/style.css、js/app.js）真实生效。
 *
 * - index.html（及其他 .html）响应时注入 localStorage 垫片：服务端读出
 *   project.appData 快照注入首帧，写入防抖 PUT 回 /api/app-data/<ref>；
 * - ref 与 /api/app-data 一致接受项目 id 或发布 slug（无注册体系下即访问凭证）；
 * - 文件在 artifact 的文件列表里查找（无文件系统访问，天然无目录穿越），
 *   旧版本（files 为 null）回退 splitHtml 虚拟拆分。
 */

const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  xml: "application/xml; charset=utf-8",
};

function contentType(path: string): string {
  const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
  return MIME[ext] ?? "text/plain; charset=utf-8";
}

export async function GET(_req: Request, { params }: Params) {
  const { ref, version: versionRaw, path } = await params;

  const version = Number(versionRaw);
  if (!Number.isInteger(version) || version < 1) {
    return new Response("无效的版本号", { status: 404 });
  }

  // ref 按项目 id 解析，未命中再按发布 slug 解析（与 /api/app-data 相同的信任模型）
  let [project] = await db.select().from(projects).where(eq(projects.id, ref));
  if (!project) {
    [project] = await db
      .select()
      .from(projects)
      .where(eq(projects.publishedSlug, ref))
      .limit(1);
  }
  if (!project) {
    return new Response(notFoundHtml(), {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const [artifact] = await db
    .select()
    .from(artifacts)
    .where(and(eq(artifacts.projectId, project.id), eq(artifacts.version, version)))
    .limit(1);
  if (!artifact) {
    return new Response(notFoundHtml(), {
      status: 404,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  const files = parseFilesJson(artifact.files) ?? splitHtml(artifact.html);

  const filePath = path?.length ? path.join("/") : INDEX_HTML;
  if (!isValidProjectPath(filePath)) {
    return new Response("非法路径", { status: 404 });
  }
  const file = files.find((f) => f.path === filePath);
  if (!file) {
    if (filePath.endsWith(".html")) {
      return new Response(notFoundHtml(), {
        status: 404,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    return new Response("Not found", { status: 404 });
  }

  let content = file.content;
  if (filePath.endsWith(".html")) {
    // 入口文档注入存储垫片：快照来自服务端，首帧即有数据（相对 putUrl 同源直达）
    let snapshot: Record<string, string> = {};
    try {
      snapshot = project.appData ? (JSON.parse(project.appData) as Record<string, string>) : {};
    } catch {
      snapshot = {};
    }
    content = withAppStorage(content, { putUrl: `/api/app-data/${ref}`, snapshot });
  }

  return new Response(content, {
    headers: {
      "Content-Type": contentType(filePath),
      "Cache-Control": "no-store",
    },
  });
}
