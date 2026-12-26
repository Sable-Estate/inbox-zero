"use client";

import { memo, useMemo, type ComponentProps } from "react";
import { defaultRehypePlugins, Streamdown } from "streamdown";
import { withoutLoadingDeclarations } from "@/utils/email/loading-css";

type AiTextProps = Omit<
  ComponentProps<typeof Streamdown>,
  "rehypePlugins" | "plugins" | "urlTransform"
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

const DROPPED_TAGS = new Set([
  "audio",
  "embed",
  "iframe",
  "image",
  "link",
  "meta",
  "object",
  "source",
  "style",
  "svg",
  "track",
  "video",
]);
const LOADING_PROPERTIES = new Set(["background", "ping", "poster"]);

/**
 * Streamdown with one more step: a picture shows as its alt text and nothing
 * the text names is fetched, also while the text is still arriving.
 */
export const AiText = memo(
  ({
    rawHtml = true,
    allowedTags,
    // These can't be handed in: they would change what the text may fetch.
    plugins: _plugins,
    rehypePlugins: _rehypePlugins,
    urlTransform: _urlTransform,
    ...props
  }: AiTextProps) => {
    const rehypePlugins = useMemo(
      () => buildRehypePlugins({ rawHtml, allowedTags }),
      [rawHtml, allowedTags],
    );

    return (
      <Streamdown
        {...props}
        allowedTags={allowedTags}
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
  return (tree: HastNode) => showPicturesAsText(tree, custom);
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

    if (tag === "picture") {
      children.push(...(child.children ?? []));
      continue;
    }

    child.properties = cleanProperties(child.properties);
    children.push(child);
  }

  parent.children = children;
}

function cleanProperties(properties: HastNode["properties"]) {
  const cleaned: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(properties ?? {})) {
    const lower = name.toLowerCase();
    if (lower.includes("src") || LOADING_PROPERTIES.has(lower)) continue;

    if (lower === "style" && typeof value === "string") {
      const style = withoutLoadingDeclarations(value);
      if (style.trim()) cleaned[name] = style;
      continue;
    }
    cleaned[name] = value;
  }
  return cleaned;
}
