import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { callData, newMutationId } from "../../api";
import { sendTwoCall, type SendOutcome } from "../../send";
import { useViewer } from "../../state";
import { Button, Notice } from "../../ui";
import type { ComposeSeed } from "./compose-seed";
import {
  claimAttempt,
  finishDraft,
  followDrafts,
  keepDraft,
  loadAttempt,
  loadFinished,
  loadKeptDraft,
  reopenDraft,
  removeMailboxDraft,
  settleAttempt,
  updateAttempt,
  type SendAttempt,
} from "./draft-store";

type Phase =
  | { name: "editing" }
  | { name: "saving" }
  | { name: "saved" }
  | { name: "sending" }
  | { name: "sent"; again?: boolean }
  | { name: "failed"; message: string }
  | { name: "unclear"; confirmationId: string | null; message?: string };

const AUTOSAVE_MS = 1500;

export function Composer({
  seed,
  from,
  onClose,
  onSent,
}: {
  seed: ComposeSeed;
  /** The address of the mailbox the mail leaves from. */
  from?: string;
  onClose: () => void;
  onSent: () => void;
}) {
  const { host, t, permissions } = useViewer();
  const start = useRef<{ attempt: SendAttempt | null; fields: ComposeSeed }>(
    null as never,
  );
  if (!start.current) {
    // A draft of this key that ended before starts clean; one still kept or
    // still being sent carries on from what it holds.
    reopenDraft(seed.key);
    const left = loadAttempt(seed.key);
    start.current = {
      attempt: left,
      fields: left
        ? { ...seed, ...left.mail }
        : (loadKeptDraft(seed.key) ?? seed),
    };
  }
  const left = useRef(start.current.attempt);
  const [fields, setFields] = useState(start.current.fields);
  // An attempt that is still stored is not settled: it is checked, not repeated.
  const [phase, setPhase] = useState<Phase>(
    left.current
      ? {
          name: "unclear",
          confirmationId: left.current.confirmationId,
          message: left.current.message,
        }
      : { name: "editing" },
  );
  const latest = useRef(start.current.fields);
  const attempt = useRef<SendAttempt | null>(left.current);
  const saved = useRef(signatureOf(start.current.fields));
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const finished = useRef(false);
  const canSend = permissions.send;
  const locked =
    phase.name === "sending" ||
    phase.name === "unclear" ||
    phase.name === "sent";

  const valid = Boolean(
    fields.to.trim() && fields.subject.trim() && fields.body.trim(),
  );

  const update = (patch: Partial<ComposeSeed>) => {
    latest.current = { ...latest.current, ...patch };
    setFields(latest.current);
    keepDraft(latest.current);
    if (phase.name === "saved") setPhase({ name: "editing" });
  };

  // Saves run one after the other, each with the newest text and the draft
  // the one before it made, so no second mailbox draft appears and a send
  // never overtakes a save.
  const save = () => {
    const run = queue.current.then(async () => {
      if (finished.current) return;
      const current = latest.current;
      const result = await callData<{ draftId: string }>(
        host,
        "save_mail_draft",
        {
          emailAccountId: current.emailAccountId,
          to: current.to,
          cc: current.cc || undefined,
          subject: current.subject,
          body: current.body,
          replyToMessageId: current.replyToMessageId,
          draftId: current.draftId,
        },
      );
      // A draft made while Discard ran is still known, so Discard removes it;
      // one that another view discarded meanwhile is removed here.
      latest.current = { ...latest.current, draftId: result.draftId };
      if (!finished.current && loadFinished(seed.key) === "discarded")
        await removeMailboxDraft(host, latest.current);
      if (finished.current) return;
      saved.current = signatureOf(current);
      setFields(latest.current);
      keepDraft(latest.current);
    });
    queue.current = run.catch(() => undefined);
    return run;
  };

  // Another view of the same draft can send, discard, save or change it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: follows storage for the life of this view
  useEffect(
    () =>
      followDrafts(() => {
        if (finished.current) return;
        const how = loadFinished(seed.key);
        if (how === "discarded") {
          finished.current = true;
          onClose();
          return;
        }
        if (how === "sent") {
          finished.current = true;
          attempt.current = null;
          setPhase({ name: "sent" });
          onSent();
          return;
        }
        const stored = loadAttempt(seed.key);
        attempt.current = stored;
        setPhase((current) => {
          if (current.name === "sending" || current.name === "saving")
            return current;
          if (stored?.unclear)
            return {
              name: "unclear",
              confirmationId: stored.confirmationId,
              message: stored.message,
            };
          return current.name === "unclear" ? { name: "editing" } : current;
        });
        const kept = loadKeptDraft(seed.key);
        if (!kept) return;
        const untouched = saved.current === signatureOf(latest.current);
        const next = {
          ...(untouched && signatureOf(kept) !== saved.current ? kept : {}),
          draftId: latest.current.draftId ?? kept.draftId,
        };
        if (untouched && signatureOf(kept) !== saved.current)
          saved.current = signatureOf(kept);
        if (JSON.stringify(next) === "{}") return;
        latest.current = { ...latest.current, ...next };
        setFields(latest.current);
      }),
    [],
  );

  // The draft is saved in the mailbox shortly after the person stops typing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on content changes only
  useEffect(() => {
    if (!valid || !permissions.write || phase.name !== "editing") return;
    if (saved.current === signatureOf(fields)) return;
    const timer = setTimeout(() => {
      save().catch(() => undefined);
    }, AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [fields.to, fields.cc, fields.subject, fields.body, valid, phase.name]);

  const saveNow = async () => {
    setPhase({ name: "saving" });
    try {
      await save();
      setPhase({ name: "saved" });
    } catch (error) {
      setPhase({ name: "failed", message: messageOf(error) });
    }
  };

  const finish = (outcome: SendOutcome, made: SendAttempt) => {
    if (outcome.phase === "sent") {
      finished.current = true;
      attempt.current = null;
      finishDraft(seed.key, "sent");
      setPhase({ name: "sent", again: outcome.alreadySent });
      onSent();
    } else if (
      outcome.phase === "failed" &&
      loadFinished(seed.key) === "sent"
    ) {
      // Another view's send of the same mail went out; this call was only a repeat.
      finished.current = true;
      attempt.current = null;
      setPhase({ name: "sent", again: true });
      onSent();
    } else if (outcome.phase === "failed") {
      // The server says nothing was sent, so the next press is a new send.
      attempt.current = null;
      settleAttempt(seed.key, made.mutationId);
      setPhase({ name: "failed", message: outcome.message });
    } else {
      const next = {
        unclear: true,
        confirmationId: outcome.confirmationId,
        message: outcome.message,
      };
      attempt.current = { ...made, ...next };
      updateAttempt(seed.key, made, next);
      setPhase({
        name: "unclear",
        confirmationId: outcome.confirmationId,
        message: outcome.message,
      });
    }
  };

  const payloadOf = (current: SendAttempt["mail"], mutationId: string) => ({
    emailAccountId: current.emailAccountId,
    to: current.to,
    cc: current.cc || undefined,
    subject: current.subject,
    body: current.body,
    replyToMessageId: current.replyToMessageId,
    draftId: current.draftId,
    mutationId,
  });

  const press = async () => {
    if (!canSend) return saveNow();
    if (!valid) return;
    setPhase({ name: "sending" });
    try {
      // A save that is still running finishes first, so the send knows its draft.
      await queue.current;
      if (
        latest.current.draftId &&
        saved.current !== signatureOf(latest.current)
      )
        await save();
    } catch (error) {
      setPhase({ name: "failed", message: messageOf(error) });
      return;
    }
    if (loadFinished(seed.key) === "sent") {
      finished.current = true;
      setPhase({ name: "sent", again: true });
      onSent();
      return;
    }
    const current = latest.current;
    const signature = signatureOf(current);
    const made = claimAttempt(seed.key, () => ({
      mutationId: newMutationId(),
      signature,
      mail: mailOf(current),
      confirmationId: null,
      unclear: false,
    }));
    attempt.current = made;
    if (made.unclear || made.signature !== signature) {
      // Another view's send of this mail is not settled: it is checked, not repeated.
      setPhase({
        name: "unclear",
        confirmationId: made.confirmationId,
        message: made.message,
      });
      return;
    }
    finish(await sendTwoCall(host, payloadOf(current, made.mutationId)), made);
  };

  const checkAgain = async () => {
    if (phase.name !== "unclear" || !attempt.current) return;
    const confirmationId = phase.confirmationId;
    const made = attempt.current;
    setPhase({ name: "sending" });
    finish(
      await sendTwoCall(host, payloadOf(made.mail, made.mutationId), {
        confirmationId,
      }),
      made,
    );
  };

  const discard = async () => {
    finished.current = true;
    finishDraft(seed.key, "discarded");
    onClose();
    // The mailbox copy the viewer saved goes too, after any save still running.
    await queue.current;
    await removeMailboxDraft(host, latest.current);
  };

  return (
    <form
      className="composer"
      aria-label={t("newMail")}
      onSubmit={(event) => event.preventDefault()}
    >
      <div className="composer-bar">
        <Button kind="quiet" onClick={onClose}>
          {t("back")}
        </Button>
        <Button kind="quiet" onClick={discard} disabled={locked}>
          {t("discard")}
        </Button>
      </div>
      {fields.note ? <Notice>{t(fields.note)}</Notice> : null}
      {(from ?? fields.from) ? (
        <p className="field-from">
          <span>{t("fromMailbox")}</span> <strong>{from ?? fields.from}</strong>
        </p>
      ) : null}
      <label className="field">
        <span>{t("to")}</span>
        <input
          type="text"
          inputMode="email"
          autoComplete="off"
          value={fields.to}
          disabled={locked}
          enterKeyHint="next"
          onKeyDown={nextOnEnter}
          onChange={(event) => update({ to: event.target.value })}
        />
      </label>
      <label className="field">
        <span>{t("cc")}</span>
        <input
          type="text"
          inputMode="email"
          autoComplete="off"
          value={fields.cc}
          disabled={locked}
          enterKeyHint="next"
          onKeyDown={nextOnEnter}
          onChange={(event) => update({ cc: event.target.value })}
        />
      </label>
      <label className="field">
        <span>{t("subject")}</span>
        <input
          type="text"
          value={fields.subject}
          disabled={locked}
          enterKeyHint="next"
          onKeyDown={nextOnEnter}
          onChange={(event) => update({ subject: event.target.value })}
        />
      </label>
      <label className="field field-body">
        <span>{t("message")}</span>
        <textarea
          rows={8}
          value={fields.body}
          disabled={locked}
          onChange={(event) => update({ body: event.target.value })}
        />
      </label>

      {canSend ? null : <p className="muted">{t("noSendRight")}</p>}
      <div aria-live="polite">
        {phase.name === "sending" ? <Notice>{t("sending")}</Notice> : null}
        {phase.name === "sent" ? (
          <Notice>{phase.again ? t("alreadySent") : t("sent")}</Notice>
        ) : null}
        {phase.name === "saved" ? <Notice>{t("draftSaved")}</Notice> : null}
        {phase.name === "failed" ? (
          <Notice tone="danger">{t("sendFailed")}</Notice>
        ) : null}
        {phase.name === "unclear" ? (
          <Notice
            tone="danger"
            action={<Button onClick={checkAgain}>{t("checkAgain")}</Button>}
          >
            {phase.message ?? t("sendUnclear")}
          </Notice>
        ) : null}
      </div>
      <div className="composer-actions">
        {phase.name === "sent" ? (
          <Button kind="primary" onClick={onClose}>
            {t("done")}
          </Button>
        ) : (
          <Button
            kind="primary"
            onClick={press}
            disabled={
              locked ||
              phase.name === "saving" ||
              (canSend ? !valid : !valid || !permissions.write)
            }
          >
            {canSend ? t("send") : t("saveDraft")}
          </Button>
        )}
        {canSend && permissions.write && phase.name !== "sent" ? (
          <Button onClick={saveNow} disabled={!valid || locked}>
            {t("saveDraft")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

/** Enter in a one-line field moves on; only the Send button sends. */
function nextOnEnter(event: KeyboardEvent<HTMLInputElement>) {
  if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
  event.preventDefault();
  const fields = Array.from(
    event.currentTarget.form?.querySelectorAll<HTMLElement>(
      "input, textarea",
    ) ?? [],
  ).filter((field) => !(field as HTMLInputElement).disabled);
  fields[fields.indexOf(event.currentTarget) + 1]?.focus();
}

function mailOf(seed: ComposeSeed): SendAttempt["mail"] {
  return {
    emailAccountId: seed.emailAccountId,
    to: seed.to,
    cc: seed.cc,
    subject: seed.subject,
    body: seed.body,
    replyToMessageId: seed.replyToMessageId,
    draftId: seed.draftId,
  };
}

function signatureOf(seed: ComposeSeed) {
  return JSON.stringify([
    seed.to,
    seed.cc,
    seed.subject,
    seed.body,
    seed.replyToMessageId,
  ]);
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : "Failed";
}
