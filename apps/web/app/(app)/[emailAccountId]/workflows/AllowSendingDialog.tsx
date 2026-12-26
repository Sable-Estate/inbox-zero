"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useState } from "react";
import useSWR from "swr";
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
import type { GetWorkflowOptionsResponse } from "@/app/api/user/workflows/options/route";
import type { GetWorkflowResponse } from "@/app/api/user/workflows/[workflowId]/route";
import { confirmWorkflowAction } from "@/utils/actions/workflows";
import type { WorkflowTrigger } from "@/utils/engine/workflow-types";
import type { OutgoingLine, WorkflowView } from "@/utils/workflows/view";
import {
  readNow,
  run,
  useWorkflowOperations,
  workflowKey,
} from "./workflow-operations";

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
  // A row of the list doesn't know whose it is, so its mailboxes and filters
  // can't be told; the question is asked about the workflow read in full.
  const { data: loaded } = useSWR<GetWorkflowResponse>(
    workflow.mine === null ? workflowKey(workflow.id, emailAccountId) : null,
  );
  const { data: options } = useSWR<GetWorkflowOptionsResponse>(
    `/api/user/workflows/options?emailAccountId=${encodeURIComponent(emailAccountId)}`,
  );
  const [reread, setReread] = useState<WorkflowView | null>(null);
  const full =
    workflow.mine === null
      ? loaded?.ok
        ? loaded.value.workflow
        : null
      : workflow;
  const current = reread ?? full;
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);

  const allow = async () => {
    if (!current?.outgoing_hash) return;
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
        setReread(fresh);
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
          {current?.outgoingLines.map((line) => (
            <StepCard
              key={line.stepId}
              line={line}
              trigger={current.trigger}
              filtersHidden={current.filtersHidden}
              options={current.mine ? options : undefined}
            />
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
            disabled={!current}
            onClick={allow}
          >
            <Trans>Allow sending</Trans>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Not possible yet: these two are only kept as they are, and nothing is sent.
type ItemMatch = Extract<WorkflowTrigger, { type: "new_item" }>["match"];

const NOT_POSSIBLE = ["post", "invite"];

function StepCard({
  line,
  trigger,
  filtersHidden,
  options,
}: {
  line: OutgoingLine;
  trigger: WorkflowTrigger;
  filtersHidden: boolean;
  options: GetWorkflowOptionsResponse | undefined;
}) {
  const { t } = useLingui();
  const gives = line.to.some((to) => to === "sender" || to === "thread");
  const mailboxText = () => {
    if (line.mailbox.state === "linked") return line.mailbox.email;
    if (line.mailbox.state === "unlinked")
      return t`a mailbox that isn't linked any more`;
    return line.do === "reply"
      ? t`the mailbox the item arrived in`
      : t`the mailbox it runs in`;
  };
  // Names are only known for the owner's own workflow; otherwise, or when a
  // name can't be found, the question says the items are narrowed by tags.
  const tagAndProjectFilters = (match: ItemMatch) => {
    const tags = (match.tags ?? []).map(
      (id) => options?.tags?.find((tag) => tag.id === id)?.name,
    );
    const project = match.subject_id
      ? options?.projects?.find((p) => p.id === match.subject_id)?.name
      : undefined;
    const namedTags = tags.every(Boolean);
    const namedProject = !match.subject_id || Boolean(project);
    if (
      !filtersHidden &&
      namedTags &&
      namedProject &&
      (tags.length || match.subject_id)
    )
      return [
        tags.length ? t`with the tags ${tags.join(", ")}` : "",
        project ? t`in the project ${project}` : "",
      ];
    return match.tags?.length || match.subject_id || filtersHidden
      ? [t`with its tags`]
      : [];
  };
  const whenItRuns = (match: ItemMatch) => {
    const filters = [
      match.sources?.length ? t`in ${match.sources.join(", ")}` : "",
      match.people?.length ? t`from ${match.people.join(", ")}` : "",
      match.words?.length ? t`with the words ${match.words.join(", ")}` : "",
      ...tagAndProjectFilters(match),
    ].filter(Boolean);
    return filters.length
      ? t`Runs when a new item arrives ${filters.join(", ")}.`
      : t`Runs when any new item arrives.`;
  };
  const does = {
    send: t`Sends a message`,
    reply: t`Replies`,
    forward: t`Forwards the message`,
    post: t`Posts a message`,
    invite: t`Sends an invite`,
  }[line.do as "send"];
  const recipients = line.to.length
    ? line.to
        .map(
          (to) =>
            ({
              me: t`you`,
              sender: t`the sender`,
              thread: t`everyone in the conversation`,
              channel: t`the channel`,
            })[to] ?? to,
        )
        .join(", ")
    : t`nobody yet`;
  return (
    <li className="rounded-md border p-3">
      <p className="font-medium">{does}</p>
      {NOT_POSSIBLE.includes(line.do) && (
        <p className="text-muted-foreground">
          <Trans>Not possible yet</Trans>
        </p>
      )}
      <p>
        <Trans>To: {recipients}</Trans>
      </p>
      <p className="text-muted-foreground">
        <Trans>From: {mailboxText()}</Trans>
      </p>
      {gives && trigger.type === "new_item" && (
        <p className="text-muted-foreground">{whenItRuns(trigger.match)}</p>
      )}
      <p className="mt-1 whitespace-pre-wrap">{line.text}</p>
    </li>
  );
}
