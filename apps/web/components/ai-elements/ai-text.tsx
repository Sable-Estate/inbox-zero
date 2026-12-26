"use client";

import { memo, useId, useMemo, type ComponentProps } from "react";
import Link from "next/link";
import { useLingui } from "@lingui/react/macro";
import {
  defaultComponents,
  defaultRehypePlugins,
  Streamdown,
  type LinkSafetyConfig,
} from "streamdown";
import { cn } from "@/utils/index";

type AiTextProps = Omit<
  ComponentProps<typeof Streamdown>,
  "rehypePlugins" | "linkSafety" | "plugins" | "urlTransform"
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

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this finds
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const LINK_SAFETY: LinkSafetyConfig = {
  enabled: true,
  onLinkCheck: (url) => url.toLowerCase().startsWith("mailto:"),
};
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
 * fetched, also while the text is still arriving. An outside link shows its
 * full address in Streamdown's window before the page opens; links inside the
 * app and footnotes open in the same tab.
 */
export const AiText = memo(
  ({
    rawHtml = true,
    allowedTags,
    components,
    translations,
    // These can't be handed in: they would change what the text may fetch or link to.
    plugins: _plugins,
    rehypePlugins: _rehypePlugins,
    urlTransform: _urlTransform,
    linkSafety: _linkSafety,
    ...props
  }: AiTextProps) => {
    const { t } = useLingui();
    const idPrefix = useId().replace(/:/g, "");
    const rehypePlugins = useMemo(
      () => buildRehypePlugins({ rawHtml, allowedTags, idPrefix }),
      [rawHtml, allowedTags, idPrefix],
    );
    const windowTexts = useMemo(
      () => ({
        close: t`Close`,
        copied: t`Copied`,
        copyLink: t`Copy link`,
        externalLinkWarning: t`You're about to visit an external website.`,
        openExternalLink: t`Open external link?`,
        openLink: t`Open link`,
      }),
      [t],
    );
    const mergedComponents = useMemo(
      () => ({ a: AiLink, ...components }),
      [components],
    );
    const mergedTranslations = useMemo(
      () => ({ ...windowTexts, ...translations }),
      [windowTexts, translations],
    );

    return (
      <Streamdown
        {...props}
        allowedTags={allowedTags}
        components={mergedComponents}
        linkSafety={LINK_SAFETY}
        rehypePlugins={rehypePlugins}
        translations={mergedTranslations}
      />
    );
  },
);

AiText.displayName = "AiText";

function buildRehypePlugins({
  rawHtml,
  allowedTags,
  idPrefix,
}: {
  rawHtml: boolean;
  allowedTags: Record<string, string[]> | undefined;
  idPrefix: string;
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
    [picturesAsText, { customTags: Object.keys(allowedTags ?? {}), idPrefix }],
    defaultRehypePlugins.harden,
  ] as ComponentProps<typeof Streamdown>["rehypePlugins"];
}

function picturesAsText({
  customTags,
  idPrefix,
}: {
  customTags: string[];
  idPrefix: string;
}) {
  const custom = new Set(customTags);
  return (tree: HastNode) => {
    showPicturesAsText(tree, custom);
    prefixIds(tree, idPrefix);
  };
}

// Every answer on a page numbers its footnotes the same way, so each one gets
// ids of its own and its links stay inside it.
function prefixIds(tree: HastNode, prefix: string) {
  const ids = new Set<string>();
  visit(tree, (node) => {
    const id = node.properties?.id;
    if (typeof id === "string") ids.add(id);
  });
  if (!ids.size) return;

  const prefixed = (id: string) => `${prefix}-${id}`;
  visit(tree, (node) => {
    const properties = node.properties;
    if (!properties) return;

    if (typeof properties.id === "string") {
      properties.id = prefixed(properties.id);
    }
    const href = properties.href;
    if (typeof href === "string" && ids.has(href.slice(1)) && href[0] === "#") {
      properties.href = `#${prefixed(href.slice(1))}`;
    }
    const describedBy = properties.ariaDescribedBy;
    if (Array.isArray(describedBy)) {
      properties.ariaDescribedBy = describedBy.map((id) =>
        typeof id === "string" && ids.has(id) ? prefixed(id) : id,
      );
    }
  });
}

function visit(node: HastNode, visitor: (node: HastNode) => void) {
  visitor(node);
  for (const child of node.children ?? []) visit(child, visitor);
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
      const content = child.children ?? [];
      if (!isLinkUrl(child.properties?.href)) {
        children.push(...content);
        continue;
      }
      if (!hasContent(content)) continue;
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

  const href = cleaned.href;
  if (tag === "a" && typeof href === "string" && !isAppLink(href)) {
    cleaned.href = outsideAddress(href);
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

// The window shows this address, so it has to be the one a browser opens: it
// reads `//host`, `/\\host` and `/<tab>/host` as another site.
function outsideAddress(href: string) {
  try {
    const url = new URL(href, "https://outside.invalid");
    return url.hostname === "outside.invalid" ? href : url.href;
  } catch {
    return href;
  }
}

function isLinkUrl(href: unknown) {
  if (typeof href !== "string") return false;
  if (isAppLink(href)) return true;
  try {
    return LINK_PROTOCOLS.has(
      new URL(href, "https://outside.invalid").protocol,
    );
  } catch {
    return false;
  }
}

function hasContent(nodes: HastNode[]): boolean {
  return nodes.some((node) =>
    node.type === "text" ? !!node.value?.trim() : node.type === "element",
  );
}

// A browser reads `/\\host` and `/<tab>/host` like `//host`, so these are outside.
function isAppLink(href: string | undefined) {
  if (!href) return false;
  if (href.startsWith("#")) return true;
  return /^\/(?![/\\])/.test(href) && !CONTROL_CHARACTERS.test(href);
}

function AiLink(props: ComponentProps<typeof defaultComponents.a>) {
  if (!isAppLink(props.href)) return <defaultComponents.a {...props} />;

  const {
    node: _node,
    target: _target,
    rel: _rel,
    className,
    children,
    ...rest
  } = props;
  const linkClassName = cn(
    "wrap-anywhere font-medium text-primary underline",
    className,
  );

  if (rest.href?.startsWith("#")) {
    return (
      <a {...rest} className={linkClassName}>
        {children}
      </a>
    );
  }

  return (
    <Link
      {...rest}
      href={rest.href ?? ""}
      prefetch={false}
      className={linkClassName}
    >
      {children}
    </Link>
  );
}
