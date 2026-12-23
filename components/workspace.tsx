"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import type { ArtifactDTO, MessageDTO, ProjectDTO } from "@/lib/types";
import { StreamParser } from "@/lib/parse";
import { APPROVAL_MARKER } from "@/lib/llm";
import { buildMetaFiles } from "@/lib/meta";
import CodePanel from "@/components/code-panel";

type Props = { projectId: string };

type StreamState = {
  plan: string;
  code: string;
  writingCode: boolean;
  /** 构建阶段（方案已批准）为 true：「制定方案」步骤直接显示完成 */
  planApproved?: boolean;
  reasoningChars?: number;
};

// navigator.clipboard 仅在安全上下文（HTTPS / localhost）可用，
// 局域网 IP 通过 HTTP 访问时需回退到 execCommand
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

/** 方案确认倒计时（秒），归零自动按当前勾选批准 */
const PLAN_COUNTDOWN_SEC = 60;

/**
 * 解析方案消息为「概述 + 3 个可勾选条目」。
 * PLAN_PROMPT 约定格式：第一行概述，随后 "1. xxx" 编号行；
 * 解析不出条目时整体作为概述展示（退化为整份确认）。
 */
function parsePlanOptions(content: string): { intro: string; options: string[] } {
  const lines = content
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const options: string[] = [];
  const introLines: string[] = [];
  for (const line of lines) {
    const m = line.match(/^\d+[.、)）]\s*(.+)$/);
    if (m) options.push(m[1]);
    else introLines.push(line);
  }
  // 少于 2 条说明模型没按格式输出，不提供勾选
  return options.length >= 2
    ? { intro: introLines.join("\n"), options }
    : { intro: content, options: [] };
}

export default function Workspace({ projectId }: Props) {
  const searchParams = useSearchParams();

  const [project, setProject] = useState<ProjectDTO | null>(null);
  const [msgs, setMsgs] = useState<MessageDTO[]>([]);
  const [artifacts, setArtifacts] = useState<ArtifactDTO[]>([]);
  const [loading, setLoading] = useState(true);
  const [stream, setStream] = useState<StreamState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [tab, setTab] = useState<"preview" | "code">("preview");
  const [previewVersion, setPreviewVersion] = useState<number | null>(null);
  const [publishing, setPublishing] = useState(false);
  const [copied, setCopied] = useState(false);
  const [hasUnsaved, setHasUnsaved] = useState(false);
  // 孤儿生成：最后一条是用户消息但超过服务端 maxDuration 上限仍无结果，
  // 说明那次生成已被服务端终止（Vercel 函数超时被杀时无法落库任何错误信息）
  const [staleGeneration, setStaleGeneration] = useState(false);
  const startedRef = useRef(false);
  const sendingRef = useRef(false);
  const chatEndRef = useRef<HTMLDivElement>(null);

  const currentVersion = project?.currentVersion ?? null;

  const refresh = useCallback(async () => {
    const res = await fetch(`/api/projects/${projectId}`);
    if (!res.ok) throw new Error("加载项目失败");
    const data = (await res.json()) as {
      project: ProjectDTO;
      messages: MessageDTO[];
      artifacts: ArtifactDTO[];
    };
    setProject(data.project);
    setMsgs(data.messages);
    setArtifacts(data.artifacts);
    return data;
  }, [projectId]);

  // 初始加载 + 自动执行首条 prompt（从首页创建跳转过来）
  useEffect(() => {
    if (startedRef.current) return;
    startedRef.current = true;
    (async () => {
      try {
        const data = await refresh();
        // 先解除加载态再启动首条生成，否则生成期间整个页面停在"加载中…"
        setLoading(false);
        const prompt = searchParams.get("prompt");
        if (prompt && data.messages.length === 0) {
          await send(prompt);
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : "加载失败");
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [msgs.length, stream?.plan, stream?.code]);

  // 生成进行中检测：最后一条是用户消息且本地没有活跃流，
  // 说明生成由刷新前的页面或其他标签页发起 —— 轮询等待结果，完成后自动展示。
  // 超过远程生成时限仍无结果则判定为孤儿生成，停止轮询并提示重试
  const REMOTE_GENERATION_LIMIT_SEC = 360; // 服务端 maxDuration 300s + 余量
  const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
  const generatingRemotely =
    !stream && !staleGeneration && lastMsg?.role === "user";

  useEffect(() => {
    if (!generatingRemotely) return;
    const check = async () => {
      try {
        const data = await refresh();
        const last = data.messages[data.messages.length - 1];
        if (last && last.role === "assistant") {
          setStaleGeneration(false);
          // 方案阶段完成（还没有任何版本）：等待用户批准，不切预览
          if (data.artifacts.length > 0) {
            const v = latestArtifactVersion(data.artifacts);
            setPreviewVersion(v ?? data.project.currentVersion ?? null);
            setTab("preview");
          }
        } else if (
          last &&
          Math.floor(Date.now() / 1000) - last.createdAt >
            REMOTE_GENERATION_LIMIT_SEC
        ) {
          setStaleGeneration(true);
        }
      } catch {
        // 轮询失败忽略，下一轮重试
      }
    };
    // 立即判一次：刷新打开孤儿生成页面时不用等第一个轮询周期
    check();
    const timer = setInterval(check, 4000);
    return () => clearInterval(timer);
  }, [generatingRemotely, refresh]);

  // 等待方案确认：最后一条是无版本的方案消息，且项目还没有任何版本
  // （从消息列表派生，刷新页面不丢卡片）
  const pendingApproval =
    !stream &&
    !staleGeneration &&
    artifacts.length === 0 &&
    lastMsg?.role === "assistant" &&
    lastMsg.artifactVersion == null;

  // 待确认方案的「概述 + 可勾选条目」（按消息 id 缓存，避免无关刷新重置勾选）
  const planOptions = useMemo(() => {
    if (!pendingApproval || !lastMsg) return null;
    return parsePlanOptions(lastMsg.content);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingApproval, lastMsg?.id]);

  // 勾选状态与补充要求：新方案出来时重置（默认全选）
  const [planSelections, setPlanSelections] = useState<boolean[]>([]);
  const [planExtra, setPlanExtra] = useState("");
  useEffect(() => {
    if (planOptions) {
      setPlanSelections(planOptions.options.map(() => true));
      setPlanExtra("");
    }
  }, [planOptions]);

  // 批准倒计时：卡片出现后 60s 归零，自动按当前勾选与补充内容批准
  const [approvalLeft, setApprovalLeft] = useState<number | null>(null);
  useEffect(() => {
    if (!pendingApproval) {
      setApprovalLeft(null);
      return;
    }
    setApprovalLeft(PLAN_COUNTDOWN_SEC);
    const timer = setInterval(
      () => setApprovalLeft((s) => (s == null ? null : s - 1)),
      1000,
    );
    return () => clearInterval(timer);
  }, [pendingApproval, lastMsg?.id]);

  /**
   * 与 /api/chat 的流式交互（发送需求与批准方案共用）：
   * 处理 SSE 事件，成功后刷新数据；普通生成完成会切到预览。
   * 返回 "plan"（方案已就绪待批准）或 "done"（版本已生成）。
   */
  async function runChat(
    body: Record<string, unknown>,
    optimisticUserMsg: string,
    planApproved = false,
  ): Promise<"plan" | "done"> {
    // stream 是异步 state，快速连点时闭包里可能还是旧值，用 ref 同步防重
    if (sendingRef.current) return "done";
    sendingRef.current = true;
    setError(null);
    // 乐观插入用户消息
    setMsgs((m) => [
      ...m,
      {
        id: `tmp-${Date.now()}`,
        projectId,
        role: "user",
        content: optimisticUserMsg,
        artifactVersion: null,
        createdAt: Math.floor(Date.now() / 1000),
      },
    ]);
    setStream({ plan: "", code: "", writingCode: false, planApproved });
    setStaleGeneration(false);

    const parser = new StreamParser();
    try {
      const res = await fetch(`/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok || !res.body) {
        const data = (await res.json().catch(() => null)) as
          | { error?: string }
          | null;
        throw new Error(data?.error ?? "请求失败");
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let failed: string | null = null;
      let gotDone = false;
      let gotPlanReady = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const evt of events) {
          if (!evt.startsWith("data: ")) continue;
          const payload = JSON.parse(evt.slice(6)) as {
            type: "delta" | "reasoning" | "done" | "error" | "plan_ready";
            text?: string;
            chars?: number;
            version?: number;
            message?: string;
          };
          if (payload.type === "delta" && payload.text) {
            const s = parser.push(payload.text);
            setStream({ ...s, writingCode: parser.isWritingCode, planApproved });
          } else if (payload.type === "reasoning") {
            // 推理模型思考中：展示思考进度
            setStream((s) =>
              s ? { ...s, reasoningChars: payload.chars ?? 0 } : s,
            );
          } else if (payload.type === "error") {
            failed = payload.message ?? "生成失败";
          } else if (payload.type === "done") {
            gotDone = true;
          } else if (payload.type === "plan_ready") {
            gotPlanReady = true;
          }
        }
      }
      if (failed) throw new Error(failed);
      // 流结束但没收到 done/plan_ready：服务端被中断（超时/重启），结果不会落库
      if (!gotDone && !gotPlanReady)
        throw new Error("生成中断，请重新发送需求重试");

      // 完成：刷新真实数据（方案阶段只刷新，不切预览）
      const data = await refresh();
      if (gotPlanReady) return "plan";
      const v = latestArtifactVersion(data.artifacts);
      setPreviewVersion(v ?? data.project.currentVersion ?? null);
      setTab("preview");
      return "done";
    } catch (e) {
      setError(e instanceof Error ? e.message : "生成失败，请重试");
      await refresh().catch(() => {});
      throw e instanceof Error ? e : new Error("生成失败");
    } finally {
      setStream(null);
      sendingRef.current = false;
    }
  }

  async function send(text: string) {
    const content = text.trim();
    if (!content || stream || sendingRef.current) return;
    setInput("");
    await runChat({ projectId, message: content }, content);
  }

  /** 批准实现方案（按当前勾选与补充内容）：进入构建阶段，服务端插入批准标记消息 */
  async function approveNow() {
    if (stream || sendingRef.current || !planOptions) return;
    const selected =
      planOptions.options.length >= 2
        ? planOptions.options.filter((_, i) => planSelections[i])
        : [];
    const extra = planExtra.trim();
    const marker = extra
      ? `${APPROVAL_MARKER}\n补充：${extra}`
      : APPROVAL_MARKER;
    try {
      await runChat(
        {
          projectId,
          approvePlan: true,
          selectedOptions: selected,
          extra: extra || undefined,
        },
        marker,
        true,
      );
    } catch {
      // 错误已在 runChat 中展示
    }
  }

  // 倒计时归零：自动批准（手动点击同一入口）
  useEffect(() => {
    if (approvalLeft != null && approvalLeft <= 0) {
      setApprovalLeft(null);
      void approveNow();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [approvalLeft]);

  async function rollback(version: number) {
    if (!project) return;
    await fetch(`/api/projects/${projectId}/rollback`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version }),
    });
    await refresh();
    setPreviewVersion(version);
    setTab("preview");
  }

  async function publish() {
    if (!project || publishing) return;
    setPublishing(true);
    try {
      const res = await fetch(`/api/projects/${projectId}/publish`, {
        method: "POST",
      });
      const data = (await res.json()) as { slug?: string; error?: string };
      if (!res.ok || !data.slug) throw new Error(data.error ?? "发布失败");
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "发布失败");
    } finally {
      setPublishing(false);
    }
  }

  const shownVersion = previewVersion ?? currentVersion;
  const shownArtifact = artifacts.find((a) => a.version === shownVersion);

  // .atomforge/ 元数据从当前对话与版本派生，随消息/版本变化自动更新
  const metaFiles = useMemo(
    () => buildMetaFiles(project, msgs, artifacts),
    [project, msgs, artifacts],
  );

  // 代码面板保存成功：与生成完成一致，刷新后自动切到预览
  const handleSaved = useCallback(
    async (v: number) => {
      setHasUnsaved(false);
      await refresh();
      setPreviewVersion(v);
      setTab("preview");
    },
    [refresh],
  );
  const handleDirtyChange = useCallback((d: boolean) => setHasUnsaved(d), []);

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center text-sm text-neutral-500">
        加载中…
      </div>
    );
  }
  if (!project) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-4 text-sm text-neutral-500">
        项目不存在
        <Link href="/" className="text-violet-400 hover:underline">
          返回首页
        </Link>
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col">
      {/* 顶栏 */}
      <header className="flex items-center gap-3 border-b px-4 py-2.5">
        <Link
          href="/"
          className="flex items-center gap-2 text-sm font-semibold text-neutral-200 hover:text-white"
        >
          <span className="text-base">⚛</span> AtomForge
        </Link>
        <span className="text-neutral-600">/</span>
        <h1 className="max-w-[30vw] truncate text-sm text-neutral-300">
          {project.name}
        </h1>
        <div className="ml-auto flex items-center gap-2">
          {project.publishedSlug && (
            <div className="flex items-center gap-1 rounded-lg border bg-surface px-2 py-1 text-xs text-neutral-300">
              <span className="text-emerald-400">●</span>
              <input
                readOnly
                value={`${typeof window !== "undefined" ? window.location.origin : ""}/p/${project.publishedSlug}`}
                className="w-[210px] bg-transparent outline-none"
                onFocus={(e) => e.target.select()}
              />
              <button
                className="rounded px-1.5 py-0.5 hover:bg-white/10"
                onClick={async () => {
                  await copyText(
                    `${window.location.origin}/p/${project.publishedSlug}`,
                  );
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                {copied ? "已复制" : "复制"}
              </button>
            </div>
          )}
          <button
            onClick={publish}
            disabled={publishing || currentVersion == null}
            className="rounded-lg bg-accent px-3.5 py-1.5 text-sm font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {project.publishedSlug ? "更新发布" : "发布"}
          </button>
        </div>
      </header>

      <div className="flex min-h-0 flex-1">
        {/* 左：对话面板 */}
        <section className="flex w-[420px] min-w-[360px] flex-col border-r">
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4">
            <IntroCard />
            {msgs.map((m) =>
              m.role === "user" ? (
                <div key={m.id} className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-accent-soft px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap">
                    {m.content}
                  </div>
                </div>
              ) : pendingApproval && planOptions && m.id === lastMsg?.id ? (
                <PlanApprovalCard
                  key={m.id}
                  intro={planOptions.intro}
                  options={planOptions.options}
                  selections={planSelections}
                  countdown={approvalLeft}
                  extra={planExtra}
                  onToggle={(i) =>
                    setPlanSelections((s) =>
                      s.map((v, j) => (j === i ? !v : v)),
                    )
                  }
                  onExtra={setPlanExtra}
                  onApprove={() => void approveNow()}
                  onReplan={() => void send("重新制定一份实现方案")}
                />
              ) : (
                <AgentMessage key={m.id} msg={m} artifacts={artifacts} />
              ),
            )}

            {stream && (
              <div className="space-y-2">
                <AgentHeader
                  label={stream.planApproved ? "正在生成应用…" : "正在制定实现方案…"}
                />
                <StepsTimeline stream={stream} />
                {!stream.writingCode && stream.plan && (
                  <p className="text-sm leading-relaxed whitespace-pre-wrap text-neutral-300">
                    {stream.plan}
                  </p>
                )}
                {stream.writingCode && (
                  <div className="rounded-xl border bg-surface p-3">
                    <div className="mb-1.5 flex items-center gap-2 font-mono text-[11px] text-neutral-500">
                      <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />
                      index.html · {stream.code.split("\n").length} 行
                    </div>
                    <pre className="max-h-40 overflow-hidden font-mono text-[11px] leading-4 break-all whitespace-pre-wrap text-neutral-400">
                      {stream.code.slice(-600) || "…"}
                    </pre>
                  </div>
                )}
                {!stream.plan && !stream.code && (
                  <div className="flex gap-1 px-1">
                    <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                    <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                    <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                  </div>
                )}
              </div>
            )}

            {generatingRemotely && (
              <div className="space-y-2">
                <AgentHeader label="正在生成中…（推理模型思考较慢，完成后自动显示）" />
                <div className="flex gap-1 px-1">
                  <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                  <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                  <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                </div>
              </div>
            )}

            {staleGeneration && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-300">
                上一次生成未完成（服务端超时或连接中断）。请把需求重新发送一次重试；若反复失败，可试试更简短的需求描述。
              </div>
            )}

            {error && (
              <div className="rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-sm text-red-300">
                {error}
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          {/* 输入框 */}
          <div className="border-t p-3">
            <div className="rounded-xl border bg-surface p-2 transition focus-within:border-violet-500/60">
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send(input);
                  }
                }}
                rows={2}
                placeholder={
                  currentVersion == null
                    ? "描述你想创建的应用…"
                    : "描述要修改的地方，继续迭代…"
                }
                className="max-h-32 w-full resize-none bg-transparent px-1.5 py-1 text-sm outline-none placeholder:text-neutral-600"
                disabled={!!stream}
              />
              <div className="flex justify-end px-1 pt-1">
                <button
                  onClick={() => send(input)}
                  disabled={!input.trim() || !!stream}
                  className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {stream ? "生成中…" : currentVersion == null ? "生成应用" : "发送"}
                </button>
              </div>
            </div>
          </div>
        </section>

        {/* 右：预览 / 代码 */}
        <section className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-2 border-b px-3 py-2">
            <TabBtn active={tab === "preview"} onClick={() => setTab("preview")}>
              预览
            </TabBtn>
            <TabBtn active={tab === "code"} onClick={() => setTab("code")}>
              代码
            </TabBtn>

            <div className="ml-auto flex items-center gap-1.5">
              {artifacts.length > 0 && (
                <span className="mr-1 text-[11px] text-neutral-600">版本</span>
              )}
              {[...artifacts].reverse().map((a) => {
                const isCurrent = a.version === currentVersion;
                return (
                  <button
                    key={a.version}
                    onClick={() => setPreviewVersion(a.version)}
                    title={isCurrent ? "当前版本" : "点击查看，可回滚"}
                    className={`rounded-md px-2 py-1 font-mono text-[11px] transition ${
                      shownVersion === a.version
                        ? "bg-accent-soft text-violet-300"
                        : "text-neutral-500 hover:bg-white/5"
                    }`}
                  >
                    v{a.version}
                    {isCurrent && (
                      <span className="ml-1 inline-block h-1.5 w-1.5 rounded-full bg-emerald-400 align-middle" />
                    )}
                  </button>
                );
              })}
              {shownVersion != null &&
                currentVersion != null &&
                shownVersion !== currentVersion && (
                  <button
                    onClick={() => rollback(shownVersion)}
                    className="ml-1 rounded-md border px-2 py-1 text-[11px] text-amber-300 hover:bg-white/5"
                  >
                    回滚到 v{shownVersion}
                  </button>
                )}
            </div>
          </div>

          {/* 预览与代码两个页签常驻挂载：切到预览不丢失代码面板的未保存编辑 */}
          <div
            className={`flex min-h-0 flex-1 flex-col ${tab === "preview" ? "" : "hidden"}`}
          >
            {hasUnsaved && shownArtifact && !stream && (
              <div className="border-b border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-300">
                代码有未保存的修改，此预览仍是 v{shownVersion} 的内容 ——
                到「代码」页签保存后生效
              </div>
            )}
            <div className="min-h-0 flex-1">
              {shownArtifact ? (
                <iframe
                  key={shownVersion}
                  title="应用预览"
                  srcDoc={shownArtifact.html}
                  sandbox="allow-scripts allow-forms allow-modals allow-popups"
                  className="h-full w-full bg-white"
                />
              ) : (
                <EmptyPreview streaming={!!stream} />
              )}
            </div>
          </div>
          <div className={`min-h-0 flex-1 ${tab === "code" ? "" : "hidden"}`}>
            {stream ? (
              // 生成流式期间：实时滚动展示正在生成的代码
              <pre className="h-full overflow-auto p-4 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-neutral-300">
                {stream.code ||
                  (stream.planApproved
                    ? "等待代码输出…"
                    : "方案制定中，确认后开始编写代码…")}
              </pre>
            ) : shownArtifact ? (
              <CodePanel
                key={shownVersion}
                projectId={projectId}
                html={shownArtifact.html}
                version={shownVersion}
                wiki={shownArtifact.wiki}
                metaFiles={metaFiles}
                onDirtyChange={handleDirtyChange}
                onSaved={handleSaved}
              />
            ) : (
              <EmptyPreview streaming={false} />
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

function latestArtifactVersion(arts: ArtifactDTO[]): number | null {
  return arts.length ? Math.max(...arts.map((a) => a.version)) : null;
}

function IntroCard() {
  return (
    <div className="rounded-xl border border-dashed px-3.5 py-3 text-xs leading-relaxed text-neutral-500">
      <span className="font-medium text-neutral-400">如何使用：</span>
      描述你想做的应用，智能体会先给出实现计划，再自动生成可运行的单文件
      Web 应用。生成后可以继续对话迭代，或切换版本、一键发布分享。
    </div>
  );
}

/** 方案批准卡片：概述 + 3 个可勾选条目 + 补充输入 + 倒计时自动批准 */
function PlanApprovalCard({
  intro,
  options,
  selections,
  countdown,
  extra,
  onToggle,
  onExtra,
  onApprove,
  onReplan,
}: {
  intro: string;
  options: string[];
  selections: boolean[];
  countdown: number | null;
  extra: string;
  onToggle: (i: number) => void;
  onExtra: (v: string) => void;
  onApprove: () => void;
  onReplan: () => void;
}) {
  const noneSelected = options.length >= 2 && !selections.some(Boolean);
  return (
    <div className="space-y-2.5 rounded-xl border border-violet-500/40 bg-violet-500/5 p-3">
      <div className="flex items-center gap-2 text-xs font-medium text-violet-300">
        <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />
        实现方案待确认
        {countdown != null && (
          <span className="ml-auto font-mono text-[11px] text-neutral-500">
            ⏱ {countdown}s 后自动开始
          </span>
        )}
      </div>
      {countdown != null && (
        <div className="h-0.5 overflow-hidden rounded-full bg-neutral-800">
          <div
            className="h-full bg-violet-500/70 transition-[width] duration-1000 ease-linear"
            style={{ width: `${Math.max(0, (countdown / PLAN_COUNTDOWN_SEC) * 100)}%` }}
          />
        </div>
      )}
      {options.length >= 2 ? (
        <>
          {intro && (
            <p className="text-xs leading-relaxed text-neutral-400">{intro}</p>
          )}
          <div className="space-y-1.5">
            {options.map((opt, i) => (
              <button
                key={i}
                onClick={() => onToggle(i)}
                className={`flex w-full items-start gap-2 rounded-lg border px-2.5 py-2 text-left text-xs leading-relaxed transition ${
                  selections[i]
                    ? "border-violet-500/50 bg-violet-500/10 text-neutral-200"
                    : "border-neutral-800 text-neutral-500 hover:border-neutral-700"
                }`}
              >
                <span
                  className={`mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[9px] ${
                    selections[i]
                      ? "border-violet-400 bg-violet-500/30 text-violet-200"
                      : "border-neutral-600"
                  }`}
                >
                  {selections[i] ? "✓" : ""}
                </span>
                {opt}
              </button>
            ))}
          </div>
        </>
      ) : (
        <p className="text-sm leading-relaxed whitespace-pre-wrap text-neutral-300">
          {intro}
        </p>
      )}
      <input
        value={extra}
        onChange={(e) => onExtra(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            onApprove();
          }
        }}
        placeholder="补充要求（可选），如：整体用暖色调…"
        className="w-full rounded-lg border bg-surface px-2.5 py-1.5 text-xs outline-none placeholder:text-neutral-600 focus:border-violet-500/60"
      />
      <div className="flex gap-2">
        <button
          onClick={onApprove}
          disabled={noneSelected}
          className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
        >
          ✓ 批准并开始生成
        </button>
        <button
          onClick={onReplan}
          className="rounded-lg border px-3 py-1.5 text-xs text-neutral-300 transition hover:bg-white/5"
        >
          ↻ 重新规划
        </button>
      </div>
      <p className="text-[11px] text-neutral-600">
        取消勾选可去掉不想要的功能；也可以直接在下方输入修改意见，智能体会重新出方案。
      </p>
    </div>
  );
}

function AgentHeader({ label }: { label: string }) {
  return (
    <div className="flex items-center gap-2 text-xs font-medium text-violet-300">
      <span className="flex h-5 w-5 items-center justify-center rounded-md bg-accent-soft text-[11px]">
        ⚛
      </span>
      {label}
    </div>
  );
}

function AgentMessage({ msg, artifacts }: { msg: MessageDTO; artifacts: ArtifactDTO[] }) {
  const art = artifacts.find((a) => a.version === msg.artifactVersion);
  return (
    <div className="space-y-2">
      <AgentHeader
        label={
          msg.artifactVersion
            ? `已完成 · 版本 v${msg.artifactVersion} · 已处理 4 步`
            : "AtomForge"
        }
      />
      {msg.artifactVersion != null && (
        <DoneStepsTimeline
          lines={art ? art.html.split("\n").length : null}
          version={msg.artifactVersion}
        />
      )}
      <p className="text-sm leading-relaxed whitespace-pre-wrap text-neutral-300">
        {msg.content}
      </p>
    </div>
  );
}

type StepState = "done" | "active" | "wait";
type StepItem = { label: string; state: StepState; note?: string };

/** 生成步骤时间线（进行中）：状态完全由现有 stream state 推导，不加新协议 */
function StepsTimeline({ stream }: { stream: StreamState }) {
  const codeStarted = stream.writingCode || stream.code.length > 0;
  const steps: StepItem[] = [
    {
      label: "理解需求",
      state: "done",
      note:
        !stream.plan && stream.reasoningChars
          ? `深度思考中…（已思考 ${stream.reasoningChars.toLocaleString()} 字）`
          : undefined,
    },
    {
      label: "制定方案",
      // 构建阶段方案已批准，直接显示完成；方案阶段按流式内容推导
      state:
        stream.planApproved || codeStarted
          ? "done"
          : stream.plan
            ? "active"
            : "wait",
    },
    {
      label: "编写代码",
      state: codeStarted ? "active" : "wait",
      note: stream.writingCode
        ? `index.html · ${stream.code.split("\n").length} 行`
        : undefined,
    },
    { label: "保存版本", state: "wait" },
  ];
  return <StepList steps={steps} />;
}

/** 生成步骤时间线（完成后）：随消息永久保留，对应 atoms.dev 的"已处理 N 步" */
function DoneStepsTimeline({
  lines,
  version,
}: {
  lines: number | null;
  version: number;
}) {
  const steps: StepItem[] = [
    { label: "理解需求", state: "done" },
    { label: "制定方案", state: "done" },
    {
      label: "编写代码",
      state: "done",
      note: lines != null ? `index.html · ${lines} 行` : undefined,
    },
    { label: "保存版本", state: "done", note: `已保存为版本 v${version}` },
  ];
  return <StepList steps={steps} />;
}

function StepList({ steps }: { steps: StepItem[] }) {
  return (
    <div className="pl-1">
      {steps.map((s, i) => (
        <div key={s.label} className="flex gap-2.5">
          <div className="flex flex-col items-center">
            <StepDot state={s.state} />
            {i < steps.length - 1 && (
              <div
                className={`w-px flex-1 ${s.state === "done" ? "bg-emerald-500/40" : "bg-neutral-800"}`}
              />
            )}
          </div>
          <div className={`pb-2.5 ${i === steps.length - 1 ? "pb-0" : ""}`}>
            <div
              className={`text-xs ${
                s.state === "done"
                  ? "text-neutral-400"
                  : s.state === "active"
                    ? "font-medium text-violet-300"
                    : "text-neutral-600"
              }`}
            >
              {s.label}
            </div>
            {s.note && <div className="mt-0.5 text-[11px] text-neutral-500">{s.note}</div>}
          </div>
        </div>
      ))}
    </div>
  );
}

function StepDot({ state }: { state: StepState }) {
  if (state === "done") {
    return (
      <span className="flex h-4 w-4 items-center justify-center rounded-full bg-emerald-500/20 text-[9px] text-emerald-400">
        ✓
      </span>
    );
  }
  if (state === "active") {
    return (
      <span className="flex h-4 w-4 items-center justify-center">
        <span className="h-2 w-2 animate-pulse rounded-full bg-violet-400" />
      </span>
    );
  }
  return (
    <span className="flex h-4 w-4 items-center justify-center">
      <span className="h-2 w-2 rounded-full border border-neutral-700" />
    </span>
  );
}

function TabBtn({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${
        active
          ? "bg-white/10 text-white"
          : "text-neutral-500 hover:bg-white/5 hover:text-neutral-300"
      }`}
    >
      {children}
    </button>
  );
}

function EmptyPreview({ streaming }: { streaming: boolean }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 text-sm text-neutral-600">
      <span className="text-3xl">{streaming ? "🛠️" : "🧩"}</span>
      {streaming ? "智能体正在构建你的应用…" : "还没有生成的应用，先在左侧描述你的想法"}
    </div>
  );
}
