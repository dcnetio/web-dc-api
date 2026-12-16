export type AITaskStatusState = "pending" | "success" | "failed" | "unknown";

export const getAITaskStatusState = (origin: any): AITaskStatusState => {
  if (!origin || typeof origin !== "object") return "unknown";

  const statusFinishedRe = /^(?:success|succeeded|finished|completed|done)$/i;
  const statusFailedRe = /^(?:failed|failure|error|fail|canceled|cancelled|timeout|unknown|rejected|expired|denied|blocked|aborted|response\.failed)$/i;
  const statusPendingRe = /^(?:waiting|created|pending|queued|processing|running|in_progress|submitted|accepted)$/i;
  const readStatus = (value: any): string => {
    if (!value || typeof value !== "object") return "";
    return String(
      value.status ?? value.state ?? value.task_status ?? value.job_status ?? "",
    ).trim();
  };
  const statuses = Array.isArray(origin.items) && origin.items.length > 0
    ? origin.items.map(readStatus).filter(Boolean)
    : [readStatus(origin), readStatus(origin.output), readStatus(origin.data), readStatus(origin.result)].filter(Boolean);
  if (statuses.some((status: string) => statusPendingRe.test(status))) return "pending";
  if (statuses.some((status: string) => statusFailedRe.test(status))) return "failed";
  if (statuses.length > 0 && statuses.every((status: string) => statusFinishedRe.test(status))) return "success";
  return "unknown";
};

// Reserved node service, never a provider or a generation endpoint.
export const NODE_RESULT_SERVICE = "@dcnode/result";

export function nodeResultPath(handle: unknown): string {
  if (typeof handle !== "string" || !/^dcjob1\.[a-zA-Z0-9]{1,160}\.[a-f0-9]{64}$/.test(handle)) {
    throw new Error("未获取到有效的节点任务编号，请核对节点版本和查询配置，勿重复提交生成请求");
  }
  return "/" + handle;
}

export function nodeResultState(envelope: any): "pending" | "success" | "failed" | "review" {
  switch (envelope?.status) {
    case "RUNNING": return "pending";
    case "FAILED": return "failed";
    case "REVIEW": return "review";
    case "SUCCEEDED":
      if (envelope.result && typeof envelope.result === "object" && !Array.isArray(envelope.result) && Object.keys(envelope.result).length > 0)
        return "success";
  }
  throw new Error("无效的节点任务结果");
}
