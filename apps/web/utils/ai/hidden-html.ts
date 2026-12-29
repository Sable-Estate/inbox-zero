import { load, type CheerioAPI } from "cheerio";
import {
  blend,
  contrastRatio,
  parseAttributeColor,
  parseColor,
  type Rgba,
} from "@/utils/ai/css-color";
import { readableText } from "@/utils/ai/readable-text";

type AnyNode = Parameters<CheerioAPI["contains"]>[0];
type ElementNode = Extract<
  AnyNode,
  { name: string; attribs: Record<string, string> }
>;
type Declarations = Map<string, string>;
type ParsedDeclarations = {
  declarations: Declarations;
  important: Set<string>;
};
// null: not set. "unknown": set to something we cannot compare (image,
// gradient, variable, form control), so text on it always stays.
type PaintState = Rgba | "unknown" | null;
type Paint = {
  color: PaintState;
  background: PaintState;
  tinyText: boolean;
  invisible: boolean;
  // A rule that is not applied may colour this text, so the colours are not
  // compared.
  colorDoubt: boolean;
};
type Compound = {
  tag: string;
  classes: string[];
  id?: string;
  attributes: Array<{ name: string; operator?: string; value?: string }>;
};
type Combinator = " " | ">" | "+" | "~";
type Selector = { compounds: Compound[]; combinators: Combinator[] };
type StyleRule = ParsedDeclarations & {
  specificity: number;
  order: number;
  selector: Selector;
  paints: boolean;
  mayShow: boolean;
  // A rule that may not apply, for instance inside a media query.
  maybe: boolean;
  tier: number;
  source: string;
};
type Bucket = StyleRule[];
type ParsedRule = ParsedDeclarations & { selector: string; maybe?: boolean };
type StackItem = {
  node: AnyNode;
  paint: Paint;
  depth: number;
  anchor: ParentNode;
};
type ParentNode = { children: AnyNode[] };
type Linked = { prev: AnyNode | null; next: AnyNode | null };

export const MIN_HIDDEN_PIECE_LENGTH = 8;

const NO_DECLARATIONS: Declarations = new Map();
const MAX_STYLE_LENGTH = 300_000;
const MAX_INLINE_STYLE_LENGTH = 300_000;
const MAX_VALUE_LENGTH = 2000;
const MAX_STYLE_RULES = 5000;
// By kind of rule: it hides, it does something else, it only colours.
const MAX_RULE_COMPARISONS = [3_000_000, 1_000_000, 1_000_000];
const MAX_SIMPLE_CHECKS = [2_000_000, 1_500_000, 1_500_000];
const MAX_MATCH_STEPS = 1000;
const MAX_ATTRIBUTE_LENGTH = 1000;
const MAX_SELECTOR_PARTS = 8;
const MAX_SELECTOR_LENGTH = 1000;
const MAX_NESTING = 300;
const MAX_HIDDEN_PIECES = 1000;
const MAX_HIDDEN_PIECE_LENGTH = 50_000;
const MAX_AT_RULE_DEPTH = 3;
const SAME_COLOR_CONTRAST = 1.1;
const SAME_COLOR_DISTANCE = 40;
const INVISIBLE_ALPHA = 0.02;
const WHITE: Rgba = { r: 255, g: 255, b: 255, a: 1 };
export const REMOVED_TAGS = new Set([
  "script",
  "style",
  "head",
  "title",
  "desc",
  "template",
  "datalist",
  "iframe",
  "noframes",
  "noembed",
  "meta",
  "link",
  "noscript",
  "rp",
]);
// Elements a browser does not show unless the page asks for it.
export const HIDDEN_BY_DEFAULT = new Set(
  "area base datalist dialog link meta noembed noframes noscript param rp source template title track".split(
    " ",
  ),
);
const IMPLIED_TAGS = new Set([
  "html",
  "head",
  "body",
  "tbody",
  "thead",
  "tfoot",
]);
const SYSTEM_COLORS = new Set(
  "activetext buttonborder buttonface buttontext canvas canvastext field fieldtext graytext highlight highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext window windowtext windowframe activeborder activecaption appworkspace background buttonhighlight buttonshadow captiontext inactiveborder inactivecaption inactivecaptiontext infobackground infotext menu menutext scrollbar threeddarkshadow threedface threedhighlight threedlightshadow threedshadow accentcolor accentcolortext".split(
    " ",
  ),
);
const FORM_CONTROLS = new Set(["button", "select", "textarea", "option"]);
const TABLE_PARTS = new Set(["td", "th", "tr", "tbody", "thead", "tfoot"]);
const INLINE_TAGS = new Set([
  "span",
  "a",
  "b",
  "i",
  "u",
  "em",
  "strong",
  "font",
  "small",
  "big",
  "code",
  "s",
  "label",
  "abbr",
  "cite",
  "mark",
  "sub",
  "sup",
  "q",
]);
const BOX_DISPLAYS = new Set([
  "block",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "flow-root",
  "list-item",
]);
const RELEVANT_PROPERTIES = new Set([
  "display",
  "visibility",
  "font-size",
  "font",
  "opacity",
  "position",
  "left",
  "right",
  "top",
  "bottom",
  "inset",
  "inset-inline",
  "inset-inline-start",
  "inset-inline-end",
  "inset-block",
  "inset-block-start",
  "inset-block-end",
  "margin",
  "margin-left",
  "margin-top",
  "margin-inline",
  "margin-inline-start",
  "margin-block",
  "margin-block-start",
  "text-indent",
  "text-shadow",
  "transform",
  "translate",
  "scale",
  "clip",
  "clip-path",
  "height",
  "width",
  "max-height",
  "max-width",
  "min-height",
  "min-width",
  "overflow",
  "overflow-x",
  "overflow-y",
  "color",
  "-webkit-text-fill-color",
  "background",
  "background-color",
  "background-image",
]);
const STYLESHEET_HIDING_PROPERTIES = new Set([
  "display",
  "visibility",
  "opacity",
]);
const OFFSET_PROPERTIES = [
  "text-indent",
  "margin-left",
  "margin-top",
  "margin-inline-start",
  "margin-block-start",
];
const POSITIONED_OFFSET_PROPERTIES = [
  "left",
  "right",
  "top",
  "bottom",
  "inset-inline-start",
  "inset-inline-end",
  "inset-block-start",
  "inset-block-end",
];
const OFFSET_SHORTHANDS = ["margin", "margin-inline", "margin-block"];
const POSITIONED_OFFSET_SHORTHANDS = ["inset", "inset-inline", "inset-block"];
const LENGTH_PROPERTIES = new Set([
  "height",
  "width",
  "max-height",
  "max-width",
  "min-height",
  "min-width",
  "left",
  "right",
  "top",
  "bottom",
  "margin-left",
  "margin-top",
  "text-indent",
]);
const COLOR_PROPERTIES = new Set([
  "color",
  "background-color",
  "-webkit-text-fill-color",
]);
const DISPLAY_VALUES = new Set([
  "none",
  "block",
  "inline",
  "inline-block",
  "flex",
  "inline-flex",
  "grid",
  "inline-grid",
  "table",
  "inline-table",
  "table-row",
  "table-cell",
  "table-row-group",
  "table-header-group",
  "table-footer-group",
  "table-column",
  "table-column-group",
  "table-caption",
  "list-item",
  "contents",
  "flow-root",
  "flow",
  "run-in",
  "ruby",
  "inherit",
  "initial",
  "unset",
  "revert",
]);
const VISIBILITY_VALUES = new Set([
  "visible",
  "hidden",
  "collapse",
  "inherit",
  "initial",
  "unset",
  "revert",
]);
const BACKGROUND_KEYWORDS = new Set([
  "repeat",
  "no-repeat",
  "repeat-x",
  "repeat-y",
  "space",
  "round",
  "left",
  "right",
  "top",
  "bottom",
  "center",
  "scroll",
  "fixed",
  "local",
  "cover",
  "contain",
  "auto",
  "none",
  "border-box",
  "padding-box",
  "content-box",
  "text",
]);
const ABSOLUTE_FONT_SIZES =
  /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|xxx-large|initial|unset)$/;
const ATTRIBUTE_SELECTOR =
  /\[\s*([\w-]+)\s*(?:([~|^$*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]\s]*)))?\s*(?:[is]\s*)?\]/g;
const SIMPLE_COMPOUND = /^(\*|[a-z][a-z0-9-]*)?((?:[.#][\w-]+)*)$/i;
const IGNORED_PSEUDO = /:(?:hover|active|focus|visited|target)|::/i;
const FUNCTION_VALUE = /\b(?:calc|var|min|max|clamp|env)\(/;
const LENGTH_VALUE =
  /^(?:-?\d*\.?\d+(?:[a-z%]+)?|auto|none|inherit|initial|unset|revert|normal|fit-content|max-content|min-content)$/;

/** The html without what a reader never sees, and the text that was taken out. */
export function removeHiddenHtml(html: string): {
  html: string;
  hiddenText: string[];
} {
  const $ = load(html, { xml: { xmlMode: false } });
  const sheet = collectStyleSheet($);

  const removals: AnyNode[] = [];
  const unwraps = new Set<AnyNode>();
  const anchorsToFlatten = new Set<ParentNode>();
  const stack: StackItem[] = [];
  const root = $.root().get(0) as unknown as ParentNode | undefined;
  if (root) {
    const page: Paint = {
      color: null,
      background: null,
      tinyText: false,
      invisible: false,
      colorDoubt: sheet.rootDoubt,
    };
    pushChildren(
      stack,
      root as unknown as AnyNode,
      sheet.pageDeclarations.size > 0
        ? paintFor(
            { name: "body", attribs: {} } as ElementNode,
            sheet.pageDeclarations,
            page,
          )
        : page,
      0,
      root,
    );
  }

  while (stack.length > 0) {
    const { node, paint, depth, anchor } = stack.pop()!;

    if (node.type === "comment") {
      removals.push(node);
      continue;
    }

    if (node.type === "text") {
      node.data = readableText(withEdgeSpaces(node.data));
      if (
        node.data.trim() &&
        (paint.tinyText || paint.invisible || isSameAsBackground(paint))
      ) {
        removals.push(node);
      }
      continue;
    }

    if (!isElement(node)) continue;

    if (
      REMOVED_TAGS.has(node.name) ||
      "hidden" in node.attribs ||
      (node.name === "dialog" && !("open" in node.attribs))
    ) {
      removals.push(node);
      continue;
    }

    const { declarations, colorDoubt } = sheet.declarationsFor(node);
    if (
      isHiddenByDeclarations(node, declarations) ||
      isHiddenImage(node, declarations) ||
      (node.name === "input" && node.attribs.type === "hidden")
    ) {
      removals.push(node);
      continue;
    }

    let childPaint = changesPaint(node, declarations, paint)
      ? paintFor(node, declarations, paint)
      : paint;
    if (colorDoubt && !childPaint.colorDoubt) {
      childPaint = { ...childPaint, colorDoubt: true };
    }
    if (childPaint.invisible) {
      if (node.name === "img") {
        removals.push(node);
        continue;
      }
      if (node.name === "a") Reflect.deleteProperty(node.attribs, "href");
    }

    // Markup nested far deeper than any page is flattened so that every later
    // step can walk it.
    const tooDeep = depth >= MAX_NESTING;
    if (tooDeep) {
      unwraps.add(node);
      anchorsToFlatten.add(anchor);
    }
    pushChildren(
      stack,
      node,
      childPaint,
      tooDeep ? depth : depth + 1,
      tooDeep ? anchor : (node as unknown as ParentNode),
    );
  }

  const hiddenText = collectHiddenText(removals);
  detach(removals);
  for (const anchor of anchorsToFlatten) flatten(anchor, unwraps);

  return { html: $.root().html() ?? "", hiddenText };
}

// A zero-width space at the edge of a text sits between two elements, where a
// reader sees a space, unless it follows part of an address.
function withEdgeSpaces(data: string) {
  if (!data.includes("\u200B")) return data;
  let start = 0;
  while (data[start] === "\u200B") start++;
  let end = data.length;
  while (end > start && data[end - 1] === "\u200B") end--;
  const lead = start > 0 ? " " : "";
  if (end === data.length) return lead + data.slice(start);
  const tail = data.slice(Math.max(start, end - 80), end);
  const insideAddress = /[/@]\S*$/.test(tail);
  return lead + data.slice(start, end) + (insideAddress ? "" : " ");
}

function pushChildren(
  stack: StackItem[],
  parent: AnyNode | undefined,
  paint: Paint,
  depth: number,
  anchor: ParentNode,
) {
  if (!parent || !("children" in parent)) return;
  const children = parent.children as AnyNode[];
  // Reversed, so nodes are visited in document order.
  for (let index = children.length - 1; index >= 0; index--) {
    stack.push({ node: children[index], paint, depth, anchor });
  }
}

function isElement(node: AnyNode): node is ElementNode {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

function collectHiddenText(removals: AnyNode[]) {
  const pieces: string[] = [];
  for (const node of removals) {
    if (pieces.length >= MAX_HIDDEN_PIECES) break;
    if (node.type === "comment") continue;
    if (isElement(node) && REMOVED_TAGS.has(node.name)) continue;
    const text = textOf(node).replace(/\s+/g, " ").trim();
    if (text.length > 0) {
      pieces.push(text.slice(0, MAX_HIDDEN_PIECE_LENGTH));
    }
  }
  return pieces;
}

// Class and id names with characters that a selector can only write escaped
// are compared in one spelling.
function encodeName(name: string) {
  return /[^\w-]/.test(name)
    ? name.replace(
        /[^\w-]/gu,
        (character) => `__x${character.codePointAt(0)}__`,
      )
    : name;
}

function encodeSelectorEscapes(selector: string) {
  if (!selector.includes("\\")) return selector;
  return selector.replace(
    /\\(?:([0-9a-f]{1,6})\s?|([\s\S]))/gi,
    (_match, hex: string | undefined, character: string | undefined) => {
      const code = hex ? Number.parseInt(hex, 16) : character?.codePointAt(0);
      if (!code || code > 0x10_ff_ff) return "";
      const text = String.fromCodePoint(code);
      return /^[\w-]$/.test(text) ? text : `__x${code}__`;
    },
  );
}

function scanDocument(root: AnyNode | undefined) {
  const styles: ElementNode[] = [];
  const classes = new Set<string>();
  const ids = new Set<string>();
  const tags = new Set<string>();
  const stack: AnyNode[] = root ? [root] : [];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isElement(node)) {
      tags.add(node.name);
      if (node.name === "style") styles.push(node);
      if (node.attribs.id) ids.add(encodeName(node.attribs.id));
      if (node.attribs.class) {
        for (const name of node.attribs.class.split(/\s+/))
          classes.add(encodeName(name));
      }
    }
    if ("children" in node) {
      const children = node.children as AnyNode[];
      for (let index = children.length - 1; index >= 0; index--) {
        stack.push(children[index]);
      }
    }
  }
  return { styles, classes, ids, tags };
}

function canApply(
  selector: Selector,
  present: { classes: Set<string>; ids: Set<string>; tags: Set<string> },
) {
  return selector.compounds.every(
    (compound) =>
      (compound.tag === "*" ||
        present.tags.has(compound.tag) ||
        IMPLIED_TAGS.has(compound.tag)) &&
      compound.classes.every((name) => present.classes.has(name)) &&
      (!compound.id || present.ids.has(compound.id)),
  );
}

function textOf(root: AnyNode, maxLength = MAX_HIDDEN_PIECE_LENGTH) {
  const parts: string[] = [];
  const stack: AnyNode[] = [root];
  let length = 0;
  while (stack.length > 0 && length < maxLength) {
    const node = stack.pop()!;
    if (node.type === "text") {
      parts.push(node.data);
      length += node.data.length;
    } else if ("children" in node) {
      const children = node.children as AnyNode[];
      for (let index = children.length - 1; index >= 0; index--) {
        stack.push(children[index]);
      }
    }
  }
  return parts.join(" ");
}

// One pass per parent: removing nodes one by one is quadratic on flat markup.
function detach(removals: AnyNode[]) {
  const byParent = new Map<ParentNode, Set<AnyNode>>();
  for (const node of removals) {
    const parent = node.parent as unknown as ParentNode | null;
    if (!parent) continue;
    const set = byParent.get(parent) ?? new Set<AnyNode>();
    set.add(node);
    byParent.set(parent, set);
  }

  for (const [parent, removed] of byParent) {
    relink(
      parent,
      parent.children.filter((child) => !removed.has(child)),
    );
  }
}

// Takes the wrappers out of deeply nested markup in one pass, so the children
// of every wrapper end up directly in the nearest element that stays.
function flatten(anchor: ParentNode, wrappers: Set<AnyNode>) {
  const flat: AnyNode[] = [];
  const stack: AnyNode[] = [...anchor.children].reverse();
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (!wrappers.has(node)) {
      flat.push(node);
      continue;
    }
    const children = (node as unknown as ParentNode).children;
    for (let index = children.length - 1; index >= 0; index--) {
      stack.push(children[index]);
    }
  }
  for (const node of flat) {
    (node as unknown as { parent: unknown }).parent = anchor;
  }
  relink(anchor, flat);
}

function relink(parent: ParentNode, children: AnyNode[]) {
  parent.children = children;
  children.forEach((child, index) => {
    const linked = child as unknown as Linked;
    linked.prev = children[index - 1] ?? null;
    linked.next = children[index + 1] ?? null;
  });
}

function collectStyleSheet($: CheerioAPI) {
  const document = scanDocument($.root().get(0));
  const parsedRules: ParsedRule[] = [];
  const touched = new Set<string>();
  const colored = new Set<string>();

  for (const element of document.styles) {
    const applies = classifyMedia(element.attribs.media?.toLowerCase() ?? "");
    if (applies === "never") continue;
    const css = textOf(element, MAX_STYLE_LENGTH);
    for (const rule of parseStyleRules(css, 0, applies === "maybe")) {
      parsedRules.push(rule);
    }
  }

  const candidates: StyleRule[] = [];
  const pageRules: StyleRule[] = [];
  // The same rule written twice decides nothing the later one does not.
  const lastOfKind = new Map<string, number>();
  parsedRules.forEach((parsed, order) => {
    lastOfKind.set(ruleKey(parsed), order);
  });
  parsedRules.forEach((parsed, order) => {
    if (lastOfKind.get(ruleKey(parsed)) !== order) return;
    const source = parsed.selector.replace(/:(?:any-)?link\b/g, "[href]");
    if (source.length > MAX_SELECTOR_LENGTH) {
      noteLeftOut([{ ...parsed, selector: "*" }], touched, colored);
      return;
    }
    if (IGNORED_PSEUDO.test(source)) return;
    const paints = hasPaintProperty(parsed.declarations);
    const mayShow = parsed.maybe
      ? !isPaintOnly(parsed)
      : mayShowAgain(parsed.declarations);
    // A rule that may not apply matters only where it shows or colours.
    if (parsed.maybe && !paints && !mayShow) return;
    const selector = parseSelector(source);
    if (!selector) {
      noteLeftOut([{ ...parsed, selector: source }], touched, colored);
      return;
    }
    // A rule that names a class, id or tag the email never uses cannot apply.
    if (!canApply(selector, document)) return;
    // A rule for a page or table body that the markup leaves out.
    const last = selector.compounds[selector.compounds.length - 1];
    const forAbsentPage =
      selector.compounds.length === 1 &&
      isPlainTag(last, ["html", "body"]) &&
      !document.tags.has(last.tag);
    if (forAbsentPage && paints && parsed.maybe) colored.add("<*>");
    const rule: StyleRule = {
      declarations: parsed.declarations,
      important: parsed.important,
      specificity: 0,
      order,
      selector,
      paints,
      mayShow,
      maybe: Boolean(parsed.maybe),
      tier: tierOf(parsed, paints),
      source,
    };
    if (forAbsentPage && !parsed.maybe) pageRules.push(rule);
    candidates.push(rule);
  });

  // Rules that can hide come first, so rules that only colour use what is
  // left of the limit.
  const ranked = [...candidates].sort(
    (a, b) =>
      a.tier - b.tier ||
      Number(namesTag(a)) - Number(namesTag(b)) ||
      a.order - b.order,
  );
  const kept = ranked.slice(0, MAX_STYLE_RULES);
  for (const rule of kept) rule.specificity = specificityOf(rule.source);
  noteLeftOut(
    ranked.slice(MAX_STYLE_RULES).map((rule) => ({
      selector: rule.source,
      declarations: rule.declarations,
    })),
    touched,
    colored,
  );
  for (const tag of ["html", "body"]) {
    if (colored.has(`<${tag}>`) && !document.tags.has(tag)) colored.add("<*>");
  }

  const buckets: Array<Map<string, Bucket>> = [new Map(), new Map(), new Map()];
  for (const rule of kept.sort((a, b) => a.order - b.order)) {
    const last = rule.selector.compounds[rule.selector.compounds.length - 1];
    const key = last.id
      ? `#${last.id}`
      : last.classes[0]
        ? `.${last.classes[0]}`
        : `<${last.tag}>`;
    const tierBuckets = buckets[rule.tier];
    const bucket = tierBuckets.get(key);
    if (bucket) bucket.push(rule);
    else tierBuckets.set(key, [rule]);
  }

  const inlineStyles = new Map<string, ParsedDeclarations>();
  const comparisons = [0, 0, 0, 0, 0, 0];
  const simpleChecks = [0, 0, 0, 0, 0, 0];

  function keysOf(element: ElementNode) {
    const keys = [`<${element.name}>`, "<*>"];
    if (element.attribs.id) keys.push(`#${encodeName(element.attribs.id)}`);
    for (const name of element.attribs.class?.split(/\s+/) ?? []) {
      if (name) keys.push(`.${encodeName(name)}`);
    }
    return keys;
  }

  function isNamedBy(keys: string[], names: Set<string>) {
    return names.size > 0 && keys.some((key) => names.has(key));
  }

  function inlineDeclarations(style: string | undefined) {
    if (!style) return null;
    const cached = inlineStyles.get(style);
    if (cached) return cached;
    const parsed = parseDeclarations(style.slice(0, MAX_INLINE_STYLE_LENGTH));
    inlineStyles.set(style, parsed);
    return parsed;
  }

  function declarationsFor(element: ElementNode) {
    const inline = inlineDeclarations(element.attribs.style);
    const keys = keysOf(element);
    const matching: StyleRule[] = [];
    let colorDoubt = isNamedBy(keys, colored);
    let skippedShow = false;

    const consider = (bucket: Bucket | undefined, slot: number) => {
      if (!bucket) return;
      const tier = slot >> 1;
      for (const rule of bucket) {
        const { compounds } = rule.selector;
        if (compounds.length === 1) {
          if (++simpleChecks[slot] > MAX_SIMPLE_CHECKS[tier]) {
            skippedShow ||= rule.mayShow;
            colorDoubt ||= rule.paints;
          } else if (matchesCompound(element, compounds[0])) {
            matching.push(rule);
          }
          continue;
        }
        if (comparisons[slot] > MAX_RULE_COMPARISONS[tier]) {
          skippedShow ||= rule.mayShow;
          colorDoubt ||= rule.paints;
          continue;
        }
        const budget = { steps: MAX_MATCH_STEPS };
        if (matchesSelector(element, rule.selector, budget)) {
          matching.push(rule);
        }
        comparisons[slot] += 1 + MAX_MATCH_STEPS - budget.steps;
      }
    };
    buckets.forEach((tierBuckets, tier) => {
      if (tierBuckets.size === 0) return;
      // Rules for a class or an id are counted apart from rules for a tag.
      for (const key of keys) {
        consider(
          tierBuckets.get(key),
          tier * 2 + (key.startsWith("<") ? 0 : 1),
        );
      }
    });

    if (matching.length === 0) {
      return {
        declarations: inline?.declarations ?? NO_DECLARATIONS,
        colorDoubt,
      };
    }
    matching.sort((a, b) => a.specificity - b.specificity || a.order - b.order);
    if (matching.some((rule) => rule.maybe && rule.paints)) colorDoubt = true;

    const uncertain = skippedShow || isNamedBy(keys, touched);
    const certain = matching.filter((rule) => !rule.maybe);
    const declarations = cascade(certain, inline, uncertain);
    // A rule that may not apply is tried both ways; what differs is not known.
    if (matching.some((rule) => rule.maybe && rule.mayShow)) {
      const wider = cascade(
        matching.filter((rule) => !rule.maybe || rule.mayShow),
        inline,
        uncertain,
      );
      for (const property of new Set([
        ...declarations.keys(),
        ...wider.keys(),
      ])) {
        if (wider.get(property) !== declarations.get(property)) {
          declarations.delete(property);
        }
      }
    }
    return { declarations, colorDoubt };
  }

  return {
    declarationsFor,
    rootDoubt: colored.has("<*>"),
    // What the page itself sets when the markup has no html or body element.
    pageDeclarations: cascade(pageRules, null, false),
  };
}

function cascade(
  rules: StyleRule[],
  inline: ParsedDeclarations | null,
  ignoreHiding: boolean,
) {
  const result: Declarations = new Map();
  const important = new Set<string>();
  const apply = (property: string, value: string, isImportant: boolean) => {
    if (important.has(property) && !isImportant) return;
    result.delete(property);
    result.set(property, value);
    if (isImportant) important.add(property);
  };
  for (const rule of rules) {
    for (const [property, value] of rule.declarations) {
      if (ignoreHiding && STYLESHEET_HIDING_PROPERTIES.has(property)) continue;
      apply(property, value, rule.important.has(property));
    }
  }
  if (inline) {
    for (const [property, value] of inline.declarations) {
      apply(property, value, inline.important.has(property));
    }
  }
  return result;
}

// Rules we do not apply may show an element again or colour it, so the
// elements they name keep the text that other rules would hide.
function noteLeftOut(
  rules: Array<{ selector: string; declarations: Declarations }>,
  touched: Set<string>,
  colored: Set<string>,
) {
  for (const { selector, declarations } of rules) {
    if (mayShowAgain(declarations)) touched.add(keyOfLastCompound(selector));
    if (hasPaintProperty(declarations))
      colored.add(keyOfLastCompound(selector));
  }
}

const bodyKeys = new WeakMap<Declarations, string>();

function ruleKey(rule: ParsedRule) {
  let body = bodyKeys.get(rule.declarations);
  if (body === undefined) {
    body = `${[...rule.declarations].join(";")}|${[...rule.important].join(",")}`;
    bodyKeys.set(rule.declarations, body);
  }
  return `${rule.maybe ? "?" : ""}${rule.selector}{${body}}`;
}

function splitSelectorList(text: string) {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index];
    if (character === "(" || character === "[") depth++;
    else if ((character === ")" || character === "]") && depth > 0) depth--;
    else if (character === "," && depth === 0) {
      parts.push(text.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// The class, id or tag that the last part of a selector names; "<*>" when it
// cannot be told.
function keyOfLastCompound(selector: string) {
  if (selector.length > MAX_SELECTOR_LENGTH) return "<*>";
  if (selector.trim() === ":root") return "<html>";
  const stripped = selector
    .replace(/\[[^\]]*\]/g, "")
    .replace(/::?[\w-]+\((?:[^()]|\([^()]*\))*\)/g, "")
    .replace(/::?[\w-]+/g, "");
  if (/[()*]/.test(stripped)) return "<*>";
  const tail =
    stripped
      .trim()
      .split(/[\s>+~]+/)
      .pop() ?? "";
  const id = /#([\w-]+)/.exec(tail);
  if (id) return `#${id[1]}`;
  const name = /\.([\w-]+)/.exec(tail);
  if (name) return `.${name[1]}`;
  const tag = /^[a-z][\w-]*/i.exec(tail);
  return tag ? `<${tag[0].toLowerCase()}>` : "<*>";
}

// 0: a rule with a value that hides; 1: other rules that are not only about
// colour; 2: rules about colour only.
function namesTag(rule: StyleRule) {
  const last = rule.selector.compounds[rule.selector.compounds.length - 1];
  return !last.id && last.classes.length === 0;
}

function tierOf(rule: ParsedRule, paints: boolean) {
  if (paints && isPaintOnly(rule)) return 2;
  return !rule.maybe && canHideByValue(rule.declarations) ? 0 : 1;
}

function canHideByValue(declarations: Declarations) {
  if (firstToken(declarations.get("display")) === "none") return true;
  const visibility = declarations.get("visibility");
  if (visibility === "hidden" || visibility === "collapse") return true;
  const opacity = Number.parseFloat(declarations.get("opacity") ?? "");
  if (Number.isFinite(opacity) && opacity <= INVISIBLE_ALPHA) return true;
  const size = declarations.get("font-size");
  if (size && isTinyFontSize(size) === true) return true;
  const font = declarations.get("font");
  if (font && fontShorthandIsTiny(font) === true) return true;
  return (
    isFarOffScreen(declarations) ||
    isClippedAway(declarations) ||
    ["height", "width", "max-height", "max-width"].some((property) =>
      isZeroSize(declarations.get(property)),
    )
  );
}

function isPaintOnly(rule: { declarations: Declarations }) {
  return ![...rule.declarations.keys()].some(
    (property) =>
      !(
        property.startsWith("background") ||
        property === "color" ||
        property === "-webkit-text-fill-color"
      ),
  );
}

// True when a rule can set display, visibility or opacity to something that
// shows the element.
function mayShowAgain(declarations: Declarations) {
  for (const property of STYLESHEET_HIDING_PROPERTIES) {
    const value = declarations.get(property);
    if (value === undefined) continue;
    if (property === "display" && firstToken(value) === "none") continue;
    if (property === "visibility" && /^(?:hidden|collapse)$/.test(value))
      continue;
    if (property === "opacity") {
      const opacity = Number.parseFloat(value);
      if (Number.isFinite(opacity) && opacity <= INVISIBLE_ALPHA) continue;
    }
    return true;
  }
  return false;
}

const MEDIA_PART =
  /^(?:(only|not)\s+)?(all|screen|print|speech|tty|tv|projection|handheld|braille|embossed|aural)\b(.*)$/;

// Whether a media query holds on a screen: always, never, or depends on its
// size and settings.
function classifyMedia(query: string): "always" | "never" | "maybe" {
  const parts = query
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return "always";
  const results = parts.map(classifyMediaPart);
  if (results.includes("always")) return "always";
  return results.every((result) => result === "never") ? "never" : "maybe";
}

function classifyMediaPart(part: string): "always" | "never" | "maybe" {
  let negated = false;
  let type = "all";
  let rest = part;
  const typed = MEDIA_PART.exec(part);
  if (typed) {
    negated = typed[1] === "not";
    type = typed[2];
    rest = typed[3];
  } else if (!part.startsWith("(")) {
    return "maybe";
  }
  if (/\b(?:or|not)\b/.test(rest)) return "maybe";
  // Only conditions joined by "and" are read; anything else is left to doubt.
  const conditions = [...rest.matchAll(/\(([^()]*)\)/g)];
  const joiners = rest
    .replace(/\([^()]*\)/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  const expected = Math.max(0, conditions.length - (typed ? 0 : 1));
  if (joiners.length !== expected || joiners.some((word) => word !== "and")) {
    return "maybe";
  }

  const onScreen = type === "all" || type === "screen";
  let result: "always" | "never" | "maybe" = onScreen ? "always" : "never";
  if (onScreen) {
    for (const condition of conditions) {
      const outcome = classifyCondition(condition[1]);
      if (outcome === "never") {
        result = "never";
        break;
      }
      if (outcome !== "always") result = "maybe";
    }
  }
  if (!negated) return result;
  if (result === "maybe") return "maybe";
  return result === "always" ? "never" : "always";
}

function classifyCondition(condition: string): "always" | "never" | "unknown" {
  const feature =
    /^\s*(max|min)-(?:device-)?width\s*:\s*(\d*\.?\d+)(px|em|rem)?\s*$/.exec(
      condition,
    );
  const range =
    /^\s*(?:device-)?width\s*(<=|<|>=|>)\s*(\d*\.?\d+)(px|em|rem)?\s*$/.exec(
      condition,
    );
  let upper: boolean;
  let amount: number;
  let unit: string | undefined;
  if (feature) {
    upper = feature[1] === "max";
    amount = Number(feature[2]);
    unit = feature[3];
  } else if (range) {
    upper = range[1].startsWith("<");
    amount = Number(range[2]);
    unit = range[3];
  } else {
    return "unknown";
  }
  if (!unit && amount !== 0) return "unknown";
  const pixels = amount * (unit === "em" || unit === "rem" ? 16 : 1);
  if (upper)
    return pixels < 100 ? "never" : pixels >= 5000 ? "always" : "unknown";
  return pixels > 20_000 ? "never" : pixels <= 200 ? "always" : "unknown";
}

const CERTAIN_SUPPORTS_PROPERTIES = new Set([
  "display",
  "visibility",
  "opacity",
  "font-size",
  "color",
  "background-color",
]);

// A single `(property: value)` test: whether the browser knows the value, or
// null when the test is more than that.
function supportsOutcome(query: string): "yes" | "no" | "maybe" {
  const text = query.trim();
  if (text.length > 200 || !text.startsWith("(") || !text.endsWith(")"))
    return "maybe";
  const inner = text.slice(1, -1);
  const separator = inner.indexOf(":");
  if (separator === -1 || /[()]/.test(inner)) return "maybe";
  const property = inner.slice(0, separator).trim().toLowerCase();
  const value = inner
    .slice(separator + 1)
    .trim()
    .toLowerCase();
  if (!CERTAIN_SUPPORTS_PROPERTIES.has(property) || !value) return "maybe";
  return isValidValue(property, value) ? "yes" : "no";
}

function parseStyleRules(
  css: string,
  depth: number,
  maybe: boolean,
): ParsedRule[] {
  const text = stripCssComments(css).replace(/<!--|-->/g, " ");
  const rules: ParsedRule[] = [];
  let position = 0;

  while (position < text.length) {
    const open = text.indexOf("{", position);
    if (open === -1) break;
    const prelude = text.slice(position, open);
    const selectorText = prelude
      .slice(Math.max(prelude.lastIndexOf(";"), prelude.lastIndexOf("}")) + 1)
      .trim();

    if (selectorText.startsWith("@")) {
      const end = skipBlock(text, open);
      const inner = text.slice(open + 1, Math.max(open + 1, end - 1));
      const name = /^@([\w-]+)/.exec(selectorText)?.[1]?.toLowerCase();
      const query = selectorText.replace(/^@[\w-]+/, "").toLowerCase();
      position = end;

      let conditional = false;
      if (name === "media") {
        const applies = classifyMedia(query);
        if (applies === "never") continue;
        conditional = applies === "maybe";
      } else if (name === "supports") {
        const outcome = supportsOutcome(query);
        if (outcome === "no") continue;
        conditional = outcome === "maybe";
      } else if (name !== "layer") {
        continue;
      }
      // A block nested too deep is left out, and what it may show or colour
      // is kept as a rule that may not apply.
      if (depth >= MAX_AT_RULE_DEPTH) {
        for (const rule of looseRules(inner)) rules.push(rule);
        continue;
      }
      for (const rule of parseStyleRules(
        inner,
        depth + 1,
        maybe || conditional,
      ))
        rules.push(rule);
      continue;
    }

    const close = text.indexOf("}", open);
    const end = close === -1 ? text.length : close;
    const body = parseDeclarations(text.slice(open + 1, end), true);
    position = end + 1;
    if (body.declarations.size === 0) continue;

    for (const selector of new Set(splitSelectorList(selectorText))) {
      const trimmed = selector.trim();
      if (!trimmed) continue;
      rules.push({
        selector: encodeSelectorEscapes(trimmed),
        declarations: body.declarations,
        important: body.important,
        maybe,
      });
    }
  }

  return rules;
}

// The rules of a block that is not read as a whole.
function looseRules(text: string): ParsedRule[] {
  const rules: ParsedRule[] = [];
  let position = 0;
  while (position < text.length) {
    const open = text.indexOf("{", position);
    if (open === -1) break;
    const close = text.indexOf("}", open);
    if (close === -1) break;
    const inner = text.slice(open + 1, close);
    if (inner.includes("{")) {
      position = open + 1;
      continue;
    }
    const selectors = text.slice(position, open);
    position = close + 1;
    const { declarations, important } = parseDeclarations(inner, true);
    if (declarations.size === 0) continue;
    for (const selector of splitSelectorList(selectors)) {
      if (selector.trim()) {
        rules.push({
          selector: encodeSelectorEscapes(selector.trim()),
          declarations,
          important,
          maybe: true,
        });
      }
    }
  }
  return rules;
}

function stripCssComments(css: string) {
  if (!css.includes("/*")) return css;
  let result = "";
  let position = 0;
  while (position < css.length) {
    const start = css.indexOf("/*", position);
    if (start === -1) {
      result += css.slice(position);
      break;
    }
    result += css.slice(position, start);
    const end = css.indexOf("*/", start + 2);
    if (end === -1) break;
    position = end + 2;
  }
  return result;
}

function skipBlock(text: string, open: number) {
  let depth = 0;
  for (let index = open; index < text.length; index++) {
    if (text[index] === "{") depth++;
    else if (text[index] === "}") {
      depth--;
      if (depth === 0) return index + 1;
    }
  }
  return text.length;
}

function parseDeclarations(
  style: string,
  onlyRelevant = false,
): ParsedDeclarations {
  const declarations: Declarations = new Map();
  const important = new Set<string>();

  for (const declaration of stripCssComments(style).split(";")) {
    const separator = declaration.indexOf(":");
    if (separator === -1) continue;
    const property = unescapeCss(
      declaration.slice(0, separator).trim(),
    ).toLowerCase();
    if (onlyRelevant && !RELEVANT_PROPERTIES.has(property)) continue;
    let value = unescapeCss(declaration.slice(separator + 1).trim());
    if (!value || value.length > MAX_VALUE_LENGTH) continue;
    value = value.toLowerCase();

    const bang = value.lastIndexOf("!");
    const isImportant =
      bang !== -1 && /^!\s*important$/.test(value.slice(bang).trim());
    if (isImportant) value = value.slice(0, bang).trim();
    if (!value || !isValidValue(property, value)) continue;
    if (important.has(property) && !isImportant) continue;
    declarations.delete(property);
    declarations.set(property, value);
    if (isImportant) important.add(property);
  }

  return { declarations, important };
}

function unescapeCss(value: string) {
  if (!value.includes("\\")) return value;
  return value.replace(
    /\\([0-9a-f]{1,6})\s?|\\(.)/gi,
    (_match, hex: string | undefined, character: string | undefined) => {
      if (character) return character;
      const code = Number.parseInt(hex ?? "", 16);
      return code > 0 && code <= 0x10_ff_ff ? String.fromCodePoint(code) : "";
    },
  );
}

// A browser ignores a declaration with a value it does not know and keeps the
// one before it.
function isValidValue(property: string, value: string) {
  if (FUNCTION_VALUE.test(value)) return true;
  if (property === "display") {
    const words = value.split(/\s+/);
    return words.length <= 2 && words.every((word) => DISPLAY_VALUES.has(word));
  }
  if (property === "visibility") return VISIBILITY_VALUES.has(value);
  if (property === "opacity") {
    return /^(?:\d*\.?\d+%?|inherit|initial|unset|revert)$/.test(value);
  }
  if (property === "font-size") {
    return (
      LENGTH_VALUE.test(value) ||
      ABSOLUTE_FONT_SIZES.test(value) ||
      /^(?:smaller|larger)$/.test(value)
    );
  }
  if (COLOR_PROPERTIES.has(property)) {
    return (
      parseColor(value) !== null ||
      SYSTEM_COLORS.has(value) ||
      /^(?:inherit|initial|unset|revert|currentcolor|[a-z-]+\()/.test(value)
    );
  }
  if (LENGTH_PROPERTIES.has(property)) return LENGTH_VALUE.test(value);
  return true;
}

function hasPaintProperty(declarations: Declarations) {
  return [...declarations.keys()].some(
    (property) => property.startsWith("background") || property === "color",
  );
}

function parseSelector(text: string): Selector | null {
  const tokens: string[] = [];
  let buffer = "";
  let brackets = 0;
  for (const character of text.trim()) {
    if (character === "[") brackets++;
    else if (character === "]" && brackets > 0) brackets--;
    if (brackets === 0 && /[\s>+~]/.test(character)) {
      if (buffer) tokens.push(buffer);
      buffer = "";
      tokens.push(/\s/.test(character) ? " " : character);
      continue;
    }
    buffer += character;
  }
  if (buffer) tokens.push(buffer);

  const compounds: Compound[] = [];
  const combinators: Combinator[] = [];
  let pending: Combinator | null = null;

  for (const token of tokens) {
    if (token === " ") {
      if (compounds.length > 0 && !pending) pending = " ";
      continue;
    }
    if (token === ">" || token === "+" || token === "~") {
      if (compounds.length === 0 || (pending && pending !== " ")) return null;
      pending = token;
      continue;
    }
    const compound = parseCompound(token);
    if (!compound) return null;
    if (compounds.length > 0) combinators.push(pending ?? " ");
    pending = null;
    compounds.push(compound);
  }

  if (compounds.length === 0 || (pending && pending !== " ")) return null;
  dropImpliedTableBody(compounds, combinators);
  return compounds.length > MAX_SELECTOR_PARTS
    ? null
    : { compounds, combinators };
}

// Markup without a tbody still has one in a browser, so a plain tbody in a
// selector says nothing about the markup.
function dropImpliedTableBody(
  compounds: Compound[],
  combinators: Combinator[],
) {
  for (let index = compounds.length - 2; index >= 0; index--) {
    const { tag, classes, id, attributes } = compounds[index];
    if (tag !== "tbody" || classes.length > 0 || id || attributes.length > 0) {
      continue;
    }
    compounds.splice(index, 1);
    combinators.splice(index, 1);
  }
}

function parseCompound(token: string): Compound | null {
  if (!token) return null;
  const attributes = [...token.matchAll(ATTRIBUTE_SELECTOR)].map((match) => ({
    name: match[1].toLowerCase(),
    operator: match[2],
    value: match[3] ?? match[4] ?? match[5],
  }));
  const match = SIMPLE_COMPOUND.exec(token.replace(ATTRIBUTE_SELECTOR, ""));
  if (!match) return null;
  const rest = match[2] ?? "";
  const ids = [...rest.matchAll(/#([\w-]+)/g)].map((part) => part[1]);
  if (ids.length > 1) return null;
  return {
    tag: (match[1] ?? "*").toLowerCase(),
    classes: [...rest.matchAll(/\.([\w-]+)/g)].map((part) => part[1]),
    id: ids[0],
    attributes,
  };
}

function matchesCompound(element: ElementNode, compound: Compound) {
  if (compound.tag !== "*" && compound.tag !== element.name) return false;
  if (compound.id && encodeName(element.attribs.id ?? "") !== compound.id)
    return false;
  for (const { name, operator, value } of compound.attributes) {
    const actual = element.attribs[name];
    if (actual === undefined) return false;
    if (value !== undefined && !matchesAttribute(actual, operator, value))
      return false;
  }
  if (compound.classes.length === 0) return true;
  const present = classText(element);
  return compound.classes.every((className) =>
    present.includes(` ${className} `),
  );
}

function matchesAttribute(
  actual: string,
  operator: string | undefined,
  expected: string,
) {
  const text = actual.slice(0, MAX_ATTRIBUTE_LENGTH).toLowerCase();
  const value = expected.toLowerCase();
  switch (operator) {
    case "^=":
      return value !== "" && text.startsWith(value);
    case "$=":
      return value !== "" && text.endsWith(value);
    case "*=":
      return value !== "" && text.includes(value);
    case "~=":
      return value !== "" && text.split(/\s+/).includes(value);
    case "|=":
      return text === value || text.startsWith(`${value}-`);
    default:
      return text === value;
  }
}

const classTexts = new WeakMap<ElementNode, string>();

function classText(element: ElementNode) {
  let text = classTexts.get(element);
  if (text === undefined) {
    const names = (element.attribs.class ?? "").split(/\s+/).filter(Boolean);
    text = ` ${names.map(encodeName).join(" ")} `;
    classTexts.set(element, text);
  }
  return text;
}

function matchesSelector(
  element: ElementNode,
  selector: Selector,
  budget: { steps: number },
) {
  const last = selector.compounds.length - 1;
  if (!matchesCompound(element, selector.compounds[last])) return false;
  return last === 0 || matchesAncestors(element, selector, last - 1, budget);
}

function isPlainTag(compound: Compound, tags: string[]) {
  return (
    tags.includes(compound.tag) &&
    compound.classes.length === 0 &&
    !compound.id &&
    compound.attributes.length === 0
  );
}

// The step budget stops nested markup from making a long selector explode.
function matchesAncestors(
  element: ElementNode,
  selector: Selector,
  index: number,
  budget: { steps: number },
): boolean {
  const compound = selector.compounds[index];
  const combinator = selector.combinators[index];
  if (combinator === "+" || combinator === "~") {
    let sibling = previousElement(element, budget);
    while (sibling) {
      if (--budget.steps < 0) return false;
      if (
        matchesCompound(sibling, compound) &&
        (index === 0 || matchesAncestors(sibling, selector, index - 1, budget))
      ) {
        return true;
      }
      if (combinator === "+") return false;
      sibling = previousElement(sibling, budget);
    }
    return false;
  }
  const direct = combinator === ">";
  let ancestor = element.parent as AnyNode | null;

  while (ancestor && isElement(ancestor)) {
    if (--budget.steps < 0) return false;
    if (
      matchesCompound(ancestor, compound) &&
      (index === 0 || matchesAncestors(ancestor, selector, index - 1, budget))
    ) {
      return true;
    }
    if (direct && ancestor.name !== "tbody") return false;
    ancestor = ancestor.parent as AnyNode | null;
  }
  // The html and body elements exist in a browser even when the markup
  // leaves them out.
  return selector.compounds
    .slice(0, index + 1)
    .every((part) => isPlainTag(part, ["html", "body"]));
}

function previousElement(element: ElementNode, budget: { steps: number }) {
  let node = (element as unknown as Linked).prev;
  while (node && !isElement(node)) {
    if (--budget.steps < 0) return null;
    node = (node as unknown as Linked).prev;
  }
  return node as ElementNode | null;
}

function specificityOf(selector: string) {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length;
  const classes = (selector.match(/\.[\w-]+|\[[^\]]*\]|:[\w-]+/g) ?? []).length;
  const tags = (selector.match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return ids * 10_000 + classes * 100 + tags;
}

function isHiddenByDeclarations(
  element: ElementNode,
  declarations: Declarations,
) {
  if (declarations.size === 0) return false;

  if (firstToken(declarations.get("display")) === "none") return true;
  const opacity = Number.parseFloat(declarations.get("opacity") ?? "");
  if (Number.isFinite(opacity) && opacity <= INVISIBLE_ALPHA) return true;
  return (
    isFarOffScreen(declarations) ||
    isClippedAway(declarations) ||
    isCollapsedBox(element, declarations)
  );
}

function firstToken(value: string | undefined) {
  return value?.trim().split(/\s+/, 1)[0] ?? "";
}

function splitValues(value: string | undefined) {
  if (!value) return [];
  const parts: string[] = [];
  let depth = 0;
  let start = -1;
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (character === "(") depth++;
    else if (character === ")" && depth > 0) depth--;
    const isSpace =
      character === " " ||
      character === "\t" ||
      character === "\n" ||
      character === "\r" ||
      character === "\f";
    if (isSpace && depth === 0) {
      if (start !== -1) {
        parts.push(value.slice(start, index));
        start = -1;
      }
    } else if (start === -1) {
      start = index;
    }
  }
  if (start !== -1) parts.push(value.slice(start));
  return parts;
}

function singleCalcTerm(value: string) {
  const calc = /^calc\(\s*([^()]*?)\s*\)$/.exec(value);
  return calc ? calc[1] : value;
}

const PIXELS_PER_UNIT: Record<string, number> = {
  px: 1,
  pt: 4 / 3,
  pc: 16,
  em: 16,
  rem: 16,
  ex: 8,
  ch: 8,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  vw: 10,
  vh: 10,
  vmin: 10,
  vmax: 10,
};

function toPixels(value: string | undefined): number | null {
  const text = singleCalcTerm(value?.trim() ?? "");
  const match = /^(-?\d*\.?\d+)([a-z]+)?$/.exec(text);
  if (!match) return null;
  const amount = Number.parseFloat(match[1]);
  if (!match[2]) return amount === 0 ? 0 : null;
  const factor = PIXELS_PER_UNIT[match[2]];
  return factor === undefined ? null : amount * factor;
}

function toPercent(value: string | undefined): number | null {
  const match = /^(-?\d*\.?\d+)%$/.exec(singleCalcTerm(value?.trim() ?? ""));
  return match ? Number.parseFloat(match[1]) : null;
}

function isZeroSize(value: string | undefined) {
  const token = firstToken(value);
  return toPixels(token) === 0 || toPercent(token) === 0;
}

// null: the size follows the parent's, so nothing changes.
function isTinyFontSize(value: string): boolean | null {
  const token = singleCalcTerm(firstToken(value));
  if (ABSOLUTE_FONT_SIZES.test(token)) return false;
  const match = /^(-?\d*\.?\d+)(px|pt|em|rem|%|vw|vh|vmin|vmax|[a-z]+)?$/.exec(
    token,
  );
  if (!match) return null;
  const amount = Number.parseFloat(match[1]);
  const unit = match[2];
  if (amount <= 0) return true;
  if (unit === "%") return amount <= 5 ? true : null;
  if (unit === "em") return amount <= 0.1 ? true : null;
  const pixels = toPixels(token);
  return pixels === null ? false : pixels <= 1;
}

function fontShorthandIsTiny(value: string): boolean | null {
  for (const token of splitValues(value)) {
    if (ABSOLUTE_FONT_SIZES.test(token)) return false;
    const size = /^(-?\d*\.?\d+(?:[a-z]+|%))(?:\/.*)?$/.exec(token);
    if (size) return isTinyFontSize(size[1]);
  }
  return /^0(?:\/|\s|$)/.test(value) ? true : null;
}

function isOffScreenToken(token: string) {
  const pixels = toPixels(token);
  if (pixels !== null) return pixels <= -1000 || pixels >= 5000;
  const percent = toPercent(token);
  return percent !== null && Math.abs(percent) >= 500;
}

function isFarOffScreen(declarations: Declarations) {
  const positioned = ["absolute", "fixed", "relative", "sticky"].includes(
    firstToken(declarations.get("position")),
  );
  const single = positioned
    ? [...OFFSET_PROPERTIES, ...POSITIONED_OFFSET_PROPERTIES]
    : OFFSET_PROPERTIES;
  for (const property of single) {
    if (isOffScreenToken(firstToken(declarations.get(property)))) return true;
  }

  const shorthands = positioned
    ? [...OFFSET_SHORTHANDS, ...POSITIONED_OFFSET_SHORTHANDS]
    : OFFSET_SHORTHANDS;
  for (const property of shorthands) {
    if (splitValues(declarations.get(property)).some(isOffScreenToken))
      return true;
  }

  const translate = splitValues(declarations.get("translate"));
  if (translate.some(isOffScreenToken)) return true;
  const scale = splitValues(declarations.get("scale"));
  if (scale.length > 0 && scale.every(isNearZeroNumber)) return true;

  const transform = declarations.get("transform");
  if (!transform) return false;
  for (const match of transform.matchAll(/(\w+)\(([^)]*)\)/g)) {
    const name = match[1];
    const args = match[2].split(",").map((part) => part.trim());
    if (name.startsWith("translate") && args.some(isOffScreenToken))
      return true;
    if (name.startsWith("scale") && args.every(isNearZeroNumber)) return true;
    if (
      name === "matrix" &&
      args.length === 6 &&
      ((isNearZeroNumber(args[0]) && isNearZeroNumber(args[3])) ||
        isOffScreenToken(args[4]) ||
        isOffScreenToken(args[5]))
    )
      return true;
  }
  return false;
}

function isNearZeroNumber(value: string) {
  const amount = Number.parseFloat(value);
  return Number.isFinite(amount) && Math.abs(amount) <= 0.01;
}

function isClippedAway(declarations: Declarations) {
  const position = firstToken(declarations.get("position"));
  const clip = declarations.get("clip");
  const rect = clip && /^rect\(([^)]*)\)/.exec(clip);
  if (rect && (position === "absolute" || position === "fixed")) {
    const sides = rect[1]
      .split(/[\s,]+/)
      .filter(Boolean)
      .map(toPixels);
    if (sides.length === 4 && sides.every((side) => side !== null)) {
      const [top, right, bottom, left] = sides as number[];
      if (top >= bottom || left >= right) return true;
    }
  }

  const clipPath = declarations.get("clip-path");
  if (!clipPath) return false;
  const inset = /^inset\(([^)]*)\)/.exec(clipPath);
  if (inset) {
    const sides = inset[1]
      .split(/\s+round\s+/)[0]
      .split(/\s+/)
      .filter(Boolean);
    if (sides.some((side) => (toPixels(side) ?? 0) >= 1000)) return true;
    const [top, right = top, bottom = top, left = right] = sides.map(toPercent);
    if (top !== null && bottom !== null && top + bottom >= 100) return true;
    if (left !== null && right !== null && left + right >= 100) return true;
  }
  const polygon = /^polygon\(([^)]*)\)/.exec(clipPath);
  if (polygon) {
    const points = polygon[1]
      .split(",")
      .map((point) => point.trim().replace(/\s+/g, " "))
      .filter((point) => !/^(?:nonzero|evenodd)$/.test(point));
    if (points.length > 0 && points.every((point) => point === points[0]))
      return true;
  }
  return /^(?:circle|ellipse)\(\s*0(?:px|%)?\s*(?:0(?:px|%)?\s*)?(?:at|\))/.test(
    clipPath,
  );
}

function isCollapsedBox(element: ElementNode, declarations: Declarations) {
  const clipsOverflow = ["overflow", "overflow-x", "overflow-y"].some(
    (property) =>
      /^(?:hidden|clip)$/.test(firstToken(declarations.get(property))),
  );
  if (!clipsOverflow || ignoresBoxSize(element, declarations)) return false;

  const declared = (property: string) =>
    firstToken(declarations.get(property)) !== "";
  // A minimum size of anything but zero keeps the box open.
  const open = (property: string) =>
    declared(property) && !isZeroSize(declarations.get(property));
  const flat =
    !open("min-height") &&
    (isZeroSize(declarations.get("height")) ||
      (isZeroSize(declarations.get("max-height")) && !declared("height")));
  const narrow =
    !open("min-width") &&
    (isZeroSize(declarations.get("width")) ||
      (isZeroSize(declarations.get("max-width")) && !declared("width")));
  if (flat || narrow) return true;

  const size = (property: string) =>
    toPixels(firstToken(declarations.get(property)));
  const boxHeight = size("height") ?? size("max-height");
  const boxWidth = size("width") ?? size("max-width");
  return (
    boxHeight !== null && boxWidth !== null && boxHeight <= 1 && boxWidth <= 1
  );
}

// Table cells grow to their content and inline text has no box of its own.
function ignoresBoxSize(element: ElementNode, declarations: Declarations) {
  if (!TABLE_PARTS.has(element.name) && !INLINE_TAGS.has(element.name))
    return false;
  return !BOX_DISPLAYS.has(firstToken(declarations.get("display")));
}

function isHiddenImage(element: ElementNode, declarations: Declarations) {
  if (element.name !== "img") return false;
  const isZero = (attribute: string | undefined) =>
    attribute !== undefined && Number.parseFloat(attribute) === 0;
  return (
    isZero(element.attribs.width) ||
    isZero(element.attribs.height) ||
    isZeroSize(declarations.get("width")) ||
    isZeroSize(declarations.get("height"))
  );
}

function changesPaint(
  element: ElementNode,
  declarations: Declarations,
  inherited: Paint,
) {
  if (declarations.size > 0 || FORM_CONTROLS.has(element.name)) return true;
  const { attribs } = element;
  if (attribs.bgcolor || attribs.background) return true;
  if (element.name === "font" && (attribs.color || attribs.size)) return true;
  if (element.name === "body" && attribs.text) return true;
  return (
    element.name === "a" && Boolean(attribs.href) && inherited.color !== null
  );
}

function paintFor(
  element: ElementNode,
  declarations: Declarations,
  inherited: Paint,
): Paint {
  let { color, background, tinyText, invisible } = inherited;
  const { colorDoubt } = inherited;

  const attributeColor =
    element.name === "font"
      ? element.attribs.color
      : element.name === "body"
        ? element.attribs.text
        : undefined;
  if (attributeColor) color = toPaintState(parseAttributeColor(attributeColor));
  // The size attribute of a font element sets a size of its own.
  if (element.name === "font" && element.attribs.size) tinyText = false;
  // Only a link with a destination takes the browser's link colour.
  if (element.name === "a" && element.attribs.href) color = null;

  let layerImage =
    Boolean(element.attribs.background) || FORM_CONTROLS.has(element.name);
  let layerColor: PaintState = element.attribs.bgcolor
    ? toBackgroundState(
        parseAttributeColor(element.attribs.bgcolor),
        background,
      )
    : null;
  const hasTextFill = declarations.has("-webkit-text-fill-color");

  for (const [property, value] of declarations) {
    switch (property) {
      case "color":
        if (value !== "inherit" && !hasTextFill)
          color = toPaintState(parseColor(value));
        break;
      case "-webkit-text-fill-color":
        color = toPaintState(parseColor(value));
        break;
      case "background-image":
        layerImage = value !== "none";
        break;
      case "background-color":
        if (value !== "inherit")
          layerColor = toBackgroundState(parseColor(value), background);
        break;
      case "background": {
        const parsed = parseBackground(value);
        layerImage = parsed.hasImage;
        if (parsed.unknown) layerColor = "unknown";
        else
          layerColor = parsed.color
            ? toBackgroundState(parsed.color, background)
            : null;
        break;
      }
      case "font-size": {
        const tiny = isTinyFontSize(value);
        if (tiny !== null) tinyText = tiny;
        break;
      }
      case "font": {
        const tiny = fontShorthandIsTiny(value);
        if (tiny !== null) tinyText = tiny;
        break;
      }
      case "visibility":
        if (value === "hidden" || value === "collapse") invisible = true;
        else if (value === "visible") invisible = false;
        break;
      default:
        break;
    }
  }

  // Text that is placed over other content, or that carries its own shadow,
  // can be read on any background.
  const overlay = ["absolute", "fixed"].includes(
    firstToken(declarations.get("position")),
  );
  const shadow = firstToken(declarations.get("text-shadow"));
  if (layerImage || overlay || (shadow !== "" && shadow !== "none")) {
    background = "unknown";
  } else if (layerColor !== null) background = layerColor;

  return { color, background, tinyText, invisible, colorDoubt };
}

function toPaintState(color: Rgba | null): PaintState {
  return color ?? "unknown";
}

// A background that does not paint leaves the one behind it showing; a
// see-through one is mixed with it.
function toBackgroundState(color: Rgba | null, behind: PaintState): PaintState {
  if (!color) return "unknown";
  if (color.a <= INVISIBLE_ALPHA) return null;
  if (color.a >= 1) return color;
  if (behind === "unknown") return "unknown";
  return blend(color, behind ?? WHITE);
}

// Inferring from colours only happens where every rule that can apply is
// known: a rule that is not understood may paint the text or its background.
function isSameAsBackground(paint: Paint) {
  const { color, background } = paint;
  if (!color || color === "unknown" || background === "unknown") return false;
  if (color.a <= INVISIBLE_ALPHA) return true;
  if (paint.colorDoubt) return false;

  const behind = background ?? WHITE;
  const shown = color.a < 1 ? blend(color, behind) : color;
  return (
    contrastRatio(shown, behind) <= SAME_COLOR_CONTRAST &&
    distance(shown, behind) <= SAME_COLOR_DISTANCE
  );
}

function distance(a: Rgba, b: Rgba) {
  return Math.max(
    Math.abs(a.r - b.r),
    Math.abs(a.g - b.g),
    Math.abs(a.b - b.b),
  );
}

function parseBackground(value: string) {
  let color: Rgba | null = null;
  let unknown = false;
  let hasImage = false;

  for (const token of splitValues(value)) {
    if (
      /^(?:url|image-set|(?:-[a-z]+-)?(?:repeating-)?(?:linear|radial|conic)-gradient)\(/.test(
        token,
      )
    ) {
      hasImage = true;
      continue;
    }
    if (BACKGROUND_KEYWORDS.has(token) || token === "/") continue;
    if (/^-?\d*\.?\d+(?:[a-z%]+)?$/.test(token)) continue;
    const parsed = parseColor(token);
    if (parsed) color = parsed;
    else unknown = true;
  }
  return { color, unknown, hasImage };
}
