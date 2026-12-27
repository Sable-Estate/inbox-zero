// The one rule for bulk mail, for every provider. `header` reads a header by
// its lower-case name; a missing header is no mark, never a guess.
export function isBulkMail(
  header: (name: string) => string | null | undefined,
  sent: boolean,
) {
  if (sent) return false;
  // A discussion group: a real person writes there.
  if (/@|mailto:|https?:/i.test(header("list-post") ?? "")) return false;
  if (present(header("list-unsubscribe")) || present(header("list-id")))
    return true;
  const precedence = header("precedence")?.trim().toLowerCase();
  return precedence === "bulk" || precedence === "junk";
}

function present(value: string | null | undefined) {
  return (value ?? "").trim() !== "";
}
