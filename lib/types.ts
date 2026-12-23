export type ProjectDTO = {
  id: string;
  name: string;
  publishedSlug: string | null;
  currentVersion: number | null;
  createdAt: number;
  updatedAt: number;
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
  /** 智能体生成的应用文档（.wiki.md），缺失时为 null */
  wiki: string | null;
  createdAt: number;
};

export type ProjectDetail = {
  project: ProjectDTO;
  messages: MessageDTO[];
  artifacts: ArtifactDTO[];
};
