"use client";

import { memo, type JSX } from "react";
import { defaultRehypePlugins, Streamdown, type ExtraProps } from "streamdown";
import { cn } from "@/utils/index";

// Without its `raw` plugin Streamdown shows HTML as the text it is.
const REHYPE_PLUGINS = [
  defaultRehypePlugins.sanitize,
  defaultRehypePlugins.harden,
];

const SAFE_URL_SCHEMES = new Set(["http:", "https:", "mailto:"]);

function safeUrl(url: string): string | undefined {
  try {
    // A relative URL (no scheme) parses against this base as "http:",
    // which is fine — it can't be javascript:/data: either way.
    const parsed = new URL(url, "https://internal-path.example");
    return SAFE_URL_SCHEMES.has(parsed.protocol) ? url : undefined;
  } catch {
    return;
  }
}

/**
 * Renders saved-output text, which an AI app may have supplied: raw HTML
 * stays visible text, no javascript:/data: link works, and no picture is ever fetched —
 * only its alt text shows. Other Streamdown callers (components/ai-elements/
 * response.tsx) are unrelated and keep their own settings.
 */
export const SavedOutputText = memo(({ text }: { text: string }) => (
  <Streamdown
    className={cn("size-full [&>*:first-child]:mt-0 [&>*:last-child]:mb-0")}
    rehypePlugins={REHYPE_PLUGINS}
    urlTransform={(url: string) => safeUrl(url)}
    components={{
      a: ({
        href,
        children,
        ...props
      }: JSX.IntrinsicElements["a"] & ExtraProps) => {
        const safe = typeof href === "string" ? safeUrl(href) : undefined;
        if (!safe) return <span>{children}</span>;
        return (
          <a {...props} href={safe} target="_blank" rel="noopener noreferrer">
            {children}
          </a>
        );
      },
      img: ({ alt }: JSX.IntrinsicElements["img"] & ExtraProps) => (
        <span className="text-muted-foreground">{alt}</span>
      ),
    }}
  >
    {text}
  </Streamdown>
));

SavedOutputText.displayName = "SavedOutputText";
