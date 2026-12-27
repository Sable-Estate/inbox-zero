import { useEffect, useRef, useState } from "react";
import { callData, newMutationId } from "../../api";
import { sendTwoCall, type SendOutcome } from "../../send";
import { useViewer } from "../../state";
import { Button, Notice } from "../../ui";
import type { ComposeSeed } from "./compose-seed";
import {
  forgetAttempt,
  forgetDraft,
  keepAttempt,
  keepDraft,
  loadAttempt,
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
  onClose,
  onSent,
}: {
  seed: ComposeSeed;
  onClose: () => void;
  onSent: () => void;
}) {
  const { host, t, permissions } = useViewer();
  const left = useRef(loadAttempt(seed.key));
  const [fields, setFields] = useState(seed);
  const [phase, setPhase] = useState<Phase>(
    left.current?.unclear
      ? {
          name: "unclear",
          confirmationId: left.current.confirmationId,
          message: left.current.message,
        }
      : { name: "editing" },
  );
  const latest = useRef(seed);
  const attempt = useRef<SendAttempt | null>(left.current);
  const saved = useRef(signatureOf(seed));
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const finished = useRef(false);
  const canSend = permissions.send;
  const locked = phase.name === "sending" || phase.name === "unclear";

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
      if (finished.current) return;
      saved.current = signatureOf(current);
      latest.current = { ...latest.current, draftId: result.draftId };
      setFields(latest.current);
      keepDraft(latest.current);
    });
    queue.current = run.catch(() => undefined);
    return run;
  };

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

  const remember = (next: Partial<SendAttempt>) => {
    if (!attempt.current) return;
    attempt.current = { ...attempt.current, ...next };
    keepAttempt(seed.key, attempt.current);
  };

  const finish = (outcome: SendOutcome) => {
    if (outcome.phase === "sent") {
      finished.current = true;
      forgetDraft(seed.key);
      setPhase({ name: "sent", again: outcome.alreadySent });
      onSent();
    } else if (outcome.phase === "failed") {
      // The server says nothing was sent, so the next press is a new send.
      attempt.current = null;
      forgetAttempt(seed.key);
      setPhase({ name: "failed", message: outcome.message });
    } else {
      remember({
        unclear: true,
        confirmationId: outcome.confirmationId,
        message: outcome.message,
      });
      setPhase({
        name: "unclear",
        confirmationId: outcome.confirmationId,
        message: outcome.message,
      });
    }
  };

  const payloadOf = (current: ComposeSeed, mutationId: string) => ({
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
    const current = latest.current;
    const signature = signatureOf(current);
    if (!attempt.current || attempt.current.signature !== signature)
      attempt.current = {
        mutationId: newMutationId(),
        signature,
        confirmationId: null,
        unclear: false,
      };
    keepAttempt(seed.key, attempt.current);
    finish(
      await sendTwoCall(host, payloadOf(current, attempt.current.mutationId)),
    );
  };

  const checkAgain = async () => {
    if (phase.name !== "unclear" || !attempt.current) return;
    const confirmationId = phase.confirmationId;
    setPhase({ name: "sending" });
    finish(
      await sendTwoCall(
        host,
        payloadOf(latest.current, attempt.current.mutationId),
        { confirmationId },
      ),
    );
  };

  const discard = () => {
    finished.current = true;
    forgetDraft(seed.key);
    onClose();
  };

  return (
    <form
      className="composer"
      aria-label={t("newMail")}
      onSubmit={(event) => {
        event.preventDefault();
        press();
      }}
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
      <label className="field">
        <span>{t("to")}</span>
        <input
          type="text"
          inputMode="email"
          autoComplete="off"
          value={fields.to}
          disabled={locked}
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
          onChange={(event) => update({ cc: event.target.value })}
        />
      </label>
      <label className="field">
        <span>{t("subject")}</span>
        <input
          type="text"
          value={fields.subject}
          disabled={locked}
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
            type="submit"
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
