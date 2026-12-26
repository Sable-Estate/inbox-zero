"use client";

import { usePathname } from "next/navigation";
import { useIsPhone } from "@/app/(app)/[emailAccountId]/storage/use-is-phone";
import { ProjectList } from "./ProjectList";

// The list of projects on the left, the page on the right. On a phone, first
// the list, then the page with Back.
export function ProjectsShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const isPhone = useIsPhone();
  const selectedId = pathname.split("/projects/")[1]?.split("/")[0] ?? null;

  const showList = !isPhone || !selectedId;
  const showPage = !isPhone || Boolean(selectedId);
  return (
    <div className="flex h-[calc(100svh-5rem)] max-[820px]:h-[calc(100svh-12rem)]">
      {showList && <ProjectList selectedId={selectedId} isPhone={isPhone} />}
      {showPage && (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      )}
    </div>
  );
}
