import { RetryHandlerOptions } from "@microsoft/microsoft-graph-client";
import { withLocalMailSyncBudget } from "@/utils/email/local-mail-sync-budget";
import type { OutlookClient } from "@/utils/outlook/client-types";
import { extractErrorInfo } from "@/utils/outlook/retry";
import type { Priority } from "@/utils/engine/mail/pass-types";

// Only what the engine item has a field for. Never body, bodyPreview,
// contentBytes. The Bcc and the headers are added by `listSelect` only while
// the engine takes them.
export const LIST_SELECT = [
  "id",
  "conversationId",
  "internetMessageId",
  "subject",
  "from",
  "toRecipients",
  "ccRecipients",
  "receivedDateTime",
  "lastModifiedDateTime",
  "changeKey",
  "isDraft",
  "categories",
  "parentFolderId",
].join(",");
// Graph returns the headers only when asked for them by name, in the same list
// request; they are read for the bulk mark and never sent on.
export function listSelect({ bcc, bulk }: { bcc: boolean; bulk: boolean }) {
  return [
    LIST_SELECT,
    ...(bcc ? ["bccRecipients"] : []),
    ...(bulk ? ["internetMessageHeaders"] : []),
  ].join(",");
}
export const LIST_EXPAND = [
  "attachments($select=id,name,contentType,size,isInline)",
  "singleValueExtendedProperties($filter=id eq 'String 0x1042' or id eq 'String 0x1039' or id eq 'Integer 0x0E08')",
].join(",");
export const CHECK_SELECT = "id,receivedDateTime,parentFolderId,changeKey";

export const PAGE = 50;
export const CHECK_PAGE = 500;

export type GraphMessage = {
  id?: string;
  conversationId?: string | null;
  internetMessageId?: string | null;
  subject?: string | null;
  from?: GraphRecipient | null;
  toRecipients?: GraphRecipient[] | null;
  ccRecipients?: GraphRecipient[] | null;
  bccRecipients?: GraphRecipient[] | null;
  receivedDateTime?: string | null;
  lastModifiedDateTime?: string | null;
  changeKey?: string | null;
  isDraft?: boolean | null;
  categories?: string[] | null;
  parentFolderId?: string | null;
  internetMessageHeaders?:
    | { name?: string | null; value?: string | null }[]
    | null;
  attachments?:
    | {
        id?: string;
        name?: string | null;
        contentType?: string | null;
        size?: number | null;
        isInline?: boolean | null;
      }[]
    | null;
  singleValueExtendedProperties?: { id?: string; value?: string }[] | null;
};
type GraphRecipient = {
  emailAddress?: { address?: string | null; name?: string | null } | null;
};
export type GraphPage = {
  value: GraphMessage[];
  "@odata.nextLink"?: string;
};

export type GraphContext = {
  client: OutlookClient;
  emailAccountId: string;
  priority: Priority;
};

export type GraphRequest = {
  path: string;
  select: string;
  expand?: string;
  filter?: string;
  orderby?: string;
  top?: number;
  skip?: number;
};

// One request, one reservation of the budget; no retry of ours or the SDK's.
// An error is thrown inside the budget callback so the cool-down starts.
export function graphGet<T>(
  ctx: GraphContext,
  request: GraphRequest | { link: string; top: number },
): Promise<T> {
  return withLocalMailSyncBudget<T>(
    {
      emailAccountId: ctx.emailAccountId,
      provider: "microsoft",
      priority: ctx.priority,
      cost: 1,
    },
    (signal) => {
      const prefer =
        "top" in request && request.top
          ? `IdType="ImmutableId", odata.maxpagesize=${request.top}`
          : 'IdType="ImmutableId"';
      if ("link" in request) {
        return ctx.client
          .getClient()
          .api(request.link)
          .header("Prefer", prefer)
          .options({ signal })
          .middlewareOptions([new RetryHandlerOptions(0, 0)])
          .get();
      }
      let builder = ctx.client
        .getClient()
        .api(request.path)
        .header("Prefer", prefer)
        .select(request.select);
      if (request.expand) builder = builder.expand(request.expand);
      if (request.filter) builder = builder.filter(request.filter);
      if (request.orderby) builder = builder.orderby(request.orderby);
      if (request.top) builder = builder.top(request.top);
      if (request.skip) builder = builder.skip(request.skip);
      return builder
        .options({ signal })
        .middlewareOptions([new RetryHandlerOptions(0, 0)])
        .get();
    },
  );
}

// Only a link to the messages of the signed-in mailbox on Graph is followed.
export function isAllowedMessagesLink(link: string | undefined | null) {
  if (!link) return false;
  try {
    const url = new URL(link);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === "graph.microsoft.com" &&
      !url.port &&
      /^\/v1\.0\/me\/messages\/?$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

// The same for the list of the sent folder.
export function isAllowedSentLink(link: string | undefined | null) {
  if (!link) return false;
  try {
    const url = new URL(link);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === "graph.microsoft.com" &&
      !url.port &&
      /^\/v1\.0\/me\/mailFolders\/sentitems\/messages\/?$/i.test(url.pathname)
    );
  } catch {
    return false;
  }
}

// A request that only this page or message can have caused.
export function isOwnFault(error: unknown) {
  const status = extractErrorInfo(error).status;
  return status === 400 || (status !== undefined && status >= 500);
}

export function graphStatus(error: unknown) {
  return extractErrorInfo(error).status;
}

const MAILBOX_NOT_READABLE = new Set([
  "MailboxNotEnabledForRESTAPI",
  "MailboxNotFound",
  "ErrorNonExistentMailbox",
  "ErrorInvalidUser",
  "ErrorAccessDenied",
]);

// A 404 for the message; one that names the mailbox or the user is not.
export function isItemNotFound(error: unknown) {
  const info = extractErrorInfo(error);
  return (
    info.status === 404 && !MAILBOX_NOT_READABLE.has(String(info.code ?? ""))
  );
}

// Each permanent-deletion check lists from the present (plus this margin for
// clocks that differ), not from the bound fixed when the mailbox was connected.
export const CHECK_MARGIN_MS = 5 * 60 * 1000;
