"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  INDEX_HTML,
  buildTree,
  splitHtml,
  type FileTreeNode,
  type VirtualFile,
} from "@/lib/files";

type Props = {
  projectId: string;
  html: string;
  version: number | null;
  /** 真实多文件列表（新版 artifact）；旧版本为 null，回退虚拟拆分 html */
  files?: VirtualFile[] | null;
  /** 智能体生成的应用文档（.wiki.md），展示为只读文件 */
  wiki?: string | null;
  /** .atomforge/ 项目元数据（服务端从对话/版本派生），只读展示 */
  metaFiles?: VirtualFile[];
  /** 有无未保存修改上报给工作台（预览页签提示条用） */
  onDirtyChange: (dirty: boolean) => void;
  /** 保存成功（产生新版本）后的回调 */
  onSaved: (version: number) => void;
};

const WIKI_PATH = ".wiki.md";
const META_DIR = ".atomforge";

/**
 * 代码面板：左侧文件树 + 右侧轻量编辑器。
 * 编辑只改本地 state，保存时把文件列表交给服务端存为新版本。
 * .wiki.md 与 .atomforge/ 是智能体产出/维护的文档，只读展示、不参与保存。
 */
export default function CodePanel({
  projectId,
  html,
  version,
  files: artifactFiles,
  wiki,
  metaFiles = [],
  onDirtyChange,
  onSaved,
}: Props) {
  const original = useMemo(() => artifactFiles ?? splitHtml(html), [artifactFiles, html]);
  const [files, setFiles] = useState<VirtualFile[]>(original);
  const [activePath, setActivePath] = useState(INDEX_HTML);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const dirty = useMemo(() => {
    const changed = new Set<string>();
    for (const f of files) {
      const o = original.find((x) => x.path === f.path);
      if (!o || o.content !== f.content) changed.add(f.path);
    }
    return changed;
  }, [files, original]);

  useEffect(() => {
    onDirtyChange(dirty.size > 0);
  }, [dirty, onDirtyChange]);

  const active = files.find((f) => f.path === activePath) ?? files[0];
  const isWiki = activePath === WIKI_PATH && !!wiki;
  const meta = metaFiles.find((f) => f.path === activePath);
  const readOnly = isWiki || !!meta;
  const treeNodes = useMemo<FileTreeNode[]>(() => {
    const nodes = buildTree([...metaFiles, ...files]);
    return wiki
      ? [{ type: "file", name: WIKI_PATH, path: WIKI_PATH, lines: wiki.split("\n").length }, ...nodes]
      : nodes;
  }, [files, wiki, metaFiles]);
  const activeContent = isWiki ? wiki! : meta?.content ?? active?.content ?? "";
  const lineCount = activeContent ? activeContent.split("\n").length : 1;

  function updateFile(path: string, content: string) {
    setFiles((fs) => fs.map((f) => (f.path === path ? { ...f, content } : f)));
  }

  async function save() {
    if (saving || dirty.size === 0) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${projectId}/files`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ files, baseVersion: version }),
      });
      const data = (await res.json()) as { version?: number; error?: string };
      if (!res.ok || !data.version) throw new Error(data.error ?? "保存失败");
      onSaved(data.version);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="flex h-full">
      {/* 文件树 */}
      <div className="w-52 shrink-0 overflow-y-auto border-r py-2">
        <Tree
          nodes={treeNodes}
          dirty={dirty}
          activePath={activePath}
          collapsed={collapsed}
          onToggleDir={(name) =>
            setCollapsed((s) => {
              const next = new Set(s);
              if (next.has(name)) next.delete(name);
              else next.add(name);
              return next;
            })
          }
          onSelect={setActivePath}
        />
      </div>

      {/* 编辑器 */}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex items-center gap-2 border-b px-3 py-1.5">
          <span className="font-mono text-[11px] text-neutral-400">
            {readOnly ? activePath : active?.path}
          </span>
          {isWiki && (
            <span className="text-[10px] text-neutral-500">
              智能体生成的项目文档（只读）
            </span>
          )}
          {meta && (
            <span className="text-[10px] text-neutral-500">
              智能体维护的项目元数据（只读，随对话更新）
            </span>
          )}
          {dirty.has(activePath) && (
            <span className="text-[10px] text-amber-400">● 未保存</span>
          )}
          <button
            onClick={save}
            disabled={saving || dirty.size === 0}
            title="保存为新版本（Ctrl/Cmd+S）"
            className="ml-auto rounded-md bg-accent px-2.5 py-1 text-[11px] font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {saving ? "保存中…" : `保存${dirty.size ? `（${dirty.size} 个文件已修改）` : ""}`}
          </button>
        </div>

        {error && (
          <div className="border-b border-red-500/30 bg-red-500/10 px-3 py-1.5 text-xs text-red-300">
            {error}
          </div>
        )}

        <div className="flex min-h-0 flex-1">
          <div
            ref={gutterRef}
            className="w-10 shrink-0 overflow-hidden border-r bg-black/20 py-3 text-right font-mono text-[11px] leading-5 text-neutral-700 select-none"
          >
            {Array.from({ length: lineCount }, (_, i) => (
              <div key={i} className="pr-2">
                {i + 1}
              </div>
            ))}
          </div>
          {readOnly ? (
            <pre className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs leading-5 whitespace-pre-wrap text-neutral-300">
              {activeContent}
            </pre>
          ) : (
          <textarea
            value={active?.content ?? ""}
            onChange={(e) => updateFile(activePath, e.target.value)}
            onScroll={(e) => {
              if (gutterRef.current)
                gutterRef.current.scrollTop = e.currentTarget.scrollTop;
            }}
            onKeyDown={(e) => {
              if (e.key === "Tab") {
                // Tab 插入两空格缩进
                e.preventDefault();
                const ta = e.currentTarget;
                const { selectionStart: s, selectionEnd: t } = ta;
                updateFile(activePath, ta.value.slice(0, s) + "  " + ta.value.slice(t));
                requestAnimationFrame(() => {
                  ta.selectionStart = ta.selectionEnd = s + 2;
                });
              } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                e.preventDefault();
                save();
              }
            }}
            spellCheck={false}
            wrap="off"
            className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-xs leading-5 text-neutral-300 outline-none"
          />
          )}
        </div>
      </div>
    </div>
  );
}

function Tree({
  nodes,
  dirty,
  activePath,
  collapsed,
  onToggleDir,
  onSelect,
  depth = 0,
}: {
  nodes: FileTreeNode[];
  dirty: Set<string>;
  activePath: string;
  collapsed: Set<string>;
  onToggleDir: (path: string) => void;
  onSelect: (path: string) => void;
  depth?: number;
}) {
  return (
    <div className="space-y-px px-1.5 text-xs">
      {nodes.map((n) =>
        n.type === "dir" ? (
          <div key={n.path}>
            <button
              onClick={() => onToggleDir(n.path)}
              style={{ paddingLeft: 6 + depth * 12 }}
              className="flex w-full items-center gap-1 rounded py-1 pr-1.5 text-left text-neutral-400 hover:bg-white/5"
            >
              <span className="w-3 text-[9px] text-neutral-600">
                {collapsed.has(n.path) ? "▶" : "▼"}
              </span>
              <span>{n.name}</span>
            </button>
            {!collapsed.has(n.path) && (
              <Tree
                nodes={n.children}
                dirty={dirty}
                activePath={activePath}
                collapsed={collapsed}
                onToggleDir={onToggleDir}
                onSelect={onSelect}
                depth={depth + 1}
              />
            )}
          </div>
        ) : (
          <FileRow
            key={n.path}
            node={n}
            dirty={dirty.has(n.path)}
            active={n.path === activePath}
            indent={depth}
            onSelect={onSelect}
          />
        ),
      )}
    </div>
  );
}

function FileRow({
  node,
  dirty,
  active,
  indent = 0,
  onSelect,
}: {
  node: Extract<FileTreeNode, { type: "file" }>;
  dirty: boolean;
  active: boolean;
  indent?: number;
  onSelect: (path: string) => void;
}) {
  return (
    <button
      onClick={() => onSelect(node.path)}
      style={{ paddingLeft: 6 + (indent + 1) * 12 }}
      className={`flex w-full items-center gap-1.5 rounded py-1 pr-1.5 text-left transition ${
        active ? "bg-accent-soft text-violet-200" : "text-neutral-400 hover:bg-white/5"
      }`}
    >
      <span className="truncate">{node.name}</span>
      {dirty && <span className="text-[9px] text-amber-400">●</span>}
      <span className="ml-auto shrink-0 text-[10px] text-neutral-700">
        {node.lines} 行
      </span>
    </button>
  );
}
