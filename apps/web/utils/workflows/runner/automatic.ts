import { getAutomaticKind } from "@/utils/reply-tracker/automatic-message";

// Mail that a person or a program set up to be answered by nobody: out of
// office, bulk, failed delivery. Headers are lowercase keys. The base function
// leaves out Precedence bulk, junk and list on purpose; for sending they count.
export function isAutomaticMail(headers: Record<string, string | undefined>) {
  if (getAutomaticKind({ headers } as Parameters<typeof getAutomaticKind>[0])) {
    return true;
  }
  const precedence = headers.precedence?.trim().toLowerCase();
  return !!precedence && ["bulk", "junk", "list"].includes(precedence);
}
