import {
  copyWorkflowToDrive as copyToDrive,
  hasWorkflowCopy as hasCopy,
  trashWorkflowCopy as trashCopy,
} from "@/utils/workflows/drive-copy";

// The only file that touches the runner and the Raven Drive copies. The runner
// is not here yet and has a stand-in that does nothing; the flags tell the
// screen what to hide.
export const joined = {
  runner: false,
  driveCopy: true,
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

type DriveCopyInput = {
  userId: string;
  emailAccountId: string;
  workflowId: string;
};

export async function copyWorkflowToDrive(input: DriveCopyInput) {
  await copyToDrive(input);
}

export async function trashWorkflowCopy(input: DriveCopyInput) {
  await trashCopy(input);
}

export async function hasWorkflowCopy(input: DriveCopyInput) {
  return hasCopy(input);
}

// The runner holds the mail that waits; the stand-in has none.
export async function hasWaitingMail(_input: {
  userId: string;
  workflowId: string;
}): Promise<boolean> {
  return false;
}
