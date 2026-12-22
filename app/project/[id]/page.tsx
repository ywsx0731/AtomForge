import { Suspense } from "react";
import Workspace from "@/components/workspace";

// 工作台完全由客户端驱动（含 searchParams 中的首条 prompt），无需预渲染
export const instant = false;

export default async function ProjectPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return (
    <Suspense
      fallback={
        <div className="flex h-screen items-center justify-center text-sm text-neutral-500">
          加载中…
        </div>
      }
    >
      <Workspace projectId={id} />
    </Suspense>
  );
}
