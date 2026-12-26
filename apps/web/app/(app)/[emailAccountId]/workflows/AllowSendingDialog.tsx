"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import { toastError, toastSuccess } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useAccount } from "@/providers/EmailAccountProvider";
import { confirmWorkflowAction } from "@/utils/actions/workflows";
import type { WorkflowView } from "@/utils/workflows/view";
import { readNow, run, useWorkflowOperations } from "./workflow-operations";

// The one question: who gets something, from which mailbox, and what.
export function AllowSendingDialog({
  workflow,
  onDone,
  onNotNow,
}: {
  workflow: WorkflowView;
  onDone: (confirmed: WorkflowView) => void;
  onNotNow: () => void;
}) {
  const { t } = useLingui();
  const { emailAccountId } = useAccount();
  const { refresh, problemText } = useWorkflowOperations();
  const [current, setCurrent] = useState(workflow);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);

  const allow = async () => {
    if (!current.outgoing_hash) return;
    setBusy(true);
    const result = await run(() =>
      confirmWorkflowAction(emailAccountId, {
        id: current.id,
        outgoingHash: current.outgoing_hash as string,
      }),
    );
    setBusy(false);
    if (!result.ok && result.problem === "unreachable") {
      // No answer is not "it failed": read again.
      const now = await readNow(current.id, emailAccountId);
      if (now?.confirmed && now.outgoing_hash === current.outgoing_hash) {
        toastSuccess({ description: t`Sending is allowed` });
        await refresh(current.id);
        onDone(now);
        return;
      }
    }
    if (result.ok) {
      toastSuccess({ description: t`Sending is allowed` });
      await refresh(current.id);
      onDone(result.value);
      return;
    }
    if (result.problem === "changed") {
      // Read again and ask about what is there now.
      const fresh = await readNow(current.id, emailAccountId);
      if (fresh) {
        setCurrent(fresh);
        setChanged(true);
        return;
      }
    }
    toastError({ description: problemText(result.problem) });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onNotNow()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            <Trans>Allow this workflow to send?</Trans>
          </DialogTitle>
          <DialogDescription>
            {changed ? (
              <Trans>This changed meanwhile. Here is what it does now.</Trans>
            ) : (
              <Trans>
                You are asked once, until who gets it or what it says changes.
              </Trans>
            )}
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-3 text-sm">
          {current.outgoingLines.map((line) => (
            <li key={line.stepId} className="rounded-md border p-3">
              <p>
                <Trans>
                  To: {line.to.length ? line.to.join(", ") : t`nobody yet`}
                </Trans>
              </p>
              <p className="text-muted-foreground">
                {line.from ? (
                  <Trans>From: {line.from}</Trans>
                ) : (
                  <Trans>From: your mailbox</Trans>
                )}
              </p>
              <p className="mt-1 whitespace-pre-wrap">{line.text}</p>
            </li>
          ))}
        </ul>
        <DialogFooter className="max-[820px]:flex-col-reverse">
          <Button
            variant="outline"
            className="max-[820px]:min-h-11"
            onClick={onNotNow}
          >
            <Trans>Not now</Trans>
          </Button>
          <Button
            className="max-[820px]:min-h-11"
            loading={busy}
            onClick={allow}
          >
            <Trans>Allow sending</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
