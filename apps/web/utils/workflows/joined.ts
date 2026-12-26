// The only file that touches the runner and the Raven Drive copies. A missing
// file has a stand-in here that does nothing; the flags tell the screen what
// to hide.
export const joined = {
  runner: false,
  driveCopy: false,
} as const;

export async function startWorkflowByHand(_input: {
  userId: string;
  workflowId: string;
  clickId: string;
}): Promise<{ runId: string } | null> {
  return null;
}

export async function stopWorkflow(_input: {
  userId: string;
  workflowId: string;
}): Promise<void> {}

export async function undoWorkflowSend(_input: {
  userId: string;
  runId: string;
  stepId: string;
}): Promise<"cancelled" | "too_late"> {
  return "too_late";
}

export async function copyWorkflowToDrive(_input: {
  userId: string;
  emailAccountId: string;
  workflowId: string;
}): Promise<void> {}

export async function trashWorkflowCopy(_input: {
  userId: string;
  emailAccountId: string;
  workflowId: string;
}): Promise<void> {}
