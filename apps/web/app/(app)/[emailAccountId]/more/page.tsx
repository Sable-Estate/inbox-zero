"use client";

import Link from "next/link";
import { useSetAtom } from "jotai";
import { useLingui } from "@lingui/react/macro";
import { useAppNavigation } from "@/components/AppNavigation";
import { PageHeader } from "@/components/PageHeader";
import { PageWrapper } from "@/components/PageWrapper";
import {
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { cn } from "@/utils";
import { feedbackDialogOpenAtom } from "@/store/command-palette";

export default function MorePage() {
  const { t, i18n } = useLingui();
  const { items, moreItems } = useAppNavigation();
  const sideMenuNames = items.map((item) => item.name);
  const setFeedbackOpen = useSetAtom(feedbackDialogOpenAtom);

  return (
    <PageWrapper className="pb-32">
      <PageHeader
        title={t`More`}
        description={t`Tools and settings for your account`}
      />
      <div className="mt-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
        {moreItems.map((item) => {
          const content = (
            <CardHeader>
              <item.icon className="mb-2 size-5 text-muted-foreground" />
              <CardTitle className="flex items-center justify-between gap-2">
                {i18n._(item.label)}
                {item.count ? (
                  <span className="text-sm tabular-nums">{item.count}</span>
                ) : null}
              </CardTitle>
              {item.description && (
                <CardDescription>{i18n._(item.description)}</CardDescription>
              )}
            </CardHeader>
          );
          return (
            <Card
              key={item.name}
              // The phone bar has no room for it, so only the desktop menu's
              // own entries drop out of this page.
              className={cn(
                "h-full transition-colors hover:bg-accent/50",
                sideMenuNames.includes(item.name) && "min-[821px]:hidden",
              )}
            >
              {item.action ? (
                <button
                  type="button"
                  className="block h-full w-full rounded-xl text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={() => {
                    if (item.action === "feedback") setFeedbackOpen(true);
                  }}
                >
                  {content}
                </button>
              ) : (
                <Link
                  href={item.href ?? "/more"}
                  target={item.external ? "_blank" : undefined}
                  rel={item.external ? "noopener noreferrer" : undefined}
                  className="block h-full rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {content}
                </Link>
              )}
            </Card>
          );
        })}
      </div>
    </PageWrapper>
  );
}
