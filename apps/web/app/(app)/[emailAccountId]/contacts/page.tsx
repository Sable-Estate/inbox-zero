import { Trans } from "@lingui/react/macro";

// The list is in the layout; on a phone this is all there is.
export default function ContactsPage() {
  return (
    <div className="hidden flex-1 items-center justify-center p-6 text-sm text-muted-foreground min-[821px]:flex">
      <Trans>Choose a person to see what you have together.</Trans>
    </div>
  );
}
