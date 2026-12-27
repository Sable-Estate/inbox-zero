export type WorkflowKind = "rule" | "workflow";
export type WorkflowState = "ready" | "off" | "needs_confirmation";

export type WorkflowTrigger =
  | { type: "hand" }
  | { type: "schedule"; days: number[]; time: string; time_zone: string }
  | { type: "new_item"; match: WorkflowMatch };

export type WorkflowMatch = {
  sources?: string[];
  people?: string[];
  words?: string[];
  tags?: string[];
  subject_id?: string;
};

export const INSIDE_STEPS = [
  "find",
  "ask",
  "draft",
  "save_output",
  "tag",
  "move",
  "archive",
  "delete",
  "create_event",
  "notify_me",
] as const;
export const OUTGOING_STEPS = [
  "send",
  "reply",
  "forward",
  "post",
  "invite",
] as const;

export type WorkflowStepKind =
  | (typeof INSIDE_STEPS)[number]
  | (typeof OUTGOING_STEPS)[number];

export type WorkflowStep = {
  id: string;
  do: WorkflowStepKind;
  instruction: string;
  source?: string;
  connection_id?: string;
  subject_id?: string;
  to?: string[];
};

export type Workflow = {
  id: string;
  version: number;
  name: string;
  kind: WorkflowKind;
  trigger: WorkflowTrigger;
  steps: WorkflowStep[];
  app: string;
  request_id: string;
  copied_from: string | null;
  outgoing: boolean;
  outgoing_hash: string | null;
  confirmed: boolean;
  state: WorkflowState;
  missing_mailboxes: { connection_id: string; source: string }[];
  // When this version was saved.
  created_at?: string;
};

export type WorkflowBody = {
  name: string;
  kind: WorkflowKind;
  trigger: WorkflowTrigger;
  steps: WorkflowStep[];
  app: string;
  request_id: string;
  confirm?: boolean;
};

export type WorkflowSaveBody = WorkflowBody & { from?: number };

export type WorkflowRestoreBody = {
  version: number;
  from: number;
  confirm?: boolean;
};

export type WorkflowRunStatus =
  | "pending"
  | "claimed"
  | "uncertain"
  | "done"
  | "skipped"
  | "failed";

export type WorkflowRun = {
  id: string;
  workflow_id: string;
  version: number;
  app: string;
  by_hand: boolean;
  created_at: string;
  steps: WorkflowStep[];
  reports: {
    id: string;
    status: string;
    code?: string;
    item_ids?: string[];
  }[];
  finished: boolean;
  step_states: { id: string; status: WorkflowRunStatus }[];
};

export type WorkflowListResponse = { workflows: Workflow[]; count: number };
export type WorkflowVersionsResponse = { versions: Workflow[]; count: number };
export type WorkflowRunsResponse = {
  runs: WorkflowRun[];
  before: string | null;
};
export type WorkflowFile = {
  name: string;
  type: "text/markdown";
  text: string;
  version: number;
};

export type StepReport = {
  id: string;
  status: "done" | "skipped" | "failed";
  code?: string;
  item_ids?: string[];
  output_ids?: string[];
};

export type WorkflowRunRecord = WorkflowRun & { outgoing_hash: string | null };

export type StartWorkflowRunBody = {
  run_key: string;
  app: "raven-elite";
  by_hand?: boolean;
};

export type StartWorkflowRunResponse = {
  go: boolean;
  repeated: boolean;
  run_id: string | null;
  version?: number;
  steps?: WorkflowStep[];
  may_send: false;
  run?: WorkflowRunRecord;
  status?: string;
};

export type ClaimStepResponse = {
  run_id: string;
  step_id: string;
  claim_id: string;
  expires_at: string;
  status: WorkflowRunStatus;
  may_send: boolean;
};

export type ReportWorkflowRunBody = {
  steps: StepReport[];
  finished?: boolean;
};

export type ReportWorkflowRunResponse = {
  run: WorkflowRunRecord;
  may_send: false;
};
