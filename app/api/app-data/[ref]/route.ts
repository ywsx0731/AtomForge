import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { projects } from "@/db/schema";

type Params = { params: Promise<{ ref: string }> };

/**
 * 应用数据沙箱 API：生成的应用经 localStorage 垫片把用户数据同步到这里，
 * 服务端按项目落库（projects.appData）。ref 可以是项目 id（工作台预览）
 * 或发布 slug（分享页 / 全屏页）。无注册体系下项目 id / slug 即访问凭证，
 * 与项目本身相同的信任模型。
 *
 * CORS 放开为 *：沙箱 iframe（origin 为 null）里的垫片需要跨源 PUT。
 */

/** 单项目应用数据上限：防止异常应用把存储撑爆 */
const MAX_DATA_BYTES = 256 * 1024;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

/** ref 按项目 id 解析，未命中再按发布 slug 解析（分享页只有 slug） */
async function resolveProject(ref: string) {
  const [byId] = await db.select().from(projects).where(eq(projects.id, ref));
  if (byId) return byId;
  const [bySlug] = await db
    .select()
    .from(projects)
    .where(eq(projects.publishedSlug, ref))
    .limit(1);
  return bySlug ?? null;
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}

export async function GET(_req: Request, { params }: Params) {
  const { ref } = await params;
  const project = await resolveProject(ref);
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404, headers: CORS_HEADERS });
  }
  let data: Record<string, string> = {};
  try {
    data = project.appData ? (JSON.parse(project.appData) as Record<string, string>) : {};
  } catch {
    data = {};
  }
  return NextResponse.json({ data }, { headers: CORS_HEADERS });
}

export async function PUT(req: Request, { params }: Params) {
  const { ref } = await params;
  const project = await resolveProject(ref);
  if (!project) {
    return NextResponse.json({ error: "项目不存在" }, { status: 404, headers: CORS_HEADERS });
  }

  const body = (await req.json().catch(() => null)) as { data?: unknown } | null;
  const data = body?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return NextResponse.json({ error: "data 必须是键值对象" }, { status: 400, headers: CORS_HEADERS });
  }
  for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
    if (typeof k !== "string" || typeof v !== "string") {
      return NextResponse.json(
        { error: "data 的键和值都必须是字符串（localStorage 语义）" },
        { status: 400, headers: CORS_HEADERS },
      );
    }
  }
  const json = JSON.stringify(data);
  if (json.length > MAX_DATA_BYTES) {
    return NextResponse.json(
      { error: "应用数据超过 256KB 上限" },
      { status: 413, headers: CORS_HEADERS },
    );
  }

  await db
    .update(projects)
    .set({ appData: json, updatedAt: Math.floor(Date.now() / 1000) })
    .where(eq(projects.id, project.id));
  return NextResponse.json({ ok: true }, { headers: CORS_HEADERS });
}
