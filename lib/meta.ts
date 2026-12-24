/**
 * .atomforge/ 项目元数据：对标 atoms.dev 的 .atoms/ 目录（ATOMS/ARCHITECTURE/PROGRESS）。
 * 与 .wiki.md（智能体撰写的应用文档）不同，这里的文件由已有数据（消息、版本、计划文本）
 * 派生生成，零额外 LLM 成本，随对话与版本自动更新；在文件树中只读展示。
 */

import type { VirtualFile } from "@/lib/files";
import { APPROVAL_MARKER } from "@/lib/llm";
import type { ArtifactDTO, MessageDTO, ProjectDTO } from "@/lib/types";

export const META_DIR = ".atomforge";

/** 组装 .atomforge/ 元数据文件；没有对话时返回空（文件树保持干净） */
export function buildMetaFiles(
  project: ProjectDTO | null,
  msgs: MessageDTO[],
  artifacts: ArtifactDTO[],
): VirtualFile[] {
  if (!project || msgs.length === 0) return [];

  return [
    { path: `${META_DIR}/ATOMS.md`, content: atomsMd(project, msgs, artifacts) },
    { path: `${META_DIR}/PROGRESS.md`, content: progressMd(project, msgs, artifacts) },
    { path: `${META_DIR}/ARCHITECTURE.md`, content: architectureMd(msgs, artifacts, project.currentVersion) },
  ];
}

/** 版本产物描述：真实多文件优先，旧版本（files 为 null）按单文件统计 */
function artifactShape(art: ArtifactDTO | undefined): string {
  if (!art) return "-";
  if (art.files?.length) {
    const lines = art.files.reduce((n, f) => n + f.content.split("\n").length, 0);
    return `${art.files.length} 个文件 · ${lines} 行`;
  }
  return `index.html · ${art.html.split("\n").length} 行`;
}

/** 按时间顺序把消息配对成「需求 → 版本产出」记录行 */
function versionRows(
  msgs: MessageDTO[],
  artifacts: ArtifactDTO[],
  withLines: boolean,
): string[] {
  const rows: string[] = [];
  let pendingReq: string | null = null;
  for (const m of msgs) {
    if (m.role === "user") {
      // 批准方案的标记消息不算需求（可能带"补充：…"后缀），避免覆盖前面的真实需求备注
      if (!m.content.startsWith(APPROVAL_MARKER)) pendingReq = m.content;
      continue;
    }
    if (m.artifactVersion == null) continue;
    const kind =
      pendingReq == null ? "手动编辑" : m.artifactVersion === 1 ? "初始需求" : "迭代";
    const note = oneLine(pendingReq ?? m.content);
    const art = artifacts.find((a) => a.version === m.artifactVersion);
    const lines = withLines ? `（${artifactShape(art)}）` : "";
    rows.push(
      `| ${fmtTime(m.createdAt)} | ${kind} | ${note}${lines} | v${m.artifactVersion} |`,
    );
    pendingReq = null;
  }
  return rows;
}

/** 项目上下文：概览 + 需求记录 */
function atomsMd(project: ProjectDTO, msgs: MessageDTO[], artifacts: ArtifactDTO[]): string {
  return `---
project: ${project.name}
version: v${project.currentVersion ?? "-"}
updated: ${fmtTime(project.updatedAt)}
---

# 项目上下文

由 AtomForge 智能体维护的项目元数据，随对话与版本自动更新。

## 概览

| 项 | 值 |
|---|---|
| 项目名 | ${project.name} |
| 当前版本 | v${project.currentVersion ?? "-"}（共 ${artifacts.length} 个版本） |
| 发布状态 | ${project.publishedSlug ? `已发布（/p/${project.publishedSlug}）` : "未发布"} |
| 产物形态 | ${artifactShape(artifacts.find((a) => a.version === project.currentVersion))}，浏览器直接运行 |

## 需求记录

| 时间 | 类型 | 需求 / 变更 | 产出 |
|---|---|---|---|
${versionRows(msgs, artifacts, false).join("\n")}
`;
}

/** 需求与进度：需求概述 + 版本进度表 */
function progressMd(project: ProjectDTO, msgs: MessageDTO[], artifacts: ArtifactDTO[]): string {
  const firstReq = msgs.find((m) => m.role === "user")?.content ?? "";
  const rows = versionRows(msgs, artifacts, true).map((r) => `${r.slice(0, -2)} | ✅ 已完成 |`);
  return `# 需求与进度

## 需求概述

${truncate(firstReq.replace(/\s+/g, " ").trim(), 300)}

## 版本进度

| 时间 | 类型 | 说明 | 版本 | 状态 |
|---|---|---|---|---|
${rows.join("\n")}

当前版本：v${project.currentVersion ?? "-"}（历史版本可在版本栏切换，支持一键回滚）
`;
}

/** 架构说明：按最新版本文件派生的技术形态 + 该版本助手消息的实现方案 */
function architectureMd(
  msgs: MessageDTO[],
  artifacts: ArtifactDTO[],
  version: number | null,
): string {
  const plan =
    msgs.find((m) => m.role === "assistant" && m.artifactVersion === version)?.content ?? "";
  const files = artifacts.find((a) => a.version === version)?.files ?? null;
  const shape = files?.length
    ? `多文件项目：入口 index.html + 相对路径引用的本地文件（${files.map((f) => f.path).join("、")}）`
    : "单文件自包含 HTML：内联 CSS / JS，浏览器打开即用";
  return `# 架构说明

## 技术形态

- ${shape}；无构建、无后端
- 预览运行在 sandbox iframe 中；平台内置 localStorage / sessionStorage 持久化垫片，应用数据按项目隔离保存、跨刷新恢复
- 样式以本地 CSS 文件/内联 CSS 为主，允许 Tailwind CDN；多轮迭代按文件重写（未提及的文件保持不变）+ 版本留存

## 实现方案（v${version ?? "-"})

${truncate(plan.trim(), 800) || "（暂无）"}
`;
}

function oneLine(s: string): string {
  return truncate(s.replace(/\s+/g, " ").trim(), 60);
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

function fmtTime(sec: number): string {
  const d = new Date(sec * 1000);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
