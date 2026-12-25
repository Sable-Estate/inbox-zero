import { toastError } from "@/components/Toast";
import { msg } from "@lingui/core/macro";

export const SPACE_STATUS_LABEL = {
  NONE: msg`Not set up`,
  PROVISIONING: msg`Setting up`,
  READY: msg`Ready`,
  FAILED: msg`Failed`,
} as const;

export function formatGb(bytes: number) {
  return `${Math.round(bytes / 1024 ** 3)} GB`;
}

export async function runTeamAction(
  action: () => Promise<{ serverError?: string } | undefined>,
  { errorTitle, onDone }: { errorTitle: string; onDone: () => unknown },
) {
  try {
    const result = await action();
    if (result?.serverError) {
      toastError({ title: errorTitle, description: result.serverError });
      return;
    }
    await onDone();
  } catch (error) {
    toastError({
      title: errorTitle,
      description: error instanceof Error ? error.message : errorTitle,
    });
  }
}
