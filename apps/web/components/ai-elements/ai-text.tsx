"use client";

import { memo, useMemo, type ComponentProps } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";

type AiTextProps = Omit<
  ComponentProps<typeof Streamdown>,
  "rehypePlugins" | "linkSafety" | "plugins"
> & {
  /** Raw HTML in the text is read as markup. When false it shows as text. */
  rawHtml?: boolean;
};

type HastNode = {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
};

type SanitizeSchema = {
  tagNames?: string[];
  attributes?: Record<string, unknown>;
};

const [sanitizePlugin, sanitizeSchema] = defaultRehypePlugins.sanitize as [
  unknown,
  SanitizeSchema,
];

const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const DROPPED_TAGS = new Set([
  "audio",
  "canvas",
  "embed",
  "iframe",
  "image",
  "link",
  "math",
  "meta",
  "noscript",
  "object",
  "script",
  "source",
  "style",
  "svg",
  "template",
  "track",
  "video",
]);
const NO_LINK_MODAL = { enabled: false };
const TRANSPARENT_TAGS = new Set(["picture"]);
const URL_PROPERTIES = new Set([
  "action",
  "background",
  "data",
  "formaction",
  "ping",
  "poster",
  "style",
]);

/**
 * The one view of text an AI wrote. A picture shows its alt text and nothing is
 * fetched, also while the text is still arriving. Links open in a new tab
 * without a referrer and only for http, https and mailto.
 */
export const AiText = memo(
  ({ rawHtml = true, allowedTags, ...props }: AiTextProps) => {
    const rehypePlugins = useMemo(
      () => buildRehypePlugins({ rawHtml, allowedTags }),
      [rawHtml, allowedTags],
    );

    return (
      <Streamdown
        {...props}
        allowedTags={allowedTags}
        linkSafety={NO_LINK_MODAL}
        rehypePlugins={rehypePlugins}
      />
    );
  },
);

AiText.displayName = "AiText";

function buildRehypePlugins({
  rawHtml,
  allowedTags,
}: {
  rawHtml: boolean;
  allowedTags: Record<string, string[]> | undefined;
}) {
  const schema = allowedTags
    ? {
        ...sanitizeSchema,
        tagNames: [
          ...(sanitizeSchema.tagNames ?? []),
          ...Object.keys(allowedTags),
        ],
        attributes: { ...sanitizeSchema.attributes, ...allowedTags },
      }
    : sanitizeSchema;
  return [
    ...(rawHtml ? [defaultRehypePlugins.raw] : []),
    [sanitizePlugin, schema],
    [picturesAsText, { customTags: Object.keys(allowedTags ?? {}) }],
    defaultRehypePlugins.harden,
  ] as ComponentProps<typeof Streamdown>["rehypePlugins"];
}

function picturesAsText({ customTags }: { customTags: string[] }) {
  const custom = new Set(customTags);
  return (tree: HastNode) => {
    showPicturesAsText(tree, custom);
  };
}

function showPicturesAsText(parent: HastNode, customTags: Set<string>) {
  if (!parent.children) return;

  const children: HastNode[] = [];
  for (const child of parent.children) {
    if (child.type !== "element" || !child.tagName) {
      children.push(child);
      continue;
    }

    const tag = child.tagName.toLowerCase();
    if (customTags.has(tag)) {
      showPicturesAsText(child, customTags);
      children.push(child);
      continue;
    }

    if (DROPPED_TAGS.has(tag)) continue;

    if (tag === "img") {
      const alt = child.properties?.alt;
      if (typeof alt === "string" && alt.trim()) {
        children.push({
          type: "element",
          tagName: "span",
          properties: { className: ["text-muted-foreground"] },
          children: [{ type: "text", value: alt }],
        });
      }
      continue;
    }

    showPicturesAsText(child, customTags);

    if (TRANSPARENT_TAGS.has(tag)) {
      children.push(...(child.children ?? []));
      continue;
    }

    if (tag === "a") {
      const href = child.properties?.href;
      if (!isLinkUrl(href)) {
        children.push(...(child.children ?? []));
        continue;
      }
    }

    child.properties = cleanProperties(tag, child.properties);
    children.push(child);
  }

  parent.children = children;
}

function cleanProperties(tag: string, properties: HastNode["properties"]) {
  const cleaned: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(properties ?? {})) {
    if (isUrlProperty(name, value, tag)) continue;
    cleaned[name] = value;
  }

  if (tag === "a") {
    cleaned.target = "_blank";
    cleaned.rel = ["noopener", "noreferrer"];
  }

  return cleaned;
}

function isUrlProperty(name: string, value: unknown, tag: string) {
  const lower = name.toLowerCase();
  if (tag === "a" && lower === "href") return false;
  if (
    URL_PROPERTIES.has(lower) ||
    lower.includes("src") ||
    lower.endsWith("href")
  ) {
    return true;
  }
  return typeof value === "string" && /url\s*\(/i.test(value);
}

function isLinkUrl(href: unknown) {
  if (typeof href !== "string") return false;
  try {
    return LINK_PROTOCOLS.has(new URL(href).protocol);
  } catch {
    return false;
  }
}
