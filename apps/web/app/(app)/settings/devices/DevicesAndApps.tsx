"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState } from "react";
import type { ReactNode } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { LoadingContent } from "@/components/LoadingContent";
import { toastError, toastSuccess } from "@/components/Toast";
import { Button } from "@/components/ui/button";
import type { DevicesResponse } from "@/app/api/user/devices/route";
import { DevicesHistory } from "@/app/(app)/settings/devices/DevicesHistory";
import { disconnectConnection } from "@/app/(app)/settings/devices/disconnect-connection";
import {
  getAccessKeyText,
  getCurrentDeviceDetail,
  getDeviceLabel,
  getDisconnectFailedText,
  getSignedInText,
} from "@/app/(app)/settings/devices/device-text";
import { useDeleteEmailAccount } from "@/hooks/useDeleteEmailAccount";
import { useDevices } from "@/hooks/useDevices";
import {
  deactivateApiKeyAction,
  reactivateApiKeyAction,
  revokeMcpConnectionAction,
} from "@/utils/actions/api-key";
import {
  signOutDeviceAction,
  signOutOtherDevicesAction,
} from "@/utils/actions/devices";
import type { ConnectionRow } from "@/utils/devices/overview";
import { BRAND_NAME } from "@/utils/branding";
import { UNEXPECTED_ACTION_ERROR_MESSAGE } from "@/utils/error";

type ActionResult =
  | { serverError?: unknown; validationErrors?: unknown }
  | undefined;

const ROW_CLASS =
  "flex items-center justify-between gap-3 py-3 max-[820px]:flex-col max-[820px]:items-stretch";
const BUTTON_CLASS = "max-[820px]:h-11 max-[820px]:w-full";

export function DevicesAndApps() {
  const { data, isLoading, error, mutate } = useDevices();

  return (
    <LoadingContent loading={isLoading} error={error}>
      {data && <Lists data={data} refresh={() => mutate()} />}
    </LoadingContent>
  );
}

function Lists({
  data,
  refresh,
}: {
  data: DevicesResponse;
  refresh: () => Promise<unknown>;
}) {
  const { t, i18n } = useLingui();
  const _router = useRouter();
  const rootRef = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState("");

  const hide = (key: string) => setHidden((keys) => new Set(keys).add(key));
  const show = (key: string) =>
    setHidden((keys) => {
      const next = new Set(keys);
      next.delete(key);
      return next;
    });

  // One click: the row goes at once, comes back with one sentence if it fails.
  async function remove({
    key,
    run,
    failed,
    done,
    undo,
    link,
  }: {
    key: string;
    run: () => Promise<boolean>;
    failed: string;
    done: string;
    undo?: { onUndo: () => Promise<UndoOutcome> };
    link?: string;
  }) {
    moveFocusToNeighbour(rootRef.current, key);
    hide(key);
    const ok = await run();
    if (!ok) {
      show(key);
      setMessage(failed);
      toastError({ description: failed });
      return;
    }
    setMessage(done);
    // Stays hidden: a removed row never comes back, even from stale data.
    await refresh();
    toastSuccess({
      description: done,
      action: undo
        ? {
            label: t`Undo`,
            onClick: async () => {
              const outcome = await undo.onUndo();
              if (outcome.ok) {
                show(key);
                await refresh();
                setMessage(t`Connected again`);
              } else {
                // A refusal that can't change on a retry shows its own reason.
                toastError({
                  description:
                    outcome.reason ?? t`Couldn't undo that. Try again.`,
                });
              }
            },
          }
        : link
          ? {
              label: t`Connect again`,
              onClick: () => window.location.assign(link),
            }
          : undefined,
    });
  }

  const others = data.devices.filter((device) => !device.isCurrent);
  const visible = <T extends { key: string }>(rows: T[]) =>
    rows.filter((row) => !hidden.has(row.key));

  const devices = visible(
    data.devices.map((device) => ({ ...device, key: `device:${device.id}` })),
  );
  const aiApps = visible(
    data.aiApps.map((app) => ({ ...app, key: `app:${app.id}` })),
  );
  const accessKeys = visible(
    data.accessKeys.map((key) => ({ ...key, key: `key:${key.id}` })),
  );
  const connections = visible(
    data.connections.map((row) => ({
      ...row,
      key: `conn:${row.kind}:${row.id}`,
    })),
  );
  const statusText = (status: ConnectionRow["status"]) => {
    if (status === "connected") return t`Connected`;
    if (status === "paused") return t`Paused`;
    return t`Needs to be linked again`;
  };
  const mailboxCount = data.connections.filter(
    (row) => row.kind === "mailbox",
  ).length;
  const mailboxName = (emailAccountId: string) =>
    data.connections.find((row) => row.emailAccountId === emailAccountId)
      ?.mailboxEmail ?? "";

  return (
    <div ref={rootRef} className="space-y-10">
      <p role="status" aria-live="polite" className="sr-only">
        {message}
      </p>

      <Section title={t`Where you are signed in`}>
        {devices.length === 0 ? (
          <EmptyLine>
            <Trans>You are not signed in anywhere.</Trans>
          </EmptyLine>
        ) : (
          <List>
            {devices.map((device) => (
              <Row key={device.key} rowKey={device.key}>
                <RowText
                  title={
                    device.isCurrent
                      ? t`This device`
                      : getDeviceLabel(i18n, device.device)
                  }
                  detail={
                    device.isCurrent
                      ? getCurrentDeviceDetail(i18n, device.device)
                      : getSignedInText(i18n, device.signedInAt)
                  }
                />
                {!device.isCurrent && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={BUTTON_CLASS}
                    onClick={() =>
                      remove({
                        key: device.key,
                        run: () =>
                          isDone(signOutDeviceAction({ sessionId: device.id })),
                        failed: t`Couldn't sign out that device. Try again.`,
                        done: t`Signed out. That device stops within a minute.`,
                      })
                    }
                  >
                    <Trans>Sign out</Trans>
                  </Button>
                )}
              </Row>
            ))}
          </List>
        )}
        {others.length > 0 && (
          <div className="pt-2">
            <ConfirmDialog
              trigger={
                <Button variant="outline" size="sm" className={BUTTON_CLASS}>
                  <Trans>Sign out all other devices</Trans>
                </Button>
              }
              title={t`Sign out all other devices?`}
              description={t`Every device except this one is signed out. They stop within a minute.`}
              confirmText={t`Sign out`}
              onConfirm={async () => {
                const ok = await isDone(signOutOtherDevicesAction());
                if (ok) {
                  const done = t`Signed out of the other devices. They stop within a minute.`;
                  setMessage(done);
                  toastSuccess({ description: done });
                  await refresh();
                } else {
                  const failed = t`Couldn't sign out the other devices. Try again.`;
                  setMessage(failed);
                  toastError({ description: failed });
                }
              }}
            />
          </div>
        )}
        <Note>
          <Trans>AI apps stay connected when you sign a device out.</Trans>
        </Note>
      </Section>

      <Section title={t`AI apps`}>
        {!data.canManageAiApps && (
          <Note>
            <Trans>
              You signed in with an email code. Sign in with Google, Microsoft
              or Apple to change AI apps and access keys.
            </Trans>
          </Note>
        )}
        {aiApps.length + accessKeys.length === 0 ? (
          <EmptyLine>
            <Trans>No AI apps are connected.</Trans>
          </EmptyLine>
        ) : (
          <List>
            {aiApps.map((app) => (
              <Row key={app.key} rowKey={app.key}>
                <RowText title={app.name} detail={t`Connected`} />
                {data.canManageAiApps && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={BUTTON_CLASS}
                    onClick={() =>
                      remove({
                        key: app.key,
                        run: () =>
                          isDone(
                            revokeMcpConnectionAction({ clientId: app.id }),
                          ),
                        failed: getDisconnectFailedText(i18n, app.name),
                        done: t`Disconnected`,
                      })
                    }
                  >
                    <Trans>Disconnect</Trans>
                  </Button>
                )}
              </Row>
            ))}
            {accessKeys.map((key) => (
              <Row key={key.key} rowKey={key.key}>
                <RowText
                  title={getAccessKeyText(i18n, key.name)}
                  detail={`${t`Connected`} · ${mailboxName(key.emailAccountId)}`}
                />
                {data.canManageAiApps && (
                  <Button
                    variant="outline"
                    size="sm"
                    className={BUTTON_CLASS}
                    onClick={() =>
                      remove({
                        key: key.key,
                        run: () =>
                          isDone(
                            deactivateApiKeyAction(key.emailAccountId, {
                              id: key.id,
                            }),
                          ),
                        failed: t`Couldn't disconnect the access key. Try again.`,
                        done: t`Disconnected`,
                        undo: {
                          onUndo: () =>
                            undoOutcome(
                              reactivateApiKeyAction(key.emailAccountId, {
                                id: key.id,
                              }),
                            ),
                        },
                      })
                    }
                  >
                    <Trans>Disconnect</Trans>
                  </Button>
                )}
              </Row>
            ))}
          </List>
        )}
      </Section>

      <Section title={t`Mailboxes, chats, calendars and drives`}>
        {connections.length === 0 ? (
          <EmptyLine>
            <Trans>Nothing is connected yet.</Trans>
          </EmptyLine>
        ) : (
          <List>
            {connections.map((row) => (
              <Row key={row.key} rowKey={row.key}>
                <RowText
                  title={row.name}
                  detail={[
                    row.address,
                    row.kind === "mailbox" ? null : row.mailboxEmail,
                    statusText(row.status),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                />
                <div className="flex items-center gap-3 max-[820px]:flex-col max-[820px]:items-stretch">
                  {row.status === "needs-linking" && row.reconnectPath && (
                    <Link
                      href={row.reconnectPath}
                      className="text-sm underline max-[820px]:flex max-[820px]:min-h-11 max-[820px]:items-center"
                    >
                      <Trans>Link again</Trans>
                    </Link>
                  )}
                  {row.kind === "mailbox" ? (
                    // The only mailbox can't be removed; account deletion is
                    // the way to leave.
                    mailboxCount > 1 && (
                      <MailboxRemove
                        row={row}
                        onRemoved={() => {
                          moveFocusToNeighbour(rootRef.current, row.key);
                          hide(row.key);
                        }}
                        onFailed={() => {
                          setMessage(
                            t`Couldn't remove the mailbox. Try again.`,
                          );
                        }}
                        onDone={async () => {
                          setMessage(t`Mailbox removed`);
                          await refresh();
                        }}
                      />
                    )
                  ) : (
                    <Button
                      variant="outline"
                      size="sm"
                      className={BUTTON_CLASS}
                      onClick={() =>
                        remove({
                          key: row.key,
                          run: () => disconnectConnection(row),
                          failed: getDisconnectFailedText(i18n, row.name),
                          done: t`Disconnected`,
                          link: row.reconnectPath ?? undefined,
                        })
                      }
                    >
                      <Trans>Disconnect</Trans>
                    </Button>
                  )}
                </div>
              </Row>
            ))}
          </List>
        )}
      </Section>

      <DevicesHistory />
    </div>
  );
}

function MailboxRemove({
  row,
  onRemoved,
  onFailed,
  onDone,
}: {
  row: ConnectionRow;
  onRemoved: () => void;
  onFailed: () => void;
  onDone: () => void;
}) {
  const { t } = useLingui();
  const email = row.mailboxEmail;
  const { execute, isExecuting } = useDeleteEmailAccount({
    emailAccount: { id: row.emailAccountId, isPrimary: row.isPrimaryMailbox },
    onAccountDeleted: onDone,
    onRemoved,
    onFailed,
  });

  return (
    <ConfirmDialog
      trigger={
        <Button
          variant="outline"
          size="sm"
          className={BUTTON_CLASS}
          disabled={isExecuting}
        >
          <Trans>Remove</Trans>
        </Button>
      }
      title={t`Remove this mailbox?`}
      description={
        row.isPrimaryMailbox
          ? t`This deletes everything ${BRAND_NAME} keeps for ${email}, and signs you out. Your oldest remaining mailbox becomes your main one.`
          : t`This deletes everything ${BRAND_NAME} keeps for ${email}.`
      }
      confirmText={t`Remove`}
      onConfirm={() => {
        execute({ emailAccountId: row.emailAccountId });
      }}
    />
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-2">
      <h2 tabIndex={-1} className="text-lg font-semibold outline-none">
        {title}
      </h2>
      {children}
    </section>
  );
}

function List({ children }: { children: ReactNode }) {
  return <ul className="divide-y">{children}</ul>;
}

function Row({ rowKey, children }: { rowKey: string; children: ReactNode }) {
  return (
    <li data-row-key={rowKey} className={ROW_CLASS}>
      {children}
    </li>
  );
}

function RowText({ title, detail }: { title: string; detail: string }) {
  return (
    <div className="min-w-0">
      <p className="font-medium">{title}</p>
      <p className="text-sm text-muted-foreground">{detail}</p>
    </div>
  );
}

function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="py-3 text-sm text-muted-foreground">{children}</p>;
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

type UndoOutcome = { ok: true } | { ok: false; reason?: string };

async function undoOutcome(
  result: Promise<ActionResult>,
): Promise<UndoOutcome> {
  try {
    const value = await result;
    if (!value?.serverError && !value?.validationErrors) return { ok: true };
    return {
      ok: false,
      reason:
        typeof value.serverError === "string" &&
        value.serverError !== UNEXPECTED_ACTION_ERROR_MESSAGE
          ? value.serverError
          : undefined,
    };
  } catch {
    return { ok: false };
  }
}

async function isDone(result: Promise<ActionResult>) {
  try {
    const value = await result;
    return !value?.serverError && !value?.validationErrors;
  } catch {
    return false;
  }
}

// Focus goes to the next row after one is gone, or to the heading of the list.
function moveFocusToNeighbour(root: HTMLElement | null, key: string) {
  const row = Array.from(
    root?.querySelectorAll<HTMLElement>("[data-row-key]") ?? [],
  ).find((element) => element.dataset.rowKey === key);
  if (!row) return;
  const target =
    row.nextElementSibling?.querySelector<HTMLElement>("button, a") ??
    row.previousElementSibling?.querySelector<HTMLElement>("button, a") ??
    row.closest("section")?.querySelector<HTMLElement>("h2");
  target?.focus();
}
