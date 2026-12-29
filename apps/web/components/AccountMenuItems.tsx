"use client";

import Link from "next/link";
import { Trans } from "@lingui/react/macro";
import {
  Building2Icon,
  LightbulbIcon,
  LogOutIcon,
  SettingsIcon,
  ShieldCheckIcon,
} from "lucide-react";
import {
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { useCurrentOrganization } from "@/hooks/useCurrentOrganization";
import { useSettingsDialog } from "@/hooks/useSettingsDialog";
import { useAccount } from "@/providers/EmailAccountProvider";
import { isGoogleProvider } from "@/utils/email/provider-types";
import { prefixPath } from "@/utils/path";
import { logOut } from "@/utils/user";

export function AccountMenuItems() {
  const { emailAccountId, emailAccount, provider } = useAccount();
  const { openSettings } = useSettingsDialog();
  const organization = useCurrentOrganization();
  const accountId = emailAccount?.id || emailAccountId;

  return (
    <>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem onSelect={openSettings}>
          <SettingsIcon className="mr-2 size-4" />
          <Trans>Settings</Trans>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <Link
            href={prefixPath(
              accountId,
              organization ? "/organization" : "/organization/create",
            )}
          >
            <Building2Icon className="mr-2 size-4" />
            {organization ? (
              <Trans>My Organization</Trans>
            ) : (
              <Trans>Create organization</Trans>
            )}
          </Link>
        </DropdownMenuItem>
        {isGoogleProvider(provider) && (
          <DropdownMenuItem asChild>
            <Link href={prefixPath(accountId, "/cold-email-blocker")}>
              <ShieldCheckIcon className="mr-2 size-4" />
              <Trans>Cold Email Blocker</Trans>
            </Link>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem asChild>
          <Link
            href="/feature-requests"
            target="_blank"
            rel="noopener noreferrer"
          >
            <LightbulbIcon className="mr-2 size-4" />
            <Trans>Feature Requests</Trans>
          </Link>
        </DropdownMenuItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuItem onSelect={() => logOut(window.location.origin)}>
        <LogOutIcon className="mr-2 size-4" />
        <Trans>Sign out</Trans>
      </DropdownMenuItem>
    </>
  );
}
