"use client";

import CodePanel from "@/components/code-panel";
import { withAppStorage } from "@/lib/files";
import { APPROVAL_MARKER, ERROR_MARKER } from "@/lib/llm";
import { buildMetaFiles } from "@/lib/meta";
import { StreamParser, type StreamFile } from "@/lib/parse";
import type { ArtifactDTO, MessageDTO, ProjectDTO } from "@/lib/types";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

type Props = { projectId: string };

type StreamState = {
  plan: string;
  /** 流式解析出的文件列表（含正在写入的未闭合块） */
  files: StreamFile[];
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
  // 远程生成的进度草稿流：页面刷新后本地 SSE 流丢失，轮询服务端落库的
  // 进度草稿，并以打字机节奏回放增量，让刷新后的进度接近真实流式滚动
  const [remoteStream, setRemoteStream] = useState<StreamState | null>(null);
  const remoteParserRef = useRef<StreamParser | null>(null);
  const remoteHaveRef = useRef(0); // 草稿已接收长度（含未回放的）
  const remoteFedRef = useRef(0); // 已喂给解析器的长度
  const remotePendingRef = useRef(""); // 待打字机回放的草稿增量
  const remoteApprovedRef = useRef(false);
  const remoteReasoningRef = useRef(0);
  const remoteTyperRef = useRef<ReturnType<typeof setInterval> | null>(null);

  /** 打字机回放：把缓冲的草稿增量分帧喂给解析器（每 80ms 约 1/12，追平一轮 3s 草稿约 1s） */
  const startRemoteTyper = useCallback(() => {
    if (remoteTyperRef.current) return;
    remoteTyperRef.current = setInterval(() => {
      const parser = remoteParserRef.current;
      const pending = remotePendingRef.current;
      if (!parser || !pending) return;
      const n = Math.max(24, Math.ceil(pending.length / 12));
      const delta = pending.slice(0, n);
      remotePendingRef.current = pending.slice(n);
      remoteFedRef.current += delta.length;
      const st = parser.push(delta);
      setRemoteStream({
        plan: st.plan,
        files: st.files,
        writingCode: st.files.length > 0,
        planApproved: remoteApprovedRef.current,
        reasoningChars: remoteReasoningRef.current,
      });
    }, 80);
  }, []);

  /** 把服务端进度草稿（累积输出 JSON {t, r, at}）接入回放缓冲，更新远程进度展示 */
  const applyRemoteProgress = useCallback(
    (raw: string | null | undefined, planApproved: boolean) => {
      remoteApprovedRef.current = planApproved;
      if (!raw) {
        // 草稿为空（新生成刚开始/已收尾）：清掉旧进度展示
        remoteParserRef.current = null;
        remoteHaveRef.current = 0;
        remoteFedRef.current = 0;
        remotePendingRef.current = "";
        remoteReasoningRef.current = 0;
        setRemoteStream(null);
        return;
      }
      try {
        const draft = JSON.parse(raw) as { t?: string; r?: number; at?: number };
        if (!draft || typeof draft.t !== "string") return;
        // 草稿过期（生成被硬杀未来得及清理）：不展示，等 stale 判定接管
        if (
          draft.at &&
          Date.now() / 1000 - draft.at > REMOTE_GENERATION_LIMIT_SEC
        )
          return;
        // 草稿是累积输出：只接增量；变短说明是新一轮生成，重置回放
        if (!remoteParserRef.current || draft.t.length < remoteHaveRef.current) {
          remoteParserRef.current = new StreamParser();
          remoteHaveRef.current = 0;
          remoteFedRef.current = 0;
          remotePendingRef.current = "";
          setRemoteStream(null);
        }
        remotePendingRef.current += draft.t.slice(remoteHaveRef.current);
        remoteHaveRef.current = draft.t.length;
        remoteReasoningRef.current = draft.r || 0;
        // 没有新文本（如纯思考阶段的「已思考 N 字」）：直接按当前解析状态刷新，
        // 不等打字机（它对空缓冲不动作）
        if (remotePendingRef.current === "" && remoteParserRef.current) {
          const st = remoteParserRef.current.state();
          setRemoteStream({
            plan: st.plan,
            files: st.files,
            writingCode: st.files.length > 0,
            planApproved,
            reasoningChars: draft.r || 0,
          });
        }
      } catch {
        // 草稿格式异常忽略，下一轮重试
      }
    },
    [],
  );
  const startedRef = useRef(false);
  const sendingRef = useRef(false);
  const chatEndRef = useRef<HTMLDivElement>(null);
  // 消息队列：生成进行中发送的消息先入队，当前生成结束后自动依次发送
  const [queue, setQueue] = useState<string[]>([]);
  const queueRef = useRef<string[]>([]);
  const [queuePaused, setQueuePaused] = useState(false);
  const queuePausedRef = useRef(false);
  const [queueOpen, setQueueOpen] = useState(true);
  /** 正在按队列处理的消息（出队后、生成结束前）：显示为「处理中」行，恢复队列后面板不会瞬间消失 */
  const [queueCurrent, setQueueCurrent] = useState<string | null>(null);
  // 处理中行的归属令牌：立即发送插队会换掉处理中消息，旧一次生成的收尾
  // 不得把自己之后设置的新「处理中」行清掉（只有持有最新令牌的收尾才能清）
  const queueCurrentTokenRef = useRef(0);
  // 队列拖动排序：被拖行的下标 + 当前行高亮
  const dragQueuedIdxRef = useRef<number | null>(null);
  const [dragOverQueuedIdx, setDragOverQueuedIdx] = useState<number | null>(null);
  // 生成结束后的「下一步建议」（label 短语，prompt 点击后填充到输入框）
  const [suggestions, setSuggestions] = useState<
    { label: string; prompt: string }[]
  >([]);
  const abortRef = useRef<AbortController | null>(null);
  // 用户主动停止标记：让被中止的 runChat 静默收场，不当作错误
  const stoppedRef = useRef(false);
  // 置位时中止当前生成不亮「未完成」横幅（⚡ 立即发送主动让位的场景）
  const stopSilentRef = useRef(false);
  // 队列消息就地编辑：正在编辑的行下标与草稿
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editText, setEditText] = useState("");
  // 用户消息操作：复制成功反馈 + 就地编辑后重新发送
  const [copyOkId, setCopyOkId] = useState<string | null>(null);
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null);
  const [msgEditText, setMsgEditText] = useState("");
  // 停止确认对话框：点 ⏹ 后先确认再中止（误触防护）
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);

  function setQueueBoth(list: string[]) {
    queueRef.current = list;
    setQueue(list);
    // 不变式：队列被清空/删空后自动解除暂停 —— 否则暂停态会残留，
    // 之后入队的消息会卡在「已暂停」不自动开始，得手动点继续
    if (list.length === 0 && queuePausedRef.current) {
      queuePausedRef.current = false;
      setQueuePaused(false);
    }
  }

  function setQueuePausedBoth(v: boolean) {
    queuePausedRef.current = v;
    setQueuePaused(v);
  }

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
  }, [msgs.length, stream?.plan, stream?.files, remoteStream]);

  // 生成进行中检测：最后一条是用户消息且本地没有活跃流，
  // 说明生成由刷新前的页面或其他标签页发起 —— 轮询等待结果，完成后自动展示。
  // 超过远程生成时限仍无结果则判定为孤儿生成，停止轮询并提示重试
  const REMOTE_GENERATION_LIMIT_SEC = 360; // 服务端 maxDuration 300s + 余量
  const lastMsg = msgs.length > 0 ? msgs[msgs.length - 1] : null;
  const generatingRemotely =
    !stream && !staleGeneration && lastMsg?.role === "user";
  // 进行中的生成流：本地 SSE 或刷新后的远程进度回放（右侧代码页签共用）
  const activeStream = stream ?? remoteStream;

  useEffect(() => {
    if (!generatingRemotely) {
      setRemoteStream(null);
      remoteParserRef.current = null;
      remoteHaveRef.current = 0;
      remoteFedRef.current = 0;
      remotePendingRef.current = "";
      if (remoteTyperRef.current) {
        clearInterval(remoteTyperRef.current);
        remoteTyperRef.current = null;
      }
      return;
    }
    startRemoteTyper();
    // 迭代生成（已有版本）或批准后的构建显示「正在生成应用」
    const planApproved =
      artifacts.length > 0 ||
      (lastMsg?.content.startsWith(APPROVAL_MARKER) ?? false);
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
        applyRemoteProgress(data.project.progress, planApproved);
      } catch {
        // 轮询失败忽略，下一轮重试
      }
    };
    // 立即判一次：刷新打开孤儿生成页面时不用等第一个轮询周期
    check();
    const timer = setInterval(check, 3000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [generatingRemotely, refresh, applyRemoteProgress, startRemoteTyper]);

  // 等待方案确认：最后一条是无版本的方案消息，且项目还没有任何版本
  // （从消息列表派生，刷新页面不丢卡片）；生成失败的落库消息不当方案渲染
  const planPendingBase =
    !stream &&
    !staleGeneration &&
    artifacts.length === 0 &&
    lastMsg?.role === "assistant" &&
    lastMsg.artifactVersion == null &&
    !lastMsg.content.startsWith(ERROR_MARKER);

  // 待确认方案的「概述 + 可勾选条目」（按消息 id 缓存，避免无关刷新重置勾选）。
  // 解析不出 ≥2 条勾选项（如闲聊回复被当成最后一条）不当作待确认方案，
  // 按普通消息展示，倒计时/自动批准也一并跳过
  const planOptions = useMemo(() => {
    if (!planPendingBase || !lastMsg) return null;
    const parsed = parsePlanOptions(lastMsg.content);
    return parsed.options.length >= 2 ? parsed : null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planPendingBase, lastMsg?.id]);

  const pendingApproval = planOptions != null;

  // 再次进入项目 / 远程生成完成后：空闲且已有版本时拉取「下一步建议」
  // （建议是前端临时状态，刷新就没了 —— 重新拉一次让老项目也有下一步提示）
  const suggestingRef = useRef(false);
  useEffect(() => {
    if (loading || stream || generatingRemotely || pendingApproval) return;
    if (artifacts.length === 0 || suggestions.length > 0) return;
    if (suggestingRef.current) return;
    suggestingRef.current = true;
    void afterDone().finally(() => {
      suggestingRef.current = false;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, stream, generatingRemotely, pendingApproval, artifacts.length]);

  // 勾选状态与补充要求：新方案出来时重置（默认全选），并重启倒计时
  const [planSelections, setPlanSelections] = useState<boolean[]>([]);
  const [planExtra, setPlanExtra] = useState("");
  // 补充要求开关：默认不勾选，勾选后输入的补充内容才会随批准带上
  const [planExtraOn, setPlanExtraOn] = useState(false);
  // 用户勾选条目或输入补充后取消自动批准倒计时，改为手动批准
  const [planTimerStopped, setPlanTimerStopped] = useState(false);
  useEffect(() => {
    if (planOptions) {
      setPlanSelections(planOptions.options.map(() => true));
      setPlanExtra("");
      setPlanExtraOn(false);
      setPlanTimerStopped(false);
    }
  }, [planOptions]);

  // 批准倒计时：卡片出现后 60s 归零，自动按当前勾选与补充内容批准；
  // 用户勾选任一条目或输入文字后取消
  const [approvalLeft, setApprovalLeft] = useState<number | null>(null);
  useEffect(() => {
    if (!pendingApproval || planTimerStopped) {
      setApprovalLeft(null);
      return;
    }
    setApprovalLeft(PLAN_COUNTDOWN_SEC);
    const timer = setInterval(
      () => setApprovalLeft((s) => (s == null ? null : s - 1)),
      1000,
    );
    return () => clearInterval(timer);
  }, [pendingApproval, planTimerStopped, lastMsg?.id]);

  /**
   * 与 /api/chat 的流式交互（发送需求与批准方案共用）：
   * 处理 SSE 事件，成功后刷新数据；普通生成完成会切到预览。
   * 返回 "plan"（方案已就绪待批准）、"done"（版本已生成）或 "stopped"（被用户停止）。
   */
  async function runChat(
    body: Record<string, unknown>,
    optimisticUserMsg: string,
    planApproved = false,
  ): Promise<"plan" | "done" | "stopped"> {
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
    setStream({ plan: "", files: [], writingCode: false, planApproved });
    setStaleGeneration(false);

    const parser = new StreamParser();
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch(`/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ac.signal,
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
      let gotStopped = false;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop() ?? "";
        for (const evt of events) {
          if (!evt.startsWith("data: ")) continue;
          const payload = JSON.parse(evt.slice(6)) as {
            type:
              | "delta"
              | "reasoning"
              | "done"
              | "error"
              | "plan_ready"
              | "stopped";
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
          } else if (payload.type === "stopped") {
            gotStopped = true;
          }
        }
      }
      // 用户停止：服务端已中止且未落库，静默收场并提示可重发
      //（⚡ 立即发送主动让位的中止不算未完成，不亮横幅）
      if (gotStopped || stoppedRef.current) {
        stoppedRef.current = false;
        if (!stopSilentRef.current) setStaleGeneration(true);
        stopSilentRef.current = false;
        await refresh().catch(() => {});
        return "stopped";
      }
      if (failed) throw new Error(failed);
      // 流结束但没收到 done/plan_ready：服务端被中断（超时/硬杀），结果不会落库。
      // 立即亮「重新发送」横幅（否则 lastMsg 是用户消息会让页面转圈等到超时）
      if (!gotDone && !gotPlanReady) {
        setStaleGeneration(true);
        throw new Error("生成中断，请重新发送需求重试");
      }

      // 完成：刷新真实数据（方案阶段只刷新，不切预览）
      const data = await refresh();
      if (gotPlanReady) return "plan";
      const v = latestArtifactVersion(data.artifacts);
      setPreviewVersion(v ?? data.project.currentVersion ?? null);
      setTab("preview");
      return "done";
    } catch (e) {
      // 本地主动停止（fetch 被 abort）同样静默收场
      if (stoppedRef.current) {
        stoppedRef.current = false;
        setError(null);
        if (!stopSilentRef.current) setStaleGeneration(true);
        stopSilentRef.current = false;
        await refresh().catch(() => {});
        return "stopped";
      }
      setError(e instanceof Error ? e.message : "生成失败，请重试");
      await refresh().catch(() => {});
      throw e instanceof Error ? e : new Error("生成失败");
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      setStream(null);
      sendingRef.current = false;
    }
  }

  async function send(text: string) {
    const content = text.trim();
    if (!content) return;
    // 生成进行中不直接发送：加入队列，当前任务结束后自动依次处理
    if (stream || sendingRef.current) {
      // 队列为空却残留暂停态（空队列时点过暂停）：入队即恢复，新消息可自动开始
      if (queueRef.current.length === 0 && queuePausedRef.current) setQueuePausedBoth(false);
      setQueueBoth([...queueRef.current, content]);
      setQueueOpen(true);
      setInput("");
      return;
    }
    setInput("");
    setSuggestions([]);
    let result: "plan" | "done" | "stopped";
    try {
      result = await runChat({ projectId, message: content }, content);
    } catch {
      return; // 失败已展示错误，不打断队列剩余内容
    }
    if (result === "done") {
      void afterDone();
      void continueQueue();
    }
    // "plan"（等待方案批准）与 "stopped" 时暂停自动处理，队列保留
  }

  /** 孤儿生成（刷新/断连后页面一直「生成中」直到超时）：一键重发悬空的用户消息。
   *  悬空的可能是「✔ 已批准」标记（批准后的构建被中止），此时回溯到标记之前
   *  的真实需求原文重发，而不是把标记文本当成需求发出去 */
  async function resendOrphan() {
    const content = [...msgs]
      .reverse()
      .find(
        (m) => m.role === "user" && !m.content.startsWith(APPROVAL_MARKER),
      )?.content;
    if (!content || stream || sendingRef.current) return;
    setStaleGeneration(false);
    setSuggestions([]);
    try {
      await runChat({ projectId, message: content }, content);
    } catch {
      return; // 失败已展示错误
    }
    void afterDone();
    void continueQueue();
  }

  /** 队列处理：取出队首消息发送，成功完成后继续下一条；失败/暂停/等待批准时停止 */
  async function continueQueue() {
    if (queuePausedRef.current) return;
    // 已有生成在跑（如暂停后立刻恢复）：不动队列，等当前生成结束后自动接上
    if (sendingRef.current) return;
    const next = queueRef.current[0];
    if (next == null) return;
    const myToken = ++queueCurrentTokenRef.current;
    setQueueBoth(queueRef.current.slice(1));
    setQueueCurrent(next);
    setSuggestions([]);
    let result: "plan" | "done" | "stopped";
    try {
      result = await runChat({ projectId, message: next }, next);
    } catch {
      clearQueueCurrent(myToken);
      return;
    }
    clearQueueCurrent(myToken);
    if (result === "done") {
      void afterDone();
      void continueQueue();
    }
  }

  /** 生成成功结束：拉取下一步建议（失败静默，前端无建议即隐藏） */
  async function afterDone() {
    try {
      const res = await fetch(`/api/suggest`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
      const data = (await res.json()) as {
        suggestions?: { label: string; prompt: string }[];
      };
      setSuggestions(
        Array.isArray(data.suggestions) ? data.suggestions.slice(0, 3) : [],
      );
    } catch {
      // 建议是锦上添花，失败不打扰用户
    }
  }

  /** 停止当前生成（服务端同步中止且不落库）；队列保留并暂停自动处理，用户可随时恢复 */
  async function stopAll() {
    if (!stream && !sendingRef.current && queueRef.current.length === 0) return;
    if (stream || sendingRef.current) stoppedRef.current = true;
    // 队列不清空：暂停自动处理，等待用户手动继续（队列为空时无需切暂停态）
    if (queueRef.current.length > 0) setQueuePausedBoth(true);
    setSuggestions([]);
    try {
      await fetch(`/api/chat/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      });
    } catch {
      // 停止请求失败也照常本地中止
    }
    abortRef.current?.abort();
  }

  function removeQueued(i: number) {
    if (editingIdx === i) setEditingIdx(null);
    setQueueBoth(queueRef.current.filter((_, j) => j !== i));
  }

  /** 拖动排序：把队列中 from 位置的消息移到 to 位置 */
  function moveQueued(from: number, to: number) {
    if (from === to) return;
    const list = [...queueRef.current];
    const [item] = list.splice(from, 1);
    list.splice(to, 0, item);
    setQueueBoth(list);
  }

  function clearQueue() {
    setEditingIdx(null);
    setQueueBoth([]);
  }

  function startEditQueued(i: number) {
    setEditingIdx(i);
    setEditText(queueRef.current[i]);
  }

  function saveEditQueued() {
    if (editingIdx == null) return;
    const text = editText.trim();
    if (text) {
      setQueueBoth(
        queueRef.current.map((q, j) => (j === editingIdx ? text : q)),
      );
    }
    setEditingIdx(null);
  }

  /** 复制用户消息到剪贴板，短暂显示「已复制」 */
  async function copyUserMsg(id: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 剪贴板 API 不可用时降级：临时 textarea + execCommand
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    setCopyOkId(id);
    setTimeout(() => setCopyOkId((v) => (v === id ? null : v)), 1500);
  }

  function startEditMsg(id: string, text: string) {
    setEditingMsgId(id);
    setMsgEditText(text);
  }

  /** 编辑后的消息重新发送（生成中会自动加入队列） */
  function resendEditedMsg() {
    const text = msgEditText.trim();
    if (!text || editingMsgId == null) return;
    setEditingMsgId(null);
    void send(text);
  }

  /** 仅当处理中行仍归本次生成所有时才清掉（插队换人后旧收尾不清新行） */
  function clearQueueCurrent(token: number) {
    if (queueCurrentTokenRef.current === token) {
      queueCurrentTokenRef.current = 0;
      setQueueCurrent(null);
    }
  }

  /** 立即发送队列中的某条消息：点击后马上执行 —— 若有生成正在进行则先中止
   *  （被中止的需求作废，其悬空消息由服务端忽略指令兜底；队列不暂停、不亮横幅），
   *  该消息立即开始生成，完成后队列其余消息继续依次处理 */
  async function sendQueuedNow(i: number) {
    const msg = queueRef.current[i];
    if (msg == null) return;
    if (editingIdx === i) setEditingIdx(null);
    setQueueBoth(queueRef.current.filter((_, j) => j !== i));
    const myToken = ++queueCurrentTokenRef.current;
    setQueueCurrent(msg);
    setSuggestions([]);
    if (stream || sendingRef.current) {
      // 中止当前生成（静默：非用户停止，不算「未完成」），等它收尾后立即发起新生成
      stopSilentRef.current = true;
      stoppedRef.current = true;
      void fetch(`/api/chat/stop`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId }),
      }).catch(() => {});
      abortRef.current?.abort();
      const deadline = Date.now() + 5000;
      while (sendingRef.current && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    let result: "plan" | "done" | "stopped";
    try {
      result = await runChat({ projectId, message: msg }, msg);
    } catch {
      clearQueueCurrent(myToken);
      return;
    }
    clearQueueCurrent(myToken);
    if (result === "done") {
      void afterDone();
      void continueQueue();
    }
  }

  function togglePause() {
    const v = !queuePausedRef.current;
    setQueuePausedBoth(v);
    if (!v) void continueQueue(); // 恢复后立即处理下一条
  }

  /** 批准实现方案（按当前勾选与补充内容）：进入构建阶段，服务端插入批准标记消息 */
  async function approveNow() {
    if (stream || sendingRef.current || !planOptions) return;
    const selected =
      planOptions.options.length >= 2
        ? planOptions.options.filter((_, i) => planSelections[i])
        : [];
    const extra = planExtraOn ? planExtra.trim() : "";
    const marker = extra
      ? `${APPROVAL_MARKER}\n补充：${extra}`
      : APPROVAL_MARKER;
    try {
      const result = await runChat(
        {
          projectId,
          approvePlan: true,
          selectedOptions: selected,
          extra: extra || undefined,
        },
        marker,
        true,
      );
      // 批准构建完成同样接上队列与建议（生成期间入队的消息继续处理）
      if (result === "done") {
        void afterDone();
        void continueQueue();
      }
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

  // 应用数据持久化：沙箱 iframe（origin 为 null）里访问 localStorage 会直接抛
  // SecurityError，预览 HTML 注入存储垫片后数据经 postMessage 回传，按项目存进
  // 父页面 localStorage；渲染时读出快照注入 srcDoc，刷新/切版本后自动回灌
  const previewHtml = useMemo(() => {
    if (!shownArtifact) return null;
    let snapshot: Record<string, string> = {};
    try {
      snapshot = JSON.parse(localStorage.getItem(`af_store:${projectId}`) ?? "{}");
    } catch {
      /* 快照损坏按空数据处理 */
    }
    return withAppStorage(shownArtifact.html, {
      ns: `p/${projectId}`,
      mode: "bridge",
      snapshot,
    });
  }, [shownArtifact, projectId]);

  useEffect(() => {
    const handler = (e: MessageEvent) => {
      const d = e.data as { __af_store?: number; data?: unknown } | null;
      if (!d || d.__af_store !== 1 || typeof d.data !== "object" || d.data === null) return;
      try {
        localStorage.setItem(`af_store:${projectId}`, JSON.stringify(d.data));
      } catch {
        /* 父页面存储异常不影响应用运行 */
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [projectId]);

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
                <div key={m.id} className="group flex flex-col items-end">
                  {editingMsgId === m.id ? (
                    <div className="w-[85%] space-y-1.5">
                      <textarea
                        ref={(el) => {
                          // 聚焦并把光标定位到文本末尾（autoFocus 会停在开头）
                          if (el) {
                            el.focus();
                            el.setSelectionRange(el.value.length, el.value.length);
                          }
                        }}
                        value={msgEditText}
                        onChange={(e) => setMsgEditText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") setEditingMsgId(null);
                        }}
                        rows={Math.min(6, msgEditText.split("\n").length + 1)}
                        className="w-full resize-none rounded-2xl rounded-br-sm border border-violet-500/50 bg-accent-soft px-3.5 py-2.5 text-sm leading-relaxed outline-none"
                      />
                      <div className="flex justify-end gap-1.5">
                        <button
                          onClick={() => setEditingMsgId(null)}
                          className="rounded-lg border px-2.5 py-1 text-xs text-neutral-400 transition hover:bg-white/5"
                        >
                          取消
                        </button>
                        <button
                          onClick={resendEditedMsg}
                          disabled={!msgEditText.trim()}
                          className="rounded-lg bg-accent px-2.5 py-1 text-xs font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          重新发送
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="max-w-[85%] rounded-2xl rounded-br-sm bg-accent-soft px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap">
                        {m.content}
                      </div>
                      {!m.content.startsWith(APPROVAL_MARKER) && (
                        <div className="mt-0.5 flex gap-0.5 text-[11px] text-neutral-600 opacity-0 transition group-hover:opacity-100">
                          <button
                            onClick={() => void copyUserMsg(m.id, m.content)}
                            className="rounded px-1.5 py-0.5 transition hover:bg-white/10 hover:text-neutral-300"
                          >
                            {copyOkId === m.id ? "已复制" : "复制"}
                          </button>
                          <button
                            onClick={() => startEditMsg(m.id, m.content)}
                            className="rounded px-1.5 py-0.5 transition hover:bg-white/10 hover:text-neutral-300"
                          >
                            编辑
                          </button>
                        </div>
                      )}
                    </>
                  )}
                </div>
              ) : pendingApproval && planOptions && m.id === lastMsg?.id ? (
                <PlanApprovalCard
                  key={m.id}
                  intro={planOptions.intro}
                  options={planOptions.options}
                  selections={planSelections}
                  countdown={approvalLeft}
                  extra={planExtra}
                  extraOn={planExtraOn}
                  onToggle={(i) => {
                    setPlanTimerStopped(true);
                    setPlanSelections((s) =>
                      s.map((v, j) => (j === i ? !v : v)),
                    );
                  }}
                  onSelectAll={(all) => {
                    setPlanTimerStopped(true);
                    setPlanSelections((s) => s.map(() => all));
                  }}
                  onExtraToggle={() => {
                    setPlanTimerStopped(true);
                    setPlanExtraOn((v) => !v);
                  }}
                  onExtra={(v) => {
                    setPlanExtra(v);
                    if (v) {
                      // 输入补充内容视为要带上：自动勾选开关，并取消倒计时
                      setPlanExtraOn(true);
                      setPlanTimerStopped(true);
                    }
                  }}
                  onApprove={() => void approveNow()}
                />
              ) : (
                <AgentMessage key={m.id} msg={m} artifacts={artifacts} />
              ),
            )}

            {stream && (
              <div className="space-y-2">
                <AgentHeader
                  label={
                    stream.planApproved || currentVersion != null
                      ? "正在生成应用…"
                      : "正在制定实现方案…"
                  }
                />
                <StepsTimeline stream={stream} />
                {!stream.writingCode && stream.plan && (
                  <p className="text-sm leading-relaxed whitespace-pre-wrap text-neutral-300">
                    {stream.plan}
                  </p>
                )}
                {stream.writingCode && <StreamingCode files={stream.files} />}
                {!stream.plan && stream.files.length === 0 && (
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
                <AgentHeader
                  label={
                    remoteStream
                      ? remoteStream.planApproved ||
                        remoteStream.writingCode ||
                        currentVersion != null
                        ? "正在生成应用…"
                        : "正在制定实现方案…"
                      : "正在生成中…（推理模型思考较慢，完成后自动显示）"
                  }
                />
                {remoteStream ? (
                  <>
                    <StepsTimeline stream={remoteStream} />
                    {!remoteStream.writingCode && remoteStream.plan && (
                      <p className="text-sm leading-relaxed whitespace-pre-wrap text-neutral-300">
                        {remoteStream.plan}
                      </p>
                    )}
                    {remoteStream.writingCode && (
                      <StreamingCode files={remoteStream.files} />
                    )}
                    {!remoteStream.plan && remoteStream.files.length === 0 && (
                      <div className="flex gap-1 px-1">
                        <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                        <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                        <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                      </div>
                    )}
                  </>
                ) : (
                  <div className="flex gap-1 px-1">
                    <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                    <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                    <span className="typing-dot h-1.5 w-1.5 rounded-full bg-neutral-500" />
                  </div>
                )}
              </div>
            )}

            {staleGeneration && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-sm text-amber-300">
                上一次生成未完成（已手动停止，或服务端超时/连接中断）。请把需求重新发送一次重试；若反复失败，可试试更简短的需求描述。
                {lastMsg?.role === "user" && (
                  <button
                    onClick={() => void resendOrphan()}
                    className="ml-2 rounded-md border border-amber-500/50 px-2 py-0.5 text-xs text-amber-200 transition-colors hover:bg-amber-500/20"
                  >
                    ↻ 重新发送该需求
                  </button>
                )}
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
            {/* 下一步建议：生成结束后出现，点击填充完整指令到输入框 */}
            {suggestions.length > 0 && !stream && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                <span className="py-1 text-[11px] text-neutral-600">下一步：</span>
                {suggestions.map((s, i) => (
                  <button
                    key={i}
                    onClick={() => setInput(s.prompt)}
                    className="rounded-full border px-2.5 py-1 text-xs text-neutral-300 transition hover:border-violet-500/50 hover:text-violet-200"
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            )}
            {/* 消息队列面板：生成中发送的消息在此排队，可移除/暂停/清空/收起 */}
            {(queue.length > 0 || queueCurrent != null) && (
              <div className="mb-2 overflow-hidden rounded-xl border bg-surface text-xs">
                <div
                  onClick={() => setQueueOpen(!queueOpen)}
                  className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-neutral-300 select-none hover:bg-white/5"
                >
                  <span className="text-neutral-500">{queueOpen ? "▾" : "▸"}</span>
                  <span>消息队列（{queue.length + (queueCurrent != null ? 1 : 0)}）</span>
                  {queuePaused && (
                    <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] text-amber-300">
                      已暂停
                    </span>
                  )}
                  {!queuePaused && stream && (
                    <span className="hidden text-[10px] text-neutral-600 sm:inline">
                      当前生成结束后自动依次发送
                    </span>
                  )}
                  <span className="ml-auto flex items-center gap-1">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        togglePause();
                      }}
                      className="rounded px-1.5 py-0.5 text-[11px] text-neutral-400 hover:bg-white/10 hover:text-neutral-200"
                    >
                      {queuePaused ? "▶ 继续" : "⏸ 暂停"}
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        clearQueue();
                      }}
                      className="rounded px-1.5 py-0.5 text-[11px] text-neutral-400 hover:bg-white/10 hover:text-red-300"
                    >
                      ✕ 清空
                    </button>
                  </span>
                </div>
                {queueOpen && (
                  <div className="border-t px-3 py-1">
                    {queueCurrent != null && (
                      <div className="flex items-center gap-2 py-1 text-neutral-300">
                        <span className="shrink-0 animate-pulse text-violet-400">⟳</span>
                        <span className="min-w-0 flex-1 truncate">{queueCurrent}</span>
                        <span className="shrink-0 text-[10px] text-neutral-500">
                          处理中…
                        </span>
                      </div>
                    )}
                    {queue.map((q, i) => (
                      <div
                        key={i}
                        draggable={editingIdx !== i}
                        onDragStart={(e) => {
                          dragQueuedIdxRef.current = i;
                          e.dataTransfer.effectAllowed = "move";
                          e.dataTransfer.setData("text/plain", String(i));
                        }}
                        onDragOver={(e) => {
                          e.preventDefault();
                          e.dataTransfer.dropEffect = "move";
                          if (dragQueuedIdxRef.current !== null && dragQueuedIdxRef.current !== i)
                            setDragOverQueuedIdx(i);
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const from = dragQueuedIdxRef.current;
                          if (from !== null && from !== i) moveQueued(from, i);
                          dragQueuedIdxRef.current = null;
                          setDragOverQueuedIdx(null);
                        }}
                        onDragEnd={() => {
                          dragQueuedIdxRef.current = null;
                          setDragOverQueuedIdx(null);
                        }}
                        className={`flex items-center gap-2 rounded py-1 text-neutral-400 transition-colors ${
                          dragOverQueuedIdx === i ? "bg-violet-500/15" : ""
                        }`}
                      >
                        {editingIdx === i ? (
                          <>
                            <span className="shrink-0 text-neutral-600">
                              {i + 1}.
                            </span>
                            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                              <textarea
                                ref={(el) => {
                                  // 聚焦并把光标定位到文本末尾（autoFocus 会停在开头）
                                  if (el) {
                                    el.focus();
                                    el.setSelectionRange(el.value.length, el.value.length);
                                  }
                                }}
                                value={editText}
                                onChange={(e) => setEditText(e.target.value)}
                                onKeyDown={(e) => {
                                  // 回车保存，Shift+Enter 换行（与聊天输入框一致）
                                  if (e.key === "Enter" && !e.shiftKey) {
                                    e.preventDefault();
                                    saveEditQueued();
                                  } else if (e.key === "Escape") {
                                    setEditingIdx(null);
                                  }
                                }}
                                rows={Math.min(4, editText.split("\n").length)}
                                className="w-full resize-none rounded border border-violet-500/50 bg-transparent px-1.5 py-0.5 text-xs leading-5 text-neutral-200 outline-none"
                              />
                              <span className="text-[10px] leading-3 text-neutral-600">
                                Enter 保存 · Shift+Enter 换行 · Esc 取消
                              </span>
                            </div>
                            <button
                              onClick={saveEditQueued}
                              title="保存修改"
                              className="shrink-0 rounded px-1 text-violet-300 hover:bg-white/10"
                            >
                              ✓
                            </button>
                            <button
                              onClick={() => setEditingIdx(null)}
                              title="取消编辑"
                              className="shrink-0 rounded px-1 text-neutral-600 hover:bg-white/10 hover:text-neutral-300"
                            >
                              ✕
                            </button>
                          </>
                        ) : (
                          <>
                            <span
                              className="shrink-0 cursor-grab select-none text-neutral-600 active:cursor-grabbing"
                              title="拖动排序"
                            >
                              ⠿
                            </span>
                            <span className="shrink-0 text-neutral-600">
                              {i + 1}.
                            </span>
                            <span className="min-w-0 flex-1 truncate">{q}</span>
                            <button
                              onClick={() => startEditQueued(i)}
                              title="修改"
                              className="shrink-0 rounded px-1 text-neutral-600 hover:bg-white/10 hover:text-neutral-200"
                            >
                              ✎
                            </button>
                            <button
                              onClick={() => void sendQueuedNow(i)}
                              title="立即发送（中止当前生成，立即执行该消息）"
                              className="shrink-0 rounded px-1 text-neutral-600 hover:bg-white/10 hover:text-violet-300"
                            >
                              ⚡
                            </button>
                            <button
                              onClick={() => removeQueued(i)}
                              title="移除"
                              className="shrink-0 rounded px-1 text-neutral-600 hover:bg-white/10 hover:text-red-300"
                            >
                              ✕
                            </button>
                          </>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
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
                  stream
                    ? "生成中，发送将加入队列…"
                    : currentVersion == null
                      ? "描述你想创建的应用…"
                      : "描述要修改的地方，继续迭代…"
                }
                className="max-h-32 w-full resize-none bg-transparent px-1.5 py-1 text-sm outline-none placeholder:text-neutral-600"
              />
              <div className="flex justify-end px-1 pt-1">
                {(() => {
                  // 动态按钮：生成中空输入=停止图标（点击中止当前生成，队列保留并暂停）；
                  // 生成中有输入=发送图标（点击/回车入队）；空闲时=普通发送
                  const generating = !!stream;
                  const canStop = generating && !input.trim();
                  const title = canStop
                    ? "停止当前生成（队列保留并暂停）"
                    : generating
                      ? "发送并加入队列"
                      : currentVersion == null
                        ? "生成应用"
                        : "发送";
                  return (
                    <button
                      onClick={() => (canStop ? setStopConfirmOpen(true) : send(input))}
                      title={title}
                      disabled={!generating && !input.trim()}
                      className={`flex h-8 w-9 items-center justify-center rounded-lg text-sm transition disabled:cursor-not-allowed disabled:opacity-40 ${
                        canStop
                          ? "bg-red-500/90 text-white hover:bg-red-500"
                          : "bg-accent text-white hover:opacity-90"
                      }`}
                    >
                      {canStop ? "⏹" : "➤"}
                    </button>
                  );
                })()}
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
                  srcDoc={previewHtml ?? shownArtifact.html}
                  sandbox="allow-scripts allow-forms allow-modals allow-popups"
                  className="h-full w-full bg-white"
                />
              ) : (
                <EmptyPreview streaming={!!activeStream} />
              )}
            </div>
          </div>
          <div className={`min-h-0 flex-1 ${tab === "code" ? "" : "hidden"}`}>
            {activeStream ? (
              // 生成流式期间：实时滚动展示正在编写的文件（刷新后为远程进度回放）
              <pre className="h-full overflow-auto p-4 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-neutral-300">
                {activeStream.files[activeStream.files.length - 1]?.code ||
                  (activeStream.planApproved
                    ? "等待代码输出…"
                    : "方案制定中，确认后开始编写代码…")}
              </pre>
            ) : shownArtifact ? (
              <CodePanel
                key={shownVersion}
                projectId={projectId}
                html={shownArtifact.html}
                version={shownVersion}
                files={shownArtifact.files}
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

      {/* 停止确认对话框：误触防护，确认后才中止当前生成 */}
      {stopConfirmOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/60"
          onClick={() => setStopConfirmOpen(false)}
        >
          <div
            className="w-80 rounded-xl border border-neutral-800 bg-neutral-900 p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-sm font-medium text-neutral-100">停止当前生成？</div>
            <div className="mt-1.5 text-xs leading-5 text-neutral-500">
              正在进行的生成将被中止且不保存结果；队列会保留并暂停，可随时点「继续」恢复。
            </div>
            <div className="mt-4 flex justify-end gap-2">
              <button
                onClick={() => setStopConfirmOpen(false)}
                className="rounded-lg px-3 py-1.5 text-xs text-neutral-400 transition hover:bg-white/5 hover:text-neutral-200"
              >
                取消
              </button>
              <button
                onClick={() => {
                  setStopConfirmOpen(false);
                  void stopAll();
                }}
                className="rounded-lg bg-red-500/90 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-red-500"
              >
                停止生成
              </button>
            </div>
          </div>
        </div>
      )}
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

/** 方案批准卡片：概述 + 3 个可勾选条目 + 补充输入 + 批准按钮倒计时自动批准 */
function PlanApprovalCard({
  intro,
  options,
  selections,
  countdown,
  extra,
  extraOn,
  onToggle,
  onSelectAll,
  onExtraToggle,
  onExtra,
  onApprove,
}: {
  intro: string;
  options: string[];
  selections: boolean[];
  countdown: number | null;
  extra: string;
  /** 补充要求开关：默认不勾选，勾选后补充内容才随批准带上 */
  extraOn: boolean;
  onToggle: (i: number) => void;
  /** 全选/全不选：一键切换所有方案条目的勾选状态 */
  onSelectAll: (all: boolean) => void;
  onExtraToggle: () => void;
  onExtra: (v: string) => void;
  onApprove: () => void;
}) {
  const noneSelected = options.length >= 2 && !selections.some(Boolean);
  const allSelected = options.length >= 2 && selections.every(Boolean);
  return (
    <div className="space-y-2.5 rounded-xl border border-violet-500/40 bg-violet-500/5 p-3">
      <div className="flex items-center gap-2 text-xs font-medium text-violet-300">
        <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />
        实现方案待确认
      </div>
      {options.length >= 2 ? (
        <>
          {intro && (
            <p className="text-xs leading-relaxed text-neutral-400">{intro}</p>
          )}
          <div className="flex items-center justify-end">
            <button
              onClick={() => onSelectAll(!allSelected)}
              className="rounded px-1.5 py-0.5 text-[11px] text-violet-300/80 transition hover:bg-violet-500/10 hover:text-violet-200"
            >
              {allSelected ? "全不选" : "全选"}
            </button>
          </div>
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
      <div className="flex items-center gap-2">
        <button
          onClick={onExtraToggle}
          title="勾选后补充内容随批准带上；输入内容会自动勾选"
          className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[9px] transition ${
            extraOn
              ? "border-violet-400 bg-violet-500/30 text-violet-200"
              : "border-neutral-600 hover:border-neutral-500"
          }`}
        >
          {extraOn ? "✓" : ""}
        </button>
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
      </div>
      <button
        onClick={onApprove}
        disabled={noneSelected}
        className="rounded-lg bg-accent px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
      >
        {countdown != null
          ? `批准（${Math.max(0, countdown)}s 后自动）`
          : "批准"}
      </button>
      <p className="text-[11px] text-neutral-600">
        60s 内无操作将按当前勾选自动批准；勾选条目或输入补充内容会取消倒计时，改为手动批准。取消勾选可去掉不想要的功能；补充要求需勾选输入框左侧的开关才会生效。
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
          lines={
            art
              ? art.files
                ? art.files.reduce((n, f) => n + f.content.split("\n").length, 0)
                : art.html.split("\n").length
              : null
          }
          fileCount={art?.files?.length ?? null}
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
  const codeStarted = stream.writingCode || stream.files.length > 0;
  const cur = stream.files[stream.files.length - 1];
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
      note: cur
        ? cur.done
          ? `已完成 ${stream.files.length} 个文件`
          : `正在编写 ${cur.path}`
        : undefined,
    },
    { label: "保存版本", state: "wait" },
  ];
  return <StepList steps={steps} />;
}

/** 流式编写中的文件清单（完成的打 ✓）+ 当前文件尾部实时预览 */
function StreamingCode({ files }: { files: StreamFile[] }) {
  const cur = files[files.length - 1];
  return (
    <div className="rounded-xl border bg-surface p-3">
      <div className="mb-1.5 flex flex-wrap gap-x-3 gap-y-1 font-mono text-[11px]">
        {files.map((f, i) => (
          <span
            key={`${f.path}-${i}`}
            className={f.done ? "text-neutral-600" : "text-violet-300"}
          >
            {f.done ? "✓" : "✎"} {f.path}
          </span>
        ))}
      </div>
      {cur && (
        <>
          <div className="mb-1.5 flex items-center gap-2 font-mono text-[11px] text-neutral-500">
            {!cur.done && (
              <span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-violet-400" />
            )}
            {cur.path} · {cur.code.split("\n").length} 行
          </div>
          <pre className="max-h-40 overflow-hidden font-mono text-[11px] leading-4 break-all whitespace-pre-wrap text-neutral-400">
            {cur.code.slice(-600) || "…"}
          </pre>
        </>
      )}
    </div>
  );
}

/** 生成步骤时间线（完成后）：随消息永久保留，对应 atoms.dev 的"已处理 N 步" */
function DoneStepsTimeline({
  lines,
  fileCount,
  version,
}: {
  lines: number | null;
  fileCount: number | null;
  version: number;
}) {
  const steps: StepItem[] = [
    { label: "理解需求", state: "done" },
    { label: "制定方案", state: "done" },
    {
      label: "编写代码",
      state: "done",
      note:
        lines == null
          ? undefined
          : fileCount
            ? `${fileCount} 个文件 · ${lines} 行`
            : `index.html · ${lines} 行`,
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
