import { cn } from "@/utils";
import {
  BRAND_NAME,
  OPEN_SOURCE_NOTICES_URL,
  SUPPORT_EMAIL,
} from "@/utils/branding";

// The open pages' line with the notices. The (landing) layout renders it once
// for all of them. English only, like those pages, so it needs no message
// catalog.
export function BasicFooterLine({ className }: { className?: string }) {
  return (
    <footer
      className={cn(
        "mx-auto flex max-w-6xl flex-wrap items-center justify-center gap-x-4 gap-y-1 px-6 py-8 text-sm text-muted-foreground lg:px-8 xl:px-0",
        className,
      )}
    >
      <span>
        © {new Date().getFullYear()} {BRAND_NAME}
      </span>
      <a
        href={OPEN_SOURCE_NOTICES_URL}
        target="_blank"
        rel="noopener noreferrer"
        className="hover:text-foreground"
      >
        Open source notices
      </a>
      {SUPPORT_EMAIL ? (
        <a href={`mailto:${SUPPORT_EMAIL}`} className="hover:text-foreground">
          Contact us
        </a>
      ) : null}
    </footer>
  );
}
