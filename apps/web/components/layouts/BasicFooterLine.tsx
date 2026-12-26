import { cn } from "@/utils";
import {
  BRAND_NAME,
  OPEN_SOURCE_NOTICES_URL,
  SUPPORT_EMAIL,
} from "@/utils/branding";

// English only, like the pages that use it, so it needs no message catalog.
export function BasicFooterLine({ className }: { className?: string }) {
  return (
    <footer
      className={cn(
        "flex flex-wrap items-center justify-center gap-x-4 gap-y-1 py-8 text-sm text-muted-foreground",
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
