import { Trans } from "@lingui/react/macro";

export function SalesforcePauseNote({ seconds }: { seconds: number }) {
  const minutes = Math.ceil(seconds / 60);
  return (
    <p className="text-xs text-muted-foreground" role="status">
      <Trans>Salesforce asked for a pause. Try again in {minutes} min.</Trans>
    </p>
  );
}
