import {
  copyWorkflowToDrive as copyToDrive,
  hasWorkflowCopy as hasCopy,
  trashWorkflowCopy as trashCopy,
} from "@/utils/workflows/drive-copy";
import {
  type StartByHand,
  hasWaitingMail as hasWaiting,
  startWorkflowByHand as startByHand,
  stopWorkflow as stop,
  undoWorkflowSend as undoSend,
} from "@/utils/workflows/runner/for-screen";

// The only file that touches the runner and the Raven Drive copies; the flags
// tell the screen what to show.
export const joined = {
  runner: true,
  driveCopy: true,
} as const;

export function startWorkflowByHand(input: {
  userId: string;
  workflowId: string;
  clickId: string;
}): Promise<StartByHand> {
  return startByHand(input);
}

export function stopWorkflow(input: {
  userId: string;
  workflowId: string;
}): Promise<void> {
  return stop(input);
}

export function undoWorkflowSend(input: {
  userId: string;
  runId: string;
  stepId: string;
}): Promise<"cancelled" | "too_late"> {
  return undoSend(input);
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

export function hasWaitingMail(input: {
  userId: string;
  workflowId: string;
}): Promise<boolean> {
  return hasWaiting(input);
}
