"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { useAction } from "next-safe-action/hooks";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toastError } from "@/components/Toast";
import {
  linkImapMailboxAction,
  reconnectImapMailboxAction,
} from "@/utils/actions/imap";
import type { LinkImapMailboxBody } from "@/utils/actions/imap.validation";

type Failure =
  | "server_not_reached"
  | "password_refused"
  | "imap_disabled"
  | "sending_refused"
  | "throttled"
  | "settings_needed";

type Endpoint = { host: string; port: string; security: "tls" | "starttls" };

/**
 * Links a mailbox by address and password. The server settings stay closed
 * until they are needed. With `reconnect`, only the password is asked again.
 */
export function ImapLinkDialog({
  open,
  onOpenChange,
  reconnect,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  reconnect?: { emailAccountId: string; email: string };
}) {
  const { t } = useLingui();
  const router = useRouter();
  const [email, setEmail] = useState(reconnect?.email ?? "");
  const [password, setPassword] = useState("");
  const [showServers, setShowServers] = useState(false);
  const [imap, setImap] = useState<Endpoint>({
    host: "",
    port: "993",
    security: "tls",
  });
  const [smtp, setSmtp] = useState<Endpoint>({
    host: "",
    port: "465",
    security: "tls",
  });
  const [failure, setFailure] = useState<Failure | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const link = useAction(linkImapMailboxAction);
  const again = useAction(reconnectImapMailboxAction);
  const busy = link.isExecuting || again.isExecuting;

  const onResult = (
    data:
      | { ok: true; emailAccountId: string }
      | { ok: false; failed: Failure; note?: string | null }
      | undefined,
  ) => {
    if (!data) return;
    if (data.ok) {
      setPassword("");
      onOpenChange(false);
      router.push(`/${data.emailAccountId}/automation`);
      router.refresh();
      return;
    }
    setFailure(data.failed);
    setNote("note" in data ? (data.note ?? null) : null);
    if (data.failed === "settings_needed") setShowServers(true);
  };

  const submit = async () => {
    setFailure(null);
    const servers: LinkImapMailboxBody["servers"] =
      showServers && imap.host && smtp.host
        ? {
            imap: { ...imap, port: Number(imap.port) },
            smtp: { ...smtp, port: Number(smtp.port) },
          }
        : undefined;
    const result = reconnect
      ? await again.executeAsync({
          emailAccountId: reconnect.emailAccountId,
          password,
          servers,
        })
      : await link.executeAsync({ email, password, servers });
    if (result?.serverError || result?.validationErrors) {
      toastError({
        title: t`Could not connect this mailbox`,
        description: result.serverError ?? t`Check the address and password.`,
      });
      return;
    }
    onResult(result?.data as Parameters<typeof onResult>[0]);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {reconnect ? (
              <Trans>Reconnect your mailbox</Trans>
            ) : (
              <Trans>Another email provider</Trans>
            )}
          </DialogTitle>
          <DialogDescription>
            {reconnect ? (
              <Trans>Enter the password for {reconnect.email} again.</Trans>
            ) : (
              <Trans>Enter your email address and password.</Trans>
            )}
          </DialogDescription>
        </DialogHeader>
        <form
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          {reconnect ? null : (
            <div className="space-y-2">
              <Label htmlFor="imap-email">
                <Trans>Email address</Trans>
              </Label>
              <Input
                id="imap-email"
                type="email"
                autoComplete="email"
                value={email}
                onChange={(event) => setEmail(event.target.value)}
                required
              />
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="imap-password">
              <Trans>Password</Trans>
            </Label>
            <Input
              id="imap-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              required
            />
          </div>
          {failure ? (
            <p className="text-sm text-destructive" role="alert">
              {failureText(failure, t)}
            </p>
          ) : null}
          {note ? (
            <p className="text-sm text-muted-foreground">{noteText(note, t)}</p>
          ) : null}
          {showServers ? (
            <div className="space-y-3">
              <ServerFields
                label={t`IMAP server`}
                value={imap}
                onChange={setImap}
              />
              <ServerFields
                label={t`SMTP server`}
                value={smtp}
                onChange={setSmtp}
              />
            </div>
          ) : (
            <button
              type="button"
              className="text-sm text-muted-foreground underline"
              onClick={() => setShowServers(true)}
            >
              <Trans>Server settings</Trans>
            </button>
          )}
          <DialogFooter>
            <Button
              type="submit"
              loading={busy}
              disabled={busy || !password || (!reconnect && !email)}
            >
              {reconnect ? <Trans>Reconnect</Trans> : <Trans>Connect</Trans>}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ServerFields({
  label,
  value,
  onChange,
}: {
  label: string;
  value: Endpoint;
  onChange: (value: Endpoint) => void;
}) {
  return (
    <fieldset className="grid grid-cols-[1fr_5rem_6rem] items-end gap-2">
      <div className="space-y-1">
        <Label>{label}</Label>
        <Input
          aria-label={label}
          value={value.host}
          onChange={(event) => onChange({ ...value, host: event.target.value })}
        />
      </div>
      <Input
        aria-label={`${label} port`}
        inputMode="numeric"
        value={value.port}
        onChange={(event) => onChange({ ...value, port: event.target.value })}
      />
      <select
        aria-label={`${label} security`}
        className="h-9 rounded-md border bg-background px-2 text-sm"
        value={value.security}
        onChange={(event) =>
          onChange({
            ...value,
            security: event.target.value as Endpoint["security"],
          })
        }
      >
        <option value="tls">TLS</option>
        <option value="starttls">STARTTLS</option>
      </select>
    </fieldset>
  );
}

function failureText(failure: Failure, t: ReturnType<typeof useLingui>["t"]) {
  switch (failure) {
    case "server_not_reached":
      return t`The mail server could not be reached.`;
    case "password_refused":
      return t`The mail server refused this password.`;
    case "imap_disabled":
      return t`IMAP is switched off for this mailbox. Turn it on in your mail settings.`;
    case "sending_refused":
      return t`The mail server refused to send mail with this password.`;
    case "throttled":
      return t`The mail server asked us to slow down. Try again in a few minutes.`;
    default:
      return t`Enter the server settings for this mailbox.`;
  }
}

function noteText(note: string, t: ReturnType<typeof useLingui>["t"]) {
  return note === "authorization_code"
    ? t`This provider needs an authorization code instead of your login password.`
    : t`This provider needs an app password instead of your login password.`;
}
