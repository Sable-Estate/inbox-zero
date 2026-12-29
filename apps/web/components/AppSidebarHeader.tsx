"use client";

import { DesktopHistoryNav } from "@/components/DesktopHistoryNav";
import { SidebarTrigger } from "@/components/ui/sidebar";

export function AppSidebarHeader({
  collapsed,
  hideToggle = false,
}: {
  collapsed: boolean;
  hideToggle?: boolean;
}) {
  if (collapsed) {
    return (
      <div className="flex flex-col items-start pt-[max(0px,calc(var(--desktop-traffic-lights-height,0px)-0.5rem))]">
        <SidebarTrigger
          name="left-sidebar"
          className="mb-2"
          data-desktop-mac-titlebar-toggle
        />
        <DesktopHistoryNav />
      </div>
    );
  }

  return (
    <div className="flex shrink-0 items-center justify-end gap-1 pt-[max(0px,calc(var(--desktop-traffic-lights-height,0px)-0.5rem))] pb-2">
      {hideToggle ? null : (
        <>
          <SidebarTrigger
            name="left-sidebar"
            data-desktop-mac-titlebar-toggle
          />
          <DesktopHistoryNav />
        </>
      )}
    </div>
  );
}
