import { sql } from "drizzle-orm";
import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  publishedSlug: text("published_slug"),
  currentVersion: integer("current_version"),
  createdAt: integer("created_at")
    .notNull()
    .default(sql`(unixepoch())`),
  updatedAt: integer("updated_at")
    .notNull()
    .default(sql`(unixepoch())`),
  // 生成取消标记：/api/chat/stop 写入时间戳，生成循环轮询到后中止（跨 serverless 实例用 DB 传递）
  cancelAt: integer("cancel_at"),
  // 生成进度草稿：流式期间的累积输出 JSON {t, r, at}（t=已生成文本 r=思考字数
  // at=写入时间）。页面刷新后本地流丢失，客户端轮询此草稿继续展示生成进度；
  // 生成结束/停止/失败/新生成开始时清空
  progress: text("progress"),
  // 应用数据沙箱：生成的应用通过 localStorage 垫片写入的用户数据（键值对 JSON，
  // 服务端按项目落库）。工作台预览 / 分享页 / 全屏页共享同一份，刷新与换设备不丢
  appData: text("app_data"),
});

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    role: text("role", { enum: ["user", "assistant"] }).notNull(),
    content: text("content").notNull(), // 助手消息存计划文本（不含代码）
    artifactVersion: integer("artifact_version"),
    createdAt: integer("created_at")
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (t) => [index("messages_project_idx").on(t.projectId, t.createdAt)],
);

export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    html: text("html").notNull(),
    // 真实多文件列表（VirtualFile[] JSON）；旧版本为 null，读取时回退虚拟拆分 html
    files: text("files"),
    wiki: text("wiki"), // 智能体生成的应用文档（.wiki.md），旧版本/缺失时为 null
    createdAt: integer("created_at")
      .notNull()
      .default(sql`(unixepoch())`),
  },
  (t) => [uniqueIndex("artifacts_project_version_idx").on(t.projectId, t.version)],
);

export type Project = typeof projects.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Artifact = typeof artifacts.$inferSelect;
