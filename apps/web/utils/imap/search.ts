import type { SearchObject } from "imapflow";

export type MailCriteria = {
  text?: string;
  from?: string;
  to?: string;
  subject?: string;
  after?: Date;
  before?: Date;
  unread?: boolean;
  read?: boolean;
  starred?: boolean;
  hasAttachment?: boolean;
};

export function toImapSearch(criteria: MailCriteria): SearchObject {
  const query: SearchObject = { deleted: false };
  if (criteria.text) query.text = criteria.text;
  if (criteria.from) query.from = criteria.from;
  if (criteria.to) query.to = criteria.to;
  if (criteria.subject) query.subject = criteria.subject;
  if (criteria.after) query.since = criteria.after;
  if (criteria.before) query.before = criteria.before;
  if (criteria.unread) query.seen = false;
  if (criteria.read) query.seen = true;
  if (criteria.starred) query.flagged = true;
  // IMAP has no attachment search; a multipart/mixed message is the nearest sign.
  if (criteria.hasAttachment)
    query.header = { "content-type": "multipart/mixed" };
  return query;
}

/**
 * Reads the search-box syntax the other providers take (from:, to:, subject:,
 * after:, before:, is:unread, is:starred, has:attachment) into criteria.
 * Everything else is free text.
 */
export function parseSearchText(query: string): MailCriteria {
  const criteria: MailCriteria = {};
  const rest: string[] = [];
  const tokens = query.match(/(?:[^\s"]+:)?"[^"]*"|\S+/g) ?? [];
  for (const token of tokens) {
    const match = /^(\w+):(.*)$/.exec(token);
    const value = match?.[2]?.replace(/^"|"$/g, "") ?? "";
    switch (match?.[1]?.toLowerCase()) {
      case "from":
        criteria.from = value;
        break;
      case "to":
        criteria.to = value;
        break;
      case "subject":
        criteria.subject = value;
        break;
      case "after": {
        const date = parseDate(value);
        if (date) criteria.after = date;
        break;
      }
      case "before": {
        const date = parseDate(value);
        if (date) criteria.before = date;
        break;
      }
      case "is":
        if (value === "unread") criteria.unread = true;
        else if (value === "read") criteria.read = true;
        else if (value === "starred") criteria.starred = true;
        else rest.push(token);
        break;
      case "has":
        if (value === "attachment") criteria.hasAttachment = true;
        else rest.push(token);
        break;
      default:
        rest.push(token.replace(/^"|"$/g, ""));
    }
  }
  const text = rest.join(" ").trim();
  if (text) criteria.text = text;
  return criteria;
}

function parseDate(value: string): Date | null {
  const date = new Date(value.replace(/\//g, "-"));
  return Number.isNaN(date.getTime()) ? null : date;
}
