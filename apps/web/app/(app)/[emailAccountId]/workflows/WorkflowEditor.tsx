"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { ArrowDownIcon, ArrowUpIcon, XIcon } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import useSWR from "swr";
import type { GetWorkflowResponse } from "@/app/api/user/workflows/[workflowId]/route";
import type { GetWorkflowOptionsResponse } from "@/app/api/user/workflows/options/route";
import { toastError, toastUndo } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAccount } from "@/providers/EmailAccountProvider";
import {
  removeWorkflowAction,
  restoreWorkflowAction,
  saveWorkflowAction,
} from "@/utils/actions/workflows";
import type {
  WorkflowStepKind,
  WorkflowTrigger,
} from "@/utils/engine/workflow-types";
import { isOutgoing } from "@/utils/workflows/body";
import { OFFERED_STEPS } from "@/utils/workflows/draft/schema";
import type { DraftStep, DraftWorkflow } from "@/utils/workflows/draft/types";
import type { WorkflowView } from "@/utils/workflows/view";
import { prefixPath } from "@/utils/path";
import { AllowSendingDialog } from "./AllowSendingDialog";
import {
  isKept,
  newStepId,
  parseRecipients,
  type Problem,
  problemsOf,
  toContent,
} from "./editor-state";
import {
  run,
  useWorkflowOperations,
  WORKFLOWS_KEY,
  workflowKey,
} from "./workflow-operations";
import { STEP_LABELS, weekdayName } from "./workflow-words";
import { useSWRConfig } from "swr";

// Monday first; 0 is Sunday.
const WEEK = [1, 2, 3, 4, 5, 6, 0];

export function WorkflowEditor({
  initial,
  existing,
  note,
}: {
  initial: DraftWorkflow;
  existing?: WorkflowView;
  note?: "fallback" | "rule" | null;
}) {
  const { t, i18n } = useLingui();
  const { emailAccountId } = useAccount();
  const router = useRouter();
  const { mutate } = useSWRConfig();
  const { problemText } = useWorkflowOperations();
  const { data: options } = useSWR<GetWorkflowOptionsResponse>(
    `/api/user/workflows/options?emailAccountId=${encodeURIComponent(emailAccountId)}`,
  );
  const [draft, setDraft] = useState(initial);
  const [showProblems, setShowProblems] = useState(false);
  const [busy, setBusy] = useState(false);
  const [banner, setBanner] = useState<
    "none" | "failed" | "changed" | "setting_up" | "other"
  >("none");
  const [bannerText, setBannerText] = useState("");
  const [needMailbox, setNeedMailbox] = useState<string[]>([]);
  const [asking, setAsking] = useState<WorkflowView | null>(null);
  const [from, setFrom] = useState(existing?.version);
  // One id for each content sent, kept when the same content is tried again.
  const requestIds = useRef(new Map<string, string>());

  const problems = showProblems ? problemsOf(draft) : [];
  const has = (field: Problem["field"], stepId?: string) =>
    problems.some(
      (p) =>
        p.field === field &&
        (!stepId || ("stepId" in p && p.stepId === stepId)),
    );
  const listHref = prefixPath(emailAccountId, "/workflows");

  const update = (patch: Partial<DraftWorkflow>) =>
    setDraft((d) => ({ ...d, ...patch }));
  const updateStep = (id: string, patch: Partial<DraftStep>) =>
    setDraft((d) => ({
      ...d,
      steps: d.steps.map((s) => (s.id === id ? { ...s, ...patch } : s)),
    }));
  const move = (index: number, by: -1 | 1) =>
    setDraft((d) => {
      const steps = [...d.steps];
      const [item] = steps.splice(index, 1);
      steps.splice(index + by, 0, item);
      return { ...d, steps };
    });

  const finish = (id: string) =>
    router.push(prefixPath(emailAccountId, `/workflows/${id}`));

  const save = async (baseVersion = from) => {
    setShowProblems(true);
    if (problemsOf(draft).length > 0) return;
    const mailboxes = options?.mailboxes ?? [];
    // A mailbox that isn't linked any more has to be replaced; one that was
    // never set is left to Raven Elite.
    const unlinked = draft.steps.filter(
      (step) =>
        step.connection_id &&
        !mailboxes.some((m) => m.connectionId === step.connection_id),
    );
    if (unlinked.length > 0 && mailboxes.length > 1) {
      setNeedMailbox(unlinked.map((step) => step.id));
      return;
    }
    setNeedMailbox([]);
    const content = toContent({
      ...draft,
      steps: draft.steps.map((step) => {
        if (!unlinked.includes(step)) return step;
        const { source: _s, connection_id: _c, ...rest } = step;
        const use = mailboxes[0];
        return use && (step.do === "send" || step.do === "forward")
          ? { ...rest, source: use.source, connection_id: use.connectionId }
          : rest;
      }),
    });
    const key = `${existing?.id ?? "new"}:${baseVersion}:${JSON.stringify(content)}`;
    if (!requestIds.current.has(key))
      requestIds.current.set(key, crypto.randomUUID());
    setBusy(true);
    const result = await run(() =>
      saveWorkflowAction(emailAccountId, {
        id: existing?.id,
        from: existing ? baseVersion : undefined,
        content,
        requestId: requestIds.current.get(key) as string,
      }),
    );
    setBusy(false);

    if (!result.ok) {
      if (result.problem === "changed") setBanner("changed");
      else if (result.problem === "setting_up") setBanner("setting_up");
      else if (result.problem === "unreachable") setBanner("failed");
      else {
        setBannerText(
          result.problem === "off"
            ? t`Workflows aren't available here`
            : result.problem === "invalid"
              ? t`Couldn't save. Look at the steps and try again.`
              : problemText(result.problem),
        );
        setBanner("other");
      }
      return;
    }
    setBanner("none");
    const saved = result.value;
    await Promise.all([
      mutate(WORKFLOWS_KEY),
      mutate(workflowKey(saved.id, emailAccountId)),
    ]);
    offerUndo(saved, baseVersion);
    if (saved.outgoing && !saved.confirmed) setAsking(saved);
    else finish(saved.id);
  };

  const offerUndo = (saved: WorkflowView, before?: number) => {
    toastUndo({
      message: existing ? t`Workflow saved` : t`Workflow saved and switched on`,
      onUndo: async () => {
        const back = existing
          ? await run(() =>
              restoreWorkflowAction(emailAccountId, {
                id: saved.id,
                version: before ?? existing.version,
                from: saved.version,
              }),
            )
          : await run(() =>
              removeWorkflowAction(emailAccountId, { id: saved.id }),
            );
        if (!back.ok)
          toastError({ description: t`Couldn't undo. Look at the workflow.` });
        await Promise.all([
          mutate(WORKFLOWS_KEY),
          mutate(workflowKey(saved.id, emailAccountId)),
        ]);
      },
    });
  };

  const saveAsNewest = async () => {
    if (!existing) return;
    const fresh = (await mutate(workflowKey(existing.id, emailAccountId))) as
      | GetWorkflowResponse
      | undefined;
    if (!fresh?.ok) {
      setBanner("failed");
      return;
    }
    setFrom(fresh.value.workflow.version);
    await save(fresh.value.workflow.version);
  };

  const trigger = draft.trigger;
  const setTrigger = (next: WorkflowTrigger) => update({ trigger: next });
  const zone =
    trigger.type === "schedule"
      ? trigger.time_zone
      : Intl.DateTimeFormat().resolvedOptions().timeZone;

  return (
    <div className="space-y-6 min-[821px]:max-w-2xl">
      {note === "fallback" && (
        <p className="rounded-lg border p-3 text-sm">
          <Trans>
            The AI couldn't be used, so your words are one "Write a text" step.
            Change it as you like.
          </Trans>
        </p>
      )}
      {note === "rule" && (
        <p className="rounded-lg border p-3 text-sm">
          <Trans>
            Made from an email rule. The rule itself stays as it is.
          </Trans>
        </p>
      )}

      {banner === "failed" && (
        <div
          role="alert"
          className="rounded-lg border border-destructive/50 p-3 text-sm"
        >
          <p>
            <Trans>Couldn't save. Everything you typed is still here.</Trans>
          </p>
          <Button className="mt-2 max-[820px]:min-h-11" onClick={() => save()}>
            <Trans>Try again</Trans>
          </Button>
        </div>
      )}
      {banner === "other" && (
        <p role="alert" className="rounded-lg border p-3 text-sm">
          {bannerText}
        </p>
      )}
      {showProblems && has("too_long") && (
        <p role="alert" className="text-destructive text-sm">
          <Trans>A text is longer than 2,000 characters</Trans>
        </p>
      )}
      {banner === "setting_up" && (
        <p role="alert" className="rounded-lg border p-3 text-sm">
          <Trans>
            Raven Elite is still setting up. Try again in a few minutes.
          </Trans>
        </p>
      )}
      {banner === "changed" && existing && (
        <div
          role="alert"
          className="rounded-lg border border-amber-500/50 p-3 text-sm"
        >
          <p>
            <Trans>Changed in another window</Trans>
          </p>
          <div className="mt-2 flex gap-2 max-[820px]:flex-col">
            <Button className="max-[820px]:min-h-11" onClick={saveAsNewest}>
              <Trans>Save mine as the newest</Trans>
            </Button>
            <Button asChild variant="outline" className="max-[820px]:min-h-11">
              <Link
                href={prefixPath(emailAccountId, `/workflows/${existing.id}`)}
              >
                <Trans>Show the other one</Trans>
              </Link>
            </Button>
          </div>
        </div>
      )}

      <div>
        <label htmlFor="wf-name" className="font-medium text-sm">
          <Trans>Name</Trans>
        </label>
        <Input
          id="wf-name"
          className="mt-1 max-[820px]:min-h-11"
          value={draft.name}
          aria-invalid={has("name")}
          onChange={(e) => update({ name: e.target.value })}
        />
        {has("name") && (
          <p className="mt-1 text-destructive text-sm">
            <Trans>Give it a name</Trans>
          </p>
        )}
      </div>

      <fieldset className="space-y-3">
        <legend className="font-medium text-sm">
          <Trans>When</Trans>
        </legend>
        <select
          aria-label={t`When`}
          className={SELECT}
          value={trigger.type}
          onChange={(e) => {
            const type = e.target.value;
            if (type === "hand") setTrigger({ type: "hand" });
            else if (type === "schedule")
              setTrigger({
                type: "schedule",
                days: [1],
                time: "08:00",
                time_zone: zone,
              });
            else setTrigger({ type: "new_item", match: {} });
          }}
        >
          <option value="hand">{t`By hand`}</option>
          <option value="schedule">{t`On days at a time`}</option>
          <option value="new_item">{t`When something new arrives`}</option>
        </select>

        {trigger.type === "schedule" && (
          <div className="space-y-2">
            <div
              className="flex flex-wrap gap-2"
              role="group"
              aria-label={t`Days`}
            >
              {WEEK.map((day) => {
                const on = trigger.days.includes(day);
                return (
                  <label
                    key={day}
                    className={`flex cursor-pointer items-center gap-1 rounded-md border px-3 py-2 text-sm max-[820px]:min-h-11 ${on ? "border-primary bg-accent" : ""}`}
                  >
                    <input
                      type="checkbox"
                      checked={on}
                      onChange={() =>
                        setTrigger({
                          ...trigger,
                          days: on
                            ? trigger.days.filter((d) => d !== day)
                            : [...trigger.days, day],
                        })
                      }
                    />
                    {weekdayName(i18n, day, "short")}
                  </label>
                );
              })}
            </div>
            <div className="flex items-center gap-2 text-sm">
              <label htmlFor="wf-time">
                <Trans>At</Trans>
              </label>
              <Input
                id="wf-time"
                type="time"
                className="w-32 max-[820px]:min-h-11"
                value={trigger.time}
                onChange={(e) =>
                  setTrigger({ ...trigger, time: e.target.value })
                }
              />
            </div>
            {(has("days") || has("time")) && (
              <p className="text-destructive text-sm">
                <Trans>Pick at least one day and a time</Trans>
              </p>
            )}
          </div>
        )}

        {trigger.type === "new_item" && (
          <NewItemFields
            trigger={trigger}
            options={options}
            onChange={setTrigger}
          />
        )}
      </fieldset>

      <section className="space-y-3">
        <h2 className="font-medium text-sm">
          <Trans>Steps</Trans>
        </h2>
        {has("steps") && (
          <p className="text-destructive text-sm">
            <Trans>Add at least one step</Trans>
          </p>
        )}
        <ol className="space-y-3">
          {draft.steps.map((step, index) => (
            <li key={step.id} className="space-y-2 rounded-lg border p-3">
              <div className="flex items-center gap-2">
                <span className="text-sm">{index + 1}.</span>
                {isKept(step.do) ? (
                  <span className="text-sm">
                    {i18n._(STEP_LABELS[step.do])}{" "}
                    <span className="text-muted-foreground">
                      <Trans>Not possible yet</Trans>
                    </span>
                  </span>
                ) : (
                  <select
                    aria-label={t`Step ${index + 1}: what to do`}
                    className={SELECT}
                    value={step.do}
                    onChange={(e) =>
                      changeKind(step, e.target.value as WorkflowStepKind)
                    }
                  >
                    {OFFERED_STEPS.map((kind) => (
                      <option key={kind} value={kind}>
                        {i18n._(STEP_LABELS[kind])}
                      </option>
                    ))}
                  </select>
                )}
                <div className="ml-auto flex gap-1">
                  <IconButton
                    label={t`Move step ${index + 1} up`}
                    disabled={index === 0}
                    onClick={() => move(index, -1)}
                  >
                    <ArrowUpIcon className="size-4" />
                  </IconButton>
                  <IconButton
                    label={t`Move step ${index + 1} down`}
                    disabled={index === draft.steps.length - 1}
                    onClick={() => move(index, 1)}
                  >
                    <ArrowDownIcon className="size-4" />
                  </IconButton>
                  {!isKept(step.do) && (
                    <IconButton
                      label={t`Remove step ${index + 1}`}
                      onClick={() =>
                        update({
                          steps: draft.steps.filter((s) => s.id !== step.id),
                        })
                      }
                    >
                      <XIcon className="size-4" />
                    </IconButton>
                  )}
                </div>
              </div>
              {isKept(step.do) ? (
                <p className="whitespace-pre-wrap text-sm">
                  {step.instruction}
                </p>
              ) : (
                <>
                  <Textarea
                    aria-label={t`Step ${index + 1}: in words`}
                    rows={2}
                    value={step.instruction}
                    aria-invalid={has("text", step.id)}
                    onChange={(e) =>
                      updateStep(step.id, { instruction: e.target.value })
                    }
                  />
                  {has("text", step.id) && (
                    <p className="text-destructive text-sm">
                      <Trans>Say what this step should do</Trans>
                    </p>
                  )}
                </>
              )}
              {has("from_new_item", step.id) && (
                <p className="text-destructive text-sm">
                  <Trans>
                    "sender" and "thread" only work when the workflow starts
                    with something new.
                  </Trans>
                </p>
              )}
              {needMailbox.includes(step.id) && (
                <p className="text-destructive text-sm">
                  <Trans>The mailbox it uses isn't linked any more</Trans>
                </p>
              )}
              {step.do === "find" && (
                <p className="text-muted-foreground text-xs">
                  <Trans>
                    Find looks at titles, names and labels. The text inside
                    files isn't read.
                  </Trans>
                </p>
              )}
              {(step.do === "send" || step.do === "forward") && (
                <SendFields
                  step={step}
                  options={options}
                  invalid={has("to", step.id)}
                  newItem={trigger.type === "new_item"}
                  onChange={(patch) => updateStep(step.id, patch)}
                />
              )}
              {step.do === "reply" && (
                <div>
                  <label className="text-sm" htmlFor={`reply-${step.id}`}>
                    <Trans>Who gets it?</Trans>
                  </label>
                  <select
                    id={`reply-${step.id}`}
                    className={`${SELECT} mt-1`}
                    value={step.to?.[0] ?? ""}
                    onChange={(e) =>
                      updateStep(step.id, {
                        to: e.target.value ? [e.target.value] : [],
                      })
                    }
                  >
                    <option value="">{t`Choose…`}</option>
                    {trigger.type === "new_item" && (
                      <>
                        <option value="sender">{t`The sender`}</option>
                        <option value="thread">{t`Everyone`}</option>
                      </>
                    )}
                  </select>
                  {trigger.type !== "new_item" && (
                    <p className="mt-1 text-muted-foreground text-xs">
                      <Trans>
                        A reply needs a workflow that starts with something new.
                      </Trans>
                    </p>
                  )}
                  {has("to", step.id) && (
                    <p className="text-destructive text-sm">
                      <Trans>Who gets it?</Trans>
                    </p>
                  )}
                </div>
              )}
            </li>
          ))}
        </ol>
        <select
          aria-label={t`Add a step`}
          className={SELECT}
          value=""
          onChange={(e) => {
            const kind = e.target.value as WorkflowStepKind;
            if (!kind) return;
            setDraft((d) => ({
              ...d,
              steps: [
                ...d.steps,
                {
                  id: newStepId(d),
                  do: kind,
                  instruction: "",
                  ...(isOutgoing(kind) ? { to: [] } : {}),
                  ...openMailbox(kind),
                },
              ],
            }));
          }}
        >
          <option value="">{t`Add a step…`}</option>
          {OFFERED_STEPS.map((kind) => (
            <option key={kind} value={kind}>
              {i18n._(STEP_LABELS[kind])}
            </option>
          ))}
        </select>
      </section>

      <div className="flex gap-2 max-[820px]:flex-col-reverse">
        <Button
          asChild
          variant="outline"
          size="lg"
          className="max-[820px]:min-h-11"
        >
          <Link
            href={
              existing
                ? prefixPath(emailAccountId, `/workflows/${existing.id}`)
                : listHref
            }
          >
            <Trans>Cancel</Trans>
          </Link>
        </Button>
        <Button
          size="lg"
          loading={busy}
          className="max-[820px]:min-h-11"
          onClick={() => save()}
        >
          <Trans>Save</Trans>
        </Button>
      </div>

      {asking && (
        <AllowSendingDialog
          workflow={asking}
          onDone={() => finish(asking.id)}
          onNotNow={() => finish(asking.id)}
        />
      )}
    </div>
  );

  function changeKind(step: DraftStep, kind: WorkflowStepKind) {
    const { to: _to, source, connection_id, ...rest } = step;
    updateStepFull(step.id, {
      ...rest,
      do: kind,
      ...(isOutgoing(kind)
        ? { to: kind === "reply" ? [] : (step.to ?? []) }
        : {}),
      ...(kind === "send" || kind === "forward"
        ? { source, connection_id }
        : {}),
    });
  }

  function openMailbox(kind: WorkflowStepKind) {
    const box = options?.mailboxes[0];
    return box && (kind === "send" || kind === "forward")
      ? { source: box.source, connection_id: box.connectionId }
      : {};
  }

  function updateStepFull(id: string, next: DraftStep) {
    setDraft((d) => ({
      ...d,
      steps: d.steps.map((s) => (s.id === id ? next : s)),
    }));
  }
}

const SELECT =
  "rounded-md border bg-background px-3 py-2 text-sm max-[820px]:min-h-11";

function IconButton({
  label,
  children,
  ...props
}: {
  label: string;
  children: React.ReactNode;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={label}
      className="max-[820px]:size-11"
      {...props}
    >
      {children}
    </Button>
  );
}

function SendFields({
  step,
  options,
  invalid,
  newItem,
  onChange,
}: {
  step: DraftStep;
  options: GetWorkflowOptionsResponse | undefined;
  invalid: boolean;
  newItem: boolean;
  onChange: (patch: Partial<DraftStep>) => void;
}) {
  const { t } = useLingui();
  const [text, setText] = useState((step.to ?? []).join(", "));
  const mailboxes = options?.mailboxes ?? [];
  return (
    <div className="space-y-2">
      <div>
        <label htmlFor={`to-${step.id}`} className="text-sm">
          <Trans>To</Trans>
        </label>
        <Input
          id={`to-${step.id}`}
          className="mt-1 max-[820px]:min-h-11"
          value={text}
          placeholder={t`Who gets it?`}
          aria-invalid={invalid}
          onChange={(e) => {
            setText(e.target.value);
            onChange({ to: parseRecipients(e.target.value) });
          }}
        />
        <p className="mt-1 text-muted-foreground text-xs">
          {newItem ? (
            <Trans>
              Addresses, "me", "sender" (who wrote the new item) or "thread"
              (everyone on it), separated by commas.
            </Trans>
          ) : (
            <Trans>Addresses or "me", separated by commas.</Trans>
          )}
        </p>
        {invalid && (
          <p className="text-destructive text-sm">
            <Trans>Who gets it?</Trans>
          </p>
        )}
      </div>
      {mailboxes.length > 1 && (
        <div>
          <label htmlFor={`from-${step.id}`} className="text-sm">
            <Trans>From</Trans>
          </label>
          <select
            id={`from-${step.id}`}
            className={`${SELECT} mt-1 block`}
            value={step.connection_id ?? ""}
            onChange={(e) => {
              const box = mailboxes.find(
                (m) => m.connectionId === e.target.value,
              );
              onChange(
                box
                  ? { source: box.source, connection_id: box.connectionId }
                  : { source: undefined, connection_id: undefined },
              );
            }}
          >
            {!mailboxes.some((m) => m.connectionId === step.connection_id) && (
              <option value="">{t`Choose a mailbox`}</option>
            )}
            {mailboxes.map((m) => (
              <option key={m.connectionId} value={m.connectionId}>
                {m.email}
              </option>
            ))}
          </select>
        </div>
      )}
    </div>
  );
}

function NewItemFields({
  trigger,
  options,
  onChange,
}: {
  trigger: Extract<WorkflowTrigger, { type: "new_item" }>;
  options: GetWorkflowOptionsResponse | undefined;
  onChange: (next: WorkflowTrigger) => void;
}) {
  const { t } = useLingui();
  const { match } = trigger;
  const set = (patch: typeof match) =>
    onChange({ type: "new_item", match: { ...match, ...patch } });
  const toggle = (list: string[] | undefined, value: string) =>
    list?.includes(value)
      ? list.filter((v) => v !== value)
      : [...(list ?? []), value];
  return (
    <div className="space-y-3">
      <div>
        <label htmlFor="wf-from" className="text-sm">
          <Trans>From</Trans>
        </label>
        <Input
          id="wf-from"
          className="mt-1 max-[820px]:min-h-11"
          defaultValue={(match.people ?? []).join(", ")}
          onChange={(e) => set({ people: parseRecipients(e.target.value) })}
        />
      </div>
      <div>
        <label htmlFor="wf-words" className="text-sm">
          <Trans>Words (all of them)</Trans>
        </label>
        <Input
          id="wf-words"
          className="mt-1 max-[820px]:min-h-11"
          defaultValue={(match.words ?? []).join(", ")}
          placeholder={t`In the title, names and labels`}
          onChange={(e) => set({ words: parseRecipients(e.target.value) })}
        />
      </div>
      {(options?.sources.length ?? 0) > 0 && (
        <CheckList
          legend={t`App`}
          items={(options?.sources ?? []).map((s) => ({ id: s, label: s }))}
          selected={match.sources ?? []}
          onToggle={(id) => set({ sources: toggle(match.sources, id) })}
        />
      )}
      {(options?.tags.length ?? 0) > 0 && (
        <CheckList
          legend={t`Tag`}
          items={(options?.tags ?? []).map((tag) => ({
            id: tag.id,
            label: tag.name,
          }))}
          selected={match.tags ?? []}
          onToggle={(id) => set({ tags: toggle(match.tags, id) })}
        />
      )}
    </div>
  );
}

function CheckList({
  legend,
  items,
  selected,
  onToggle,
}: {
  legend: string;
  items: { id: string; label: string }[];
  selected: string[];
  onToggle: (id: string) => void;
}) {
  return (
    <fieldset>
      <legend className="text-sm">{legend}</legend>
      <div className="mt-1 flex flex-wrap gap-2">
        {items.map((item) => (
          <label
            key={item.id}
            className="flex items-center gap-1 rounded-md border px-3 py-2 text-sm max-[820px]:min-h-11"
          >
            <input
              type="checkbox"
              checked={selected.includes(item.id)}
              onChange={() => onToggle(item.id)}
            />
            {item.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
