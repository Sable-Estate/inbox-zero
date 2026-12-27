"use client";

import {
  type CSSProperties,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import dynamic from "next/dynamic";
import { usePathname } from "next/navigation";
import {
  SidebarInset,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar";
import { SearchEverythingBox } from "@/components/SearchEverythingBox";
import { SideNav } from "@/components/SideNav";
import { showsMobileCompose } from "@/components/app-navigation";
import { MobileAppNavigation } from "@/components/MobileAppNavigation";
import { SidebarRight } from "@/components/SidebarRight";
import { chatSidebarWidthCss } from "@/components/chat-sidebar-width";
import { cn } from "@/utils";

const CrispWithNoSSR = dynamic(() => import("@/components/CrispChat"), {
  ssr: false,
});

function ContentWrapper({ children }: { children: React.ReactNode }) {
  const { state } = useSidebar();
  const pathname = usePathname();
  const isAssistantRoute = pathname?.includes("/assistant");
  const isMailRoute = pathname?.includes("/mail");
  // These screens fill what is left above the bottom bar, so they keep only
  // the bar's own height; the list keeps its own room for the compose button.
  const fillsAboveBottomBar = isMailRoute || pathname?.includes("/contacts");
  const [shouldLoadCrisp, setShouldLoadCrisp] = useState(!isMailRoute);
  useEffect(() => {
    if (!isMailRoute) setShouldLoadCrisp(true);
  }, [isMailRoute]);
  const isRightSidebarOpen =
    !isAssistantRoute && state.includes("chat-sidebar");

  const hasMobileHeader = !isAssistantRoute && !isMailRoute;

  return (
    <div
      className={cn(
        "min-w-0 flex-1 transition-all duration-200 ease-linear",
        isRightSidebarOpen && "lg:mr-[--chat-sidebar-width]",
      )}
    >
      <SidebarInset
        className={cn(
          // clip, not hidden: hidden makes this a scroll container, which
          // stops sticky descendants from sticking to the page scroll
          "overflow-clip bg-background max-w-full",
          // Room for the bottom bar, and for the compose button where it floats.
          fillsAboveBottomBar
            ? "max-[820px]:pb-[calc(3.0625rem+env(safe-area-inset-bottom))]"
            : pathname && showsMobileCompose(pathname)
              ? "max-[820px]:pb-[calc(9rem+env(safe-area-inset-bottom))]"
              : "max-[820px]:pb-[calc(6rem+env(safe-area-inset-bottom))]",
          hasMobileHeader && "pt-9",
          // The mail page fills the viewport and scrolls its thread list
          // internally, so layout banners shrink it instead of overflowing
          isMailRoute && "h-svh pt-[var(--mail-account-tabs-height,0px)]",
        )}
      >
        {(!isMailRoute || pathname?.includes("/mail/chats")) && (
          <SearchEverythingBox mode="page" />
        )}
        {children}
      </SidebarInset>
      {shouldLoadCrisp ? (
        <Suspense>
          <CrispWithNoSSR />
        </Suspense>
      ) : null}
    </div>
  );
}

export function SideNavWithTopNav({
  children,
  defaultOpen,
  feedbackEnabled,
  chatSidebarWidth,
}: {
  children: React.ReactNode;
  defaultOpen: boolean;
  feedbackEnabled: boolean;
  chatSidebarWidth: number;
}) {
  const pathname = usePathname();
  // Dragging writes straight to the CSS variable the chat panel and the page
  // margin beside it both read, rather than re-rendering the app on every
  // pointer move.
  const frameRef = useRef<HTMLDivElement>(null);
  const setChatSidebarWidth = useCallback((width: number) => {
    frameRef.current?.style.setProperty(
      "--chat-sidebar-width",
      chatSidebarWidthCss(width),
    );
  }, []);

  if (!pathname) return null;

  const isAssistantRoute = pathname.includes("/assistant");
  const hasOwnMailSidebar = pathname.endsWith("/mail");

  // Ugly code. May change the onboarding path later so we don't need to do this.
  // Only return children for the onboarding or onboarding-brief pages: /[emailAccountId]/onboarding or /[emailAccountId]/onboarding-brief
  const segments = pathname.split("/").filter(Boolean);
  if (
    segments.length === 2 &&
    (segments[1] === "onboarding" || segments[1] === "onboarding-brief")
  )
    return children;

  return (
    <SidebarProvider
      ref={frameRef}
      style={
        {
          "--chat-sidebar-width": chatSidebarWidthCss(chatSidebarWidth),
          "--sidebar-width": "220px",
        } as CSSProperties
      }
      defaultOpen={defaultOpen ? ["left-sidebar"] : []}
      sidebarNames={["left-sidebar", "chat-sidebar"]}
      keyboardShortcutName="left-sidebar"
    >
      {/* The mail screen owns mailbox rows; shared navigation stays global. */}
      {!hasOwnMailSidebar && (
        <>
          <MobileHeader />
          <SideNav name="left-sidebar" feedbackEnabled={feedbackEnabled} />
        </>
      )}
      <MobileAppNavigation />
      <ContentWrapper>{children}</ContentWrapper>
      {!isAssistantRoute ? (
        <SidebarRight name="chat-sidebar" onResize={setChatSidebarWidth} />
      ) : null}
    </SidebarProvider>
  );
}

function MobileHeader() {
  return (
    <header className="pointer-events-none fixed top-0 left-0 right-0 z-50 h-9 md:hidden">
      <div className="flex h-full items-center px-4">
        <SidebarTrigger
          name="left-sidebar"
          className="pointer-events-auto size-6"
        />
      </div>
    </header>
  );
}
