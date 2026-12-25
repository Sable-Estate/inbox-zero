"use client";

import { ChevronsUpDownIcon } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAccount } from "@/providers/EmailAccountProvider";
import { SidebarMenuButton, useSidebar } from "@/components/ui/sidebar";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { useCurrentOrganization } from "@/hooks/useCurrentOrganization";
import { AccountMenuItems } from "@/components/AccountMenuItems";

export function NavUser() {
  const { emailAccount } = useAccount();
  const { isMobile, state } = useSidebar();
  const organization = useCurrentOrganization();
  const isExpandedSidebar = state.includes("left-sidebar");

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton
          size="lg"
          className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
        >
          <Avatar className="h-8 w-8 rounded-lg">
            <AvatarImage
              src={emailAccount?.image || ""}
              alt={emailAccount?.name || emailAccount?.email}
            />
            <AvatarFallback className="rounded-lg">
              {emailAccount?.name?.charAt(0) || emailAccount?.email?.charAt(0)}
            </AvatarFallback>
          </Avatar>
          {emailAccount ? (
            <>
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-medium">
                  {emailAccount.name || emailAccount.email}
                </span>
                <span className="truncate text-xs text-muted-foreground">
                  {organization?.name || emailAccount.email}
                </span>
              </div>
              <ChevronsUpDownIcon className="ml-auto size-4" />
            </>
          ) : null}
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        className="min-w-52 rounded-md md:data-[side=top]:w-[--radix-dropdown-menu-trigger-width]"
        side={isMobile ? "bottom" : isExpandedSidebar ? "top" : "right"}
        align={isExpandedSidebar ? "start" : "end"}
        sideOffset={4}
      >
        <AccountMenuItems />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
