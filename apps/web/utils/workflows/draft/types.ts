import type {
  WorkflowKind,
  WorkflowStepKind,
  WorkflowTrigger,
} from "@/utils/engine/workflow-types";

// What the editor holds: like a workflow, but a sending step may still have
// no one to send to. Save asks for it there.
export type DraftStep = {
  id: string;
  do: WorkflowStepKind;
  instruction: string;
  to?: string[];
  source?: string;
  connection_id?: string;
  subject_id?: string;
};

export type DraftWorkflow = {
  name: string;
  kind: WorkflowKind;
  trigger: WorkflowTrigger;
  steps: DraftStep[];
};

export type DraftResult = {
  draft: DraftWorkflow;
  // The model wasn't used: the person's words are one "Write a text" step.
  fallback: boolean;
  // Made from an email rule, which stays as it is.
  fromRule: boolean;
};
