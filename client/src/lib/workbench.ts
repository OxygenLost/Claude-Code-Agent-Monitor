/**
 * @file workbench.ts
 * @description Contracts for the external-agent monitor and persistent issue
 * workbench. Execution state and issue state deliberately have separate lifecycles.
 * @author Son Nguyen <hoangson091104@gmail.com>
 */

export interface WorkbenchSource {
  id: string;
  name: string;
  baseUrl?: string;
  health: "starting" | "connected" | "reconnecting" | "error" | "stopped";
  lastSeenAt?: string | null;
  lastError?: string | null;
  coverage?: string;
  metadata?: {
    gaps?: Array<{ at: string; reason: string; summary?: string; threadId?: string }>;
    historyErrors?: string[];
    pendingMessageRanges?: number;
    [key: string]: unknown;
  };
}

export type WorkbenchRunStatus = "running" | "waiting" | "completed" | "error" | "idle" | "unknown";

export interface WorkbenchBot {
  sourceId: string;
  botId: string;
  name: string;
  provider: string;
  status: WorkbenchRunStatus;
  updatedAt?: string;
  threadId?: string | null;
  threadTitle?: string | null;
  currentTool?: string | null;
  lastEventAt?: string | null;
  summary?: string | null;
  metadata?: Record<string, unknown>;
}

export interface WorkbenchThread {
  sourceId: string;
  threadId: string;
  botId: string;
  title: string;
  provider: string;
  status: WorkbenchRunStatus;
  statusAt?: string | null;
  lastEventAt?: string | null;
  currentTool?: string | null;
  summary?: string | null;
  metadata?: Record<string, unknown>;
}

export interface WorkbenchEvent {
  id: number;
  sourceId: string;
  eventId: string;
  botId: string | null;
  threadId: string | null;
  turnId?: string | null;
  itemId?: string | null;
  provider?: string;
  type: string;
  toolName?: string | null;
  at: string;
  summary: string;
  input?: unknown;
  output?: unknown;
  ok?: boolean | null;
  truncated: boolean;
  coverage: string;
  raw?: unknown;
  project?: string;
  environment?: string;
}

export type WorkbenchIssueStatus = "open" | "investigating" | "validating" | "resolved";

export interface WorkbenchIssue {
  id: string;
  sourceId: string;
  project: string;
  environment: string;
  title: string;
  status: WorkbenchIssueStatus;
  impact: string;
  hypotheses: string[];
  nextAction: string;
  firstSeen: string;
  lastEvidenceAt: string | null;
  lastReviewedAt: string | null;
  updatedAt: string;
  resolvedAt: string | null;
  resolution: string | null;
  version: number;
  evidenceCount: number;
}

export interface WorkbenchEvidence {
  id: string | number;
  eventId: number;
  note: string;
  origin: "manual" | "supervisor";
  at: string;
  addedAt: string;
  event?: WorkbenchEvent;
}

export interface WorkbenchIssueDetail extends WorkbenchIssue {
  evidence: WorkbenchEvidence[];
  history: Array<{
    id: string | number;
    at: string;
    actor: string;
    action: string;
    note?: string;
    changes?: unknown;
  }>;
}

export interface WorkbenchIssueInput {
  sourceId: string;
  title: string;
  project?: string;
  environment?: string;
  impact?: string;
  hypotheses?: string[];
  nextAction?: string;
  eventIds?: number[];
}

export type WorkbenchIssuePatch = Partial<WorkbenchIssueInput> & {
  status?: WorkbenchIssueStatus;
  resolution?: string;
  note?: string;
  expectedVersion?: number;
};

export interface WorkbenchReview {
  sourceId?: string;
  status: "idle" | "completed" | "no_new_events" | "unconfigured" | "busy" | "failed";
  configured?: boolean;
  running?: boolean;
  watermark?: number;
  lastReviewedAt?: string | null;
  lastAttemptAt?: string | null;
  summary?: string;
  ruleSignals?: Array<{ kind: string; summary: string; eventIds: number[] }>;
  updatedIssueIds?: string[];
  pendingMore?: boolean;
  model?: string | null;
  missingConfig?: string[];
  error?: { code: string; message: string };
}

export interface WorkbenchOverview {
  source: WorkbenchSource | null;
  sources?: WorkbenchSource[];
  counts: { bots: number; running: number; waiting: number; openIssues: number };
  bots: WorkbenchBot[];
  threads?: WorkbenchThread[];
  issues: WorkbenchIssue[];
  activity: WorkbenchEvent[];
  review: WorkbenchReview | null;
  updatedAt: string;
}

export interface WorkbenchEventPage {
  items: WorkbenchEvent[];
  nextCursor: string | null;
  hasMore?: boolean;
}
