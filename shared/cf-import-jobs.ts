import type { CfTreeNode } from "../server/cf-import-client";
import type { TrainingReplayImportResult } from "../server/storage";

export interface CfImportJobItem {
  node: CfTreeNode;
  category: string | null;
  state: "pending" | "recovering" | "recovered" | "succeeded" | "failed";
  attempts: number;
  recoveryStatus?: string;
  error?: string;
  recovered?: CfTreeNode;
  result?: TrainingReplayImportResult & { transcriptionsQueued: number };
}

export interface CfImportJobSummary {
  id: string;
  sourceTitle: string;
  status: "queued" | "running" | "completed" | "completed_with_errors";
  total: number;
  succeeded: number;
  failed: number;
  items: Array<{
    cfId: string;
    title: string;
    state: CfImportJobItem["state"];
    attempts: number;
    recoveryStatus?: string;
    error?: string;
  }>;
}
