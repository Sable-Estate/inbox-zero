import { Trans } from "@lingui/react/macro";
import { initLingui } from "@/utils/i18n/server";

// The list is in the layout; on a phone this is all there is.
export default async function ProjectsPage() {
  await initLingui();

  return (
    <div className="hidden flex-1 items-center justify-center p-6 text-sm text-muted-foreground min-[821px]:flex">
      <Trans>Choose a project, or start a new one.</Trans>
    </div>
  );
}
