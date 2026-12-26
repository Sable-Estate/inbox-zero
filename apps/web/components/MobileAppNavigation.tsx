"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { PenLineIcon } from "lucide-react";
import { useLingui } from "@lingui/react/macro";
import { useDisplayedEmail } from "@/hooks/useDisplayedEmail";
import { useComposeModal } from "@/providers/ComposeModalProvider";
import { cn } from "@/utils";
import { isAppNavigationActive, showsMobileCompose } from "./app-navigation";
import { useAppNavigation } from "./AppNavigation";

export function MobileAppNavigation() {
  const { t, i18n } = useLingui();
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const { items } = useAppNavigation();
  const { onOpen, isOpen } = useComposeModal();
  const { threadId } = useDisplayedEmail();
  const barItems = items.filter((item) => item.name !== "Projects");
  const hasOpenEmail = Boolean(
    threadId || searchParams.get("threadId") || searchParams.get("thread-id"),
  );

  return (
    <div className="min-[821px]:hidden" data-testid="mobile-app-navigation">
      {showsMobileCompose(pathname) && !hasOpenEmail && !isOpen && (
        <button
          type="button"
          onClick={onOpen}
          aria-label={t`New email`}
          aria-keyshortcuts="c"
          className="fixed right-4 bottom-[calc(5rem+env(safe-area-inset-bottom))] z-50 flex size-14 items-center justify-center rounded-full bg-blue-600 text-white shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <PenLineIcon className="size-6" />
        </button>
      )}
      <nav
        aria-label={t`Primary navigation`}
        className="fixed inset-x-0 bottom-0 z-40 flex min-h-12 items-stretch border-t bg-background pb-[env(safe-area-inset-bottom)]"
      >
        {barItems.map((item) => {
          const active = isAppNavigationActive(
            item,
            pathname,
            barItems.map((barItem) => barItem.name),
          );
          return (
            <Link
              key={item.name}
              href={item.href}
              aria-current={active ? "page" : undefined}
              className={cn(
                "relative flex min-h-12 min-w-0 flex-1 flex-col items-center justify-center gap-0.5 px-1 text-[11px] text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                active && "text-primary",
              )}
            >
              <item.icon className="size-5" />
              <span className="truncate">{i18n._(item.label)}</span>
              {item.count ? (
                <span className="absolute top-1 right-[calc(50%-1.25rem)] flex min-w-4 items-center justify-center rounded-full bg-blue-600 px-1 text-[10px] text-white">
                  {item.count}
                </span>
              ) : null}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
