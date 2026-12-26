// Mail that a person or a program set up to be answered by nobody: out of
// office, bulk, failed delivery. Headers are lowercase keys.
export function isAutomaticMail(headers: Record<string, string | undefined>) {
  const get = (name: string) => headers[name]?.trim().toLowerCase();

  const autoSubmitted = get("auto-submitted");
  if (autoSubmitted && autoSubmitted !== "no") return true;
  if (headers["x-autoreply"] !== undefined) return true;
  if (headers["x-autorespond"] !== undefined) return true;
  const precedence = get("precedence");
  if (
    precedence &&
    ["auto_reply", "bulk", "junk", "list"].includes(precedence)
  ) {
    return true;
  }
  const from = get("from") ?? "";
  return /(^|[<\s])(mailer-daemon|postmaster)@/.test(from);
}
