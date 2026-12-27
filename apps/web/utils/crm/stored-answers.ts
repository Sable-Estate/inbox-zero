import type { UIMessage } from "ai";

// What Salesforce answered is shown live and never kept: the record would
// otherwise outlive the short cache and the person's link. Every writer of
// chat messages passes its parts through here.
export function withoutStoredCrmAnswers(parts: UIMessage["parts"]) {
  return parts.map((part) =>
    part.type === "tool-findInSalesforce" && "output" in part
      ? { ...part, output: { status: "not_stored" } }
      : part,
  );
}
