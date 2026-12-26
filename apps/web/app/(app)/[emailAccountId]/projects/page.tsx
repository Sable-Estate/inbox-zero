import { Trans } from "@lingui/react/macro";

// The list is in the layout; on a phone this is all there is.
export default function ProjectsPage() {
  return (
    <div className="hidden flex-1 items-center justify-center p-6 text-sm text-muted-foreground min-[821px]:flex">
      <Trans>Choose a project, or start a new one.</Trans>
    </div>
  );
}
