"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type { ProjectDTO } from "@/lib/types";

const EXAMPLES = [
  "做一个番茄钟，带专注统计",
  "做一个个人作品集落地页，深色渐变风格",
  "做一个贪吃蛇小游戏，带最高分记录",
  "做一个记账本，可以分类和统计支出",
];

export default function Home() {
  const router = useRouter();
  const [prompt, setPrompt] = useState("");
  const [projects, setProjects] = useState<ProjectDTO[] | null>(null);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/projects")
      .then((r) => r.json())
      .then((d) => setProjects(d.projects))
      .catch(() => setProjects([]));
  }, []);

  async function remove(id: string) {
    if (deletingId) return;
    // 两步确认：第一次点变为"确认删除"，再点才真正删除
    if (confirmId !== id) {
      setConfirmId(id);
      setTimeout(() => setConfirmId((c) => (c === id ? null : c)), 3000);
      return;
    }
    setDeletingId(id);
    try {
      const res = await fetch(`/api/projects/${id}`, { method: "DELETE" });
      if (!res.ok) throw new Error("删除失败");
      setProjects((p) => p?.filter((x) => x.id !== id) ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
    } finally {
      setDeletingId(null);
      setConfirmId(null);
    }
  }

  async function create(text?: string) {
    const p = (text ?? prompt).trim();
    if (!p || creating) return;
    setCreating(true);
    setError(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: p }),
      });
      const data = (await res.json()) as {
        project?: { id: string };
        error?: string;
      };
      if (!res.ok || !data.project) throw new Error(data.error ?? "创建失败");
      router.push(`/project/${data.project.id}?prompt=${encodeURIComponent(p)}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "创建失败");
      setCreating(false);
    }
  }

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-1 flex-col px-6 pb-16">
      {/* Hero */}
      <div className="flex flex-col items-center pt-24 pb-12 text-center">
        <div className="mb-4 flex items-center gap-2 rounded-full border bg-surface px-4 py-1.5 text-xs text-neutral-400">
          <span>⚛</span> AtomForge · 智能体驱动的应用生成平台
        </div>
        <h1 className="bg-gradient-to-r from-white via-violet-200 to-violet-400 bg-clip-text text-4xl font-bold tracking-tight text-transparent sm:text-5xl">
          把想法变成可运行的应用
        </h1>
        <p className="mt-4 max-w-xl text-sm leading-relaxed text-neutral-400">
          一句话描述你的想法，智能体会规划实现步骤并生成可交互的单文件 Web
          应用。实时预览、多轮迭代、一键发布分享。
        </p>

        {/* 输入框 */}
        <div className="mt-8 w-full max-w-2xl rounded-2xl border bg-surface p-2 shadow-[0_0_40px_rgba(124,92,255,0.12)] transition focus-within:border-violet-500/60">
          <textarea
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                create();
              }
            }}
            rows={3}
            placeholder="描述你想创建的应用，例如：做一个番茄钟，带专注统计…"
            className="w-full resize-none bg-transparent px-3 py-2 text-sm outline-none placeholder:text-neutral-600"
          />
          <div className="flex items-center justify-between px-1 pb-1">
            <span className="text-[11px] text-neutral-600">
              Enter 发送 · Shift+Enter 换行
            </span>
            <button
              onClick={() => create()}
              disabled={!prompt.trim() || creating}
              className="rounded-xl bg-accent px-4 py-2 text-sm font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {creating ? "创建中…" : "开始生成 →"}
            </button>
          </div>
        </div>

        {/* 示例 */}
        <div className="mt-4 flex flex-wrap justify-center gap-2">
          {EXAMPLES.map((e) => (
            <button
              key={e}
              onClick={() => create(e)}
              disabled={creating}
              className="rounded-full border px-3.5 py-1.5 text-xs text-neutral-400 transition hover:border-violet-500/50 hover:text-violet-300 disabled:opacity-50"
            >
              {e}
            </button>
          ))}
        </div>

        {error && <p className="mt-4 text-sm text-red-400">{error}</p>}
      </div>

      {/* 项目列表 */}
      <div className="border-t pt-8">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-sm font-medium text-neutral-300">我的项目</h2>
          {projects && projects.length > 0 && (
            <span className="text-xs text-neutral-600">{projects.length} 个</span>
          )}
        </div>
        {projects == null ? (
          <p className="text-sm text-neutral-600">加载中…</p>
        ) : projects.length === 0 ? (
          <div className="rounded-2xl border border-dashed py-14 text-center text-sm text-neutral-600">
            还没有项目。输入一个想法，创建你的第一个应用 ✨
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {projects.map((p) => (
              <div
                key={p.id}
                className={`group rounded-xl border bg-surface p-4 transition hover:border-violet-500/50 ${
                  deletingId === p.id ? "opacity-40" : ""
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <a href={`/project/${p.id}`} className="min-w-0 flex-1">
                    <h3 className="line-clamp-2 text-sm font-medium text-neutral-200 group-hover:text-white">
                      {p.name}
                    </h3>
                  </a>
                  {p.publishedSlug && (
                    <span className="shrink-0 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-400">
                      已发布
                    </span>
                  )}
                </div>
                <div className="mt-3 flex items-center gap-3 text-[11px] text-neutral-600">
                  {p.currentVersion != null && (
                    <span className="text-violet-400/80">v{p.currentVersion}</span>
                  )}
                  <span>{formatTime(p.updatedAt)}</span>
                  <button
                    onClick={() => remove(p.id)}
                    disabled={deletingId === p.id}
                    className={`ml-auto rounded-md px-2 py-0.5 text-[11px] transition ${
                      confirmId === p.id
                        ? "bg-red-500/20 text-red-300 hover:bg-red-500/30"
                        : "text-neutral-600 opacity-0 hover:bg-white/5 hover:text-red-300 group-hover:opacity-100"
                    }`}
                  >
                    {deletingId === p.id
                      ? "删除中…"
                      : confirmId === p.id
                        ? "确认删除？"
                        : "删除"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}

function formatTime(unix: number) {
  const d = new Date(unix * 1000);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return d.toLocaleDateString("zh-CN");
}
