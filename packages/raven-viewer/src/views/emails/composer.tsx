import { useEffect, useRef, useState } from "react";
import { callData, newMutationId } from "../../api";
import { Button, Notice } from "../../ui";
import { sendTwoCall, type SendOutcome } from "../../send";
import { useViewer } from "../../state";
import type { ComposeSeed } from "./compose-seed";
import { forgetDraft, hasContent, keepDraft } from "./draft-store";

type Phase =
  | { name: "editing" }
  | { name: "saving" }
  | { name: "saved" }
  | { name: "sending" }
  | { name: "sent"; again?: boolean }
  | { name: "failed"; message: string }
  | { name: "unclear"; confirmationId: string | null };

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
  const [fields, setFields] = useState(seed);
  const [phase, setPhase] = useState<Phase>({ name: "editing" });
  const attempt = useRef<{ mutationId: string; signature: string } | null>(
    null,
  );
  const saved = useRef(JSON.stringify(contentOf(seed)));
  const canSend = permissions.send;
  const locked = phase.name === "sending" || phase.name === "unclear";

  const valid = Boolean(
    fields.to.trim() && fields.subject.trim() && fields.body.trim(),
  );

  const update = (patch: Partial<ComposeSeed>) => {
    const next = { ...fields, ...patch };
    setFields(next);
    keepDraft(next);
    if (phase.name === "saved") setPhase({ name: "editing" });
  };

  const save = async (current: ComposeSeed) => {
    const signature = JSON.stringify(contentOf(current));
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
    saved.current = signature;
    const next = { ...current, draftId: result.draftId };
    setFields((previous) => ({ ...previous, draftId: result.draftId }));
    keepDraft(next);
    return next;
  };

  // The draft is saved in the mailbox shortly after the person stops typing.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on content changes only
  useEffect(() => {
    if (!valid || !permissions.write || phase.name !== "editing") return;
    if (saved.current === JSON.stringify(contentOf(fields))) return;
    const timer = setTimeout(() => {
      save(fields).catch(() => undefined);
    }, AUTOSAVE_MS);
    return () => clearTimeout(timer);
  }, [fields.to, fields.cc, fields.subject, fields.body, valid, phase.name]);

  const saveNow = async () => {
    setPhase({ name: "saving" });
    try {
      await save(fields);
      setPhase({ name: "saved" });
    } catch (error) {
      setPhase({ name: "failed", message: messageOf(error) });
    }
  };

  const finish = (outcome: SendOutcome) => {
    if (outcome.phase === "sent") {
      forgetDraft();
      setPhase({ name: "sent", again: outcome.alreadySent });
      onSent();
    } else if (outcome.phase === "failed")
      setPhase({ name: "failed", message: outcome.message });
    else setPhase({ name: "unclear", confirmationId: outcome.confirmationId });
  };

  const press = async () => {
    if (!canSend) return saveNow();
    if (!valid) return;
    setPhase({ name: "sending" });
    let current = fields;
    if (
      current.draftId &&
      saved.current !== JSON.stringify(contentOf(current))
    ) {
      try {
        current = await save(current);
      } catch (error) {
        setPhase({ name: "failed", message: messageOf(error) });
        return;
      }
    }
    const signature = JSON.stringify(contentOf(current));
    if (!attempt.current || attempt.current.signature !== signature)
      attempt.current = { mutationId: newMutationId(), signature };
    finish(
      await sendTwoCall(host, {
        emailAccountId: current.emailAccountId,
        to: current.to,
        cc: current.cc || undefined,
        subject: current.subject,
        body: current.body,
        replyToMessageId: current.replyToMessageId,
        draftId: current.draftId,
        mutationId: attempt.current.mutationId,
      }),
    );
  };

  const checkAgain = async () => {
    if (phase.name !== "unclear" || !attempt.current) return;
    const confirmationId = phase.confirmationId;
    setPhase({ name: "sending" });
    finish(
      await sendTwoCall(
        host,
        {
          emailAccountId: fields.emailAccountId,
          to: fields.to,
          cc: fields.cc || undefined,
          subject: fields.subject,
          body: fields.body,
          replyToMessageId: fields.replyToMessageId,
          draftId: fields.draftId,
          mutationId: attempt.current.mutationId,
        },
        { confirmationId },
      ),
    );
  };

  const discard = () => {
    forgetDraft();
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
        <Button kind="quiet" onClick={hasContent(fields) ? onClose : discard}>
          {t("back")}
        </Button>
        <Button kind="quiet" onClick={discard} disabled={locked}>
          {t("discard")}
        </Button>
      </div>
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

      {!canSend ? <p className="muted">{t("noSendRight")}</p> : null}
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
            action={
              <Button onClick={() => checkAgain()}>{t("checkAgain")}</Button>
            }
          >
            {t("sendUnclear")}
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
          <Button onClick={() => saveNow()} disabled={!valid || locked}>
            {t("saveDraft")}
          </Button>
        ) : null}
      </div>
    </form>
  );
}

function contentOf(seed: ComposeSeed) {
  return [seed.to, seed.cc, seed.subject, seed.body, seed.replyToMessageId];
}

function messageOf(error: unknown) {
  return error instanceof Error ? error.message : "Failed";
}
