import type { VirtualFile } from "@/lib/files";

export type ProjectDTO = {
  id: string;
  name: string;
  publishedSlug: string | null;
  currentVersion: number | null;
  createdAt: number;
  updatedAt: number;
  /** 生成进度草稿（JSON 字符串 {t, r, at}）；仅在项目详情接口返回，生成中非空 */
  progress?: string | null;
};

export type MessageDTO = {
  id: string;
  projectId: string;
  role: "user" | "assistant";
  content: string;
  artifactVersion: number | null;
  createdAt: number;
};

export type ArtifactDTO = {
  id: string;
  version: number;
  html: string;
  /** 真实多文件列表；旧版本为 null（代码面板回退虚拟拆分 html） */
  files: VirtualFile[] | null;
  /** 智能体生成的应用文档（.wiki.md），缺失时为 null */
  wiki: string | null;
  createdAt: number;
};

export type ProjectDetail = {
  project: ProjectDTO;
  messages: MessageDTO[];
  artifacts: ArtifactDTO[];
};
