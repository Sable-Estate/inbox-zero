"use client";

import { usePathname } from "next/navigation";
import { ArrowLeftIcon } from "lucide-react";
import { msg } from "@lingui/core/macro";
import { AppNavigation } from "@/components/AppNavigation";
import { AccountSwitcher } from "@/components/AccountSwitcher";
import { AppSidebarHeader } from "@/components/AppSidebarHeader";
import { DesktopUpdateMenuItem } from "@/components/DesktopUpdateMenuItem";
import { FeedbackSidebarButton } from "@/components/FeedbackDialog";
import { NavUser } from "@/components/NavUser";
import { SetupProgressCard } from "@/components/SetupProgressCard";
import { SideNavMenu } from "@/components/SideNavMenu";
import { SidebarCards } from "@/components/sidebar-cards/SidebarCards";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";

export function SideNav({
  feedbackEnabled,
  ...props
}: React.ComponentProps<typeof Sidebar> & { feedbackEnabled: boolean }) {
  const pathname = usePathname();
  const { state, isMobile } = useSidebar();
  const collapsed = !isMobile && !state.includes("left-sidebar");
  const showBack = pathname.includes("/compose");

  return (
    <Sidebar collapsible="icon" {...props}>
      <SidebarHeader className="gap-0 pb-0">
        <AppSidebarHeader collapsed={collapsed} />
        <AccountSwitcher />
      </SidebarHeader>
      <SidebarContent>
        {state.includes("left-sidebar") ? <SetupProgressCard /> : null}
        <SidebarGroupContent>
          {showBack ? (
            <SideNavMenu
              items={[
                {
                  name: "Back",
                  label: msg`Back`,
                  href: "/automation",
                  icon: ArrowLeftIcon,
                },
              ]}
              activeHref={pathname}
            />
          ) : (
            <AppNavigation collapsed={collapsed} />
          )}
        </SidebarGroupContent>
      </SidebarContent>
      <SidebarCards className="px-3 pt-4" collapsed={collapsed} />
      <SidebarFooter className="pb-4">
        <DesktopUpdateMenuItem />
        {feedbackEnabled && (
          <SidebarMenu>
            <SidebarMenuItem>
              <FeedbackSidebarButton />
            </SidebarMenuItem>
          </SidebarMenu>
        )}
        <NavUser />
      </SidebarFooter>
    </Sidebar>
  );
}
