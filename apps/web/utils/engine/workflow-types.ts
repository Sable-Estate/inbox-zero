export type WorkflowKind = "rule" | "workflow";

export type WorkflowState = "ready" | "off" | "needs_confirmation";

export type WorkflowTrigger =
  | { type: "hand" }
  | { type: "schedule"; days: number[]; time: string; time_zone: string }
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

export type WorkflowStep = {
  id: string;
  do: string;
  instruction: string;
  to?: string[];
  source?: string;
  connection_id?: string;
  subject_id?: string;
};

export type EngineWorkflow = {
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
};

export type WorkflowListResponse = {
  workflows: EngineWorkflow[];
  count: number;
};

export type WorkflowVersionsResponse = {
  versions: EngineWorkflow[];
  count: number;
};

export type WorkflowFile = {
  name: string;
  type: "text/markdown";
  text: string;
  version: number;
};

export type WorkflowSaveBody = {
  name: string;
  kind: WorkflowKind;
  trigger: WorkflowTrigger;
  steps: WorkflowStep[];
  app: string;
  request_id: string;
  from?: number;
};
