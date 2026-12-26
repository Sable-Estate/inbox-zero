export type WorkflowTrigger =
  | { type: "hand" }
  | {
      type: "schedule";
      // 0 is Sunday, as in JavaScript.
      days: number[];
      time: string;
      time_zone: string;
    }
  | {
      type: "new_item";
      match: {
        sources?: string[];
        people?: string[];
        words?: string[];
        tags?: string[];
        subject_id?: string;
      };
    };

export type WorkflowStepKind =
  | "find"
  | "ask"
  | "draft"
  | "save_output"
  | "tag"
  | "move"
  | "archive"
  | "delete"
  | "create_event"
  | "notify_me"
  | "send"
  | "reply"
  | "forward"
  | "post"
  | "invite";

export type WorkflowStep = {
  id: string;
  do: WorkflowStepKind;
  instruction: string;
  source?: string;
  connection_id?: string;
  subject_id?: string;
  // Only the outgoing steps have it: addresses, or sender, thread, me, channel.
  to?: string[];
};

export type WorkflowState = "ready" | "off" | "needs_confirmation";

export type Workflow = {
  id: string;
  version: number;
  name: string;
  kind: "rule" | "workflow";
  trigger: WorkflowTrigger;
  steps: WorkflowStep[];
  app: string;
  request_id?: string;
  copied_from?: string | null;
  outgoing: unknown;
  outgoing_hash: string | null;
  confirmed: boolean;
  state: WorkflowState;
  missing_mailboxes: { connection_id: string; source: string }[];
};

export type StepStatus =
  | "pending"
  | "claimed"
  | "uncertain"
  | "done"
  | "skipped"
  | "failed";

export type StepReport = {
  id: string;
  status: "done" | "skipped" | "failed";
  code?: string;
  item_ids?: string[];
  output_ids?: string[];
};

export type WorkflowRunRecord = {
  id: string;
  workflow_id: string;
  version: number;
  outgoing_hash: string | null;
  by_hand: boolean;
  created_at: string;
  steps: WorkflowStep[];
  reports: StepReport[];
  finished: boolean;
  step_states: { id: string; status: StepStatus }[];
};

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
  status: StepStatus;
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
