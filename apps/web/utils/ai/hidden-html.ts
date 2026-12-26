import { load, type CheerioAPI } from "cheerio";
import {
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
// null: not set. "unknown": set to something we cannot compare (image,
// gradient, variable, partial transparency), so text on it always stays.
type PaintState = Rgba | "unknown" | null;
type Paint = {
  color: PaintState;
  background: PaintState;
  tinyText: boolean;
  invisible: boolean;
};
type Compound = { tag: string; classes: string[]; id?: string };
type Selector = { compounds: Compound[]; combinators: Array<" " | ">"> };
type StyleRule = {
  declarations: Declarations;
  important: Set<string>;
  specificity: number;
  order: number;
  selector: Selector;
};
type ParsedRule = {
  selector: string;
  declarations: Declarations;
  important: Set<string>;
};
type ParentNode = { children: AnyNode[] };
type Linked = { prev: AnyNode | null; next: AnyNode | null };

const NO_DECLARATIONS: Declarations = new Map();
const MAX_STYLE_LENGTH = 300_000;
const MAX_STYLE_RULES = 5000;
const MAX_HIDDEN_PIECES = 100;
const MAX_HIDDEN_PIECE_LENGTH = 2000;
const MAX_AT_RULE_DEPTH = 3;
const SAME_COLOR_TOLERANCE = 10;
const INVISIBLE_ALPHA = 0.02;
const REMOVED_TAGS = new Set([
  "script",
  "style",
  "head",
  "title",
  "template",
  "meta",
  "link",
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
  "margin",
  "margin-left",
  "margin-top",
  "text-indent",
  "transform",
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
  "run-in",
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
const SIMPLE_COMPOUND = /^(\*|[a-z][a-z0-9-]*)?((?:[.#][\w-]+)*)$/i;
const IGNORED_PSEUDO = /:(?:hover|active|focus|visited|link|target)|::/i;
const AFFECTS_COLOR = /(?:^|[\s;{])(?:background|color)[\w-]*\s*:/i;

/** The html without what a reader never sees, and the text that was taken out. */
export function removeHiddenHtml(html: string): {
  html: string;
  hiddenText: string[];
} {
  const $ = load(html, { xml: { xmlMode: false } });
  const sheet = collectStyleSheet($);

  const removals: AnyNode[] = [];
  const stack: Array<{ node: AnyNode; paint: Paint }> = [];
  pushChildren(stack, $.root().get(0), {
    color: null,
    background: null,
    tinyText: false,
    invisible: false,
  });

  while (stack.length > 0) {
    const { node, paint } = stack.pop()!;

    if (node.type === "comment") {
      removals.push(node);
      continue;
    }

    if (node.type === "text") {
      node.data = readableText(node.data);
      if (
        node.data.trim() &&
        (paint.tinyText ||
          paint.invisible ||
          isSameAsBackground(paint, sheet.knowsEveryRule))
      ) {
        removals.push(node);
      }
      continue;
    }

    if (!isElement(node)) continue;

    if (REMOVED_TAGS.has(node.name) || "hidden" in node.attribs) {
      removals.push(node);
      continue;
    }

    const declarations = sheet.declarationsFor(node);
    if (
      isHiddenByDeclarations(declarations) ||
      isHiddenImage(node) ||
      (node.name === "input" && node.attribs.type === "hidden")
    ) {
      removals.push(node);
      continue;
    }

    const childPaint = changesPaint(node, declarations, paint)
      ? paintFor(node, declarations, paint)
      : paint;
    if (
      (childPaint.tinyText || childPaint.invisible) &&
      (node.name === "img" || node.name === "a")
    ) {
      removals.push(node);
      continue;
    }
    pushChildren(stack, node, childPaint);
  }

  const hiddenText = collectHiddenText(removals);
  detach(removals);

  return { html: $.root().html() ?? "", hiddenText };
}

function pushChildren(
  stack: Array<{ node: AnyNode; paint: Paint }>,
  parent: AnyNode | undefined,
  paint: Paint,
) {
  if (!parent || !("children" in parent)) return;
  const children = parent.children as AnyNode[];
  // Reversed, so nodes are visited in document order.
  for (let index = children.length - 1; index >= 0; index--) {
    stack.push({ node: children[index], paint });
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
    if (text) pieces.push(text.slice(0, MAX_HIDDEN_PIECE_LENGTH));
  }
  return pieces;
}

function findStyleElements(root: AnyNode | undefined) {
  const found: ElementNode[] = [];
  const stack: AnyNode[] = root ? [root] : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isElement(node) && node.name === "style") found.push(node);
    else if ("children" in node) {
      const children = node.children as AnyNode[];
      for (let index = children.length - 1; index >= 0; index--) {
        stack.push(children[index]);
      }
    }
  }
  return found;
}

function collectClassesAndIds(root: AnyNode | undefined) {
  const classes = new Set<string>();
  const ids = new Set<string>();
  const stack: AnyNode[] = root ? [root] : [];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (isElement(node)) {
      if (node.attribs.id) ids.add(node.attribs.id);
      if (node.attribs.class) {
        for (const name of node.attribs.class.split(/\s+/)) classes.add(name);
      }
    }
    if ("children" in node) {
      for (const child of node.children as AnyNode[]) stack.push(child);
    }
  }
  return { classes, ids };
}

function canApply(
  selector: Selector,
  present: { classes: Set<string>; ids: Set<string> },
) {
  return selector.compounds.every(
    (compound) =>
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
    const kept = parent.children.filter((child) => !removed.has(child));
    parent.children = kept;
    kept.forEach((child, index) => {
      const linked = child as unknown as Linked;
      linked.prev = kept[index - 1] ?? null;
      linked.next = kept[index + 1] ?? null;
    });
  }
}

function collectStyleSheet($: CheerioAPI) {
  const parsedRules: ParsedRule[] = [];
  let knowsEveryRule = true;

  for (const element of findStyleElements($.root().get(0))) {
    const applies = appliesToScreen(element.attribs.media?.toLowerCase());
    if (applies === "never") continue;
    const css = textOf(element, MAX_STYLE_LENGTH);
    if (applies === "maybe") {
      if (AFFECTS_COLOR.test(css)) knowsEveryRule = false;
      continue;
    }
    const parsed = parseStyleRules(css, 0);
    parsedRules.push(...parsed.rules);
    if (parsed.uncertain) knowsEveryRule = false;
  }

  const byKey = new Map<string, StyleRule[]>();
  const present =
    parsedRules.length > 0 ? collectClassesAndIds($.root().get(0)) : null;
  let order = 0;
  for (const parsed of parsedRules) {
    if (order >= MAX_STYLE_RULES) {
      knowsEveryRule = false;
      break;
    }
    if (IGNORED_PSEUDO.test(parsed.selector)) continue;
    const selector = parseSelector(parsed.selector);
    if (!selector) {
      if (hasPaintProperty(parsed.declarations)) knowsEveryRule = false;
      continue;
    }
    // A rule that names a class or id the email never uses cannot apply.
    if (present && !canApply(selector, present)) continue;
    const rule: StyleRule = {
      declarations: parsed.declarations,
      important: parsed.important,
      specificity: specificityOf(parsed.selector),
      order: order++,
      selector,
    };
    const last = selector.compounds[selector.compounds.length - 1];
    const key = last.id
      ? `#${last.id}`
      : last.classes[0]
        ? `.${last.classes[0]}`
        : `<${last.tag}>`;
    const bucket = byKey.get(key);
    if (bucket) bucket.push(rule);
    else byKey.set(key, [rule]);
  }

  function declarationsFor(element: ElementNode): Declarations {
    const matching: StyleRule[] = [];
    if (byKey.size > 0) {
      const consider = (key: string) => {
        for (const rule of byKey.get(key) ?? []) {
          if (matchesSelector(element, rule.selector)) matching.push(rule);
        }
      };
      consider(`<${element.name}>`);
      consider("<*>");
      if (element.attribs.id) consider(`#${element.attribs.id}`);
      if (element.attribs.class) {
        for (const className of element.attribs.class.split(/\s+/)) {
          if (className) consider(`.${className}`);
        }
      }
      matching.sort(
        (a, b) => a.specificity - b.specificity || a.order - b.order,
      );
    }
    if (matching.length === 0 && !element.attribs.style) return NO_DECLARATIONS;

    const result: Declarations = new Map();
    const important = new Set<string>();
    const apply = (property: string, value: string, isImportant: boolean) => {
      if (important.has(property) && !isImportant) return;
      result.delete(property);
      result.set(property, value);
      if (isImportant) important.add(property);
    };

    for (const rule of matching) {
      for (const [property, value] of rule.declarations) {
        apply(property, value, rule.important.has(property));
      }
    }
    const inline = parseDeclarations(element.attribs.style);
    for (const [property, value] of inline.declarations) {
      apply(property, value, inline.important.has(property));
    }
    return result;
  }

  return { declarationsFor, knowsEveryRule };
}

function appliesToScreen(media: string | undefined) {
  const query = media?.trim();
  if (!query) return "always";
  if (/^(?:only\s+)?(?:screen|all)$/.test(query)) return "always";
  if (/^(?:only\s+)?(?:print|speech)$/.test(query)) return "never";
  return "maybe";
}

function parseStyleRules(
  css: string,
  depth: number,
): { rules: ParsedRule[]; uncertain: boolean } {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/<!--|-->/g, " ");
  const rules: ParsedRule[] = [];
  let uncertain = false;
  let position = 0;

  while (position < text.length) {
    const open = text.indexOf("{", position);
    if (open === -1) break;
    const prelude = text.slice(position, open);
    const statementEnd = prelude.lastIndexOf(";");
    const selectorText = (
      statementEnd === -1 ? prelude : prelude.slice(statementEnd + 1)
    ).trim();

    if (selectorText.startsWith("@")) {
      const end = skipBlock(text, open);
      const inner = text.slice(open + 1, Math.max(open + 1, end - 1));
      const name = /^@([\w-]+)/.exec(selectorText)?.[1]?.toLowerCase();
      const query = selectorText.replace(/^@[\w-]+/, "").toLowerCase();
      position = end;

      if (name === "media") {
        const applies = appliesToScreen(query);
        if (applies === "never") continue;
        if (applies === "maybe") {
          if (AFFECTS_COLOR.test(inner)) uncertain = true;
          continue;
        }
      } else if (name !== "supports" && name !== "layer") {
        continue;
      }
      if (depth >= MAX_AT_RULE_DEPTH) {
        uncertain = true;
        continue;
      }
      const nested = parseStyleRules(inner, depth + 1);
      rules.push(...nested.rules);
      uncertain = uncertain || nested.uncertain;
      continue;
    }

    const close = text.indexOf("}", open);
    const end = close === -1 ? text.length : close;
    const body = parseDeclarations(text.slice(open + 1, end), true);
    position = end + 1;
    if (body.declarations.size === 0) continue;

    for (const selector of selectorText.split(",")) {
      const trimmed = selector.trim();
      if (!trimmed) continue;
      rules.push({
        selector: trimmed,
        declarations: body.declarations,
        important: body.important,
      });
    }
  }

  return { rules, uncertain };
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

function parseDeclarations(style: string | undefined, onlyRelevant = false) {
  const declarations: Declarations = new Map();
  const important = new Set<string>();
  if (!style) return { declarations, important };

  for (const declaration of style.replace(/\/\*[\s\S]*?\*\//g, "").split(";")) {
    const separator = declaration.indexOf(":");
    if (separator === -1) continue;
    const property = declaration.slice(0, separator).trim().toLowerCase();
    if (onlyRelevant && !RELEVANT_PROPERTIES.has(property)) continue;
    let value = declaration
      .slice(separator + 1)
      .trim()
      .toLowerCase();
    if (!value) continue;
    const isImportant = /!\s*important\s*$/.test(value);
    if (isImportant) value = value.replace(/\s*!\s*important\s*$/, "");
    if (!isValidValue(property, value)) continue;
    if (important.has(property) && !isImportant) continue;
    declarations.delete(property);
    declarations.set(property, value);
    if (isImportant) important.add(property);
  }

  return { declarations, important };
}

// A browser ignores a declaration with a value it does not know and keeps the
// one before it.
function isValidValue(property: string, value: string) {
  if (property === "display") return DISPLAY_VALUES.has(value.split(/\s+/)[0]);
  if (property === "visibility") return VISIBILITY_VALUES.has(value);
  return true;
}

function hasPaintProperty(declarations: Declarations) {
  return [...declarations.keys()].some(
    (property) => property.startsWith("background") || property === "color",
  );
}

function parseSelector(text: string): Selector | null {
  const tokens = text
    .replace(/\s*>\s*/g, " > ")
    .trim()
    .split(/\s+/);
  const compounds: Compound[] = [];
  const combinators: Array<" " | ">"> = [];
  let pending: " " | ">" | null = null;

  for (const token of tokens) {
    if (token === ">") {
      if (compounds.length === 0 || pending) return null;
      pending = ">";
      continue;
    }
    const compound = parseCompound(token);
    if (!compound) return null;
    if (compounds.length > 0) combinators.push(pending ?? " ");
    pending = null;
    compounds.push(compound);
  }

  if (compounds.length === 0 || pending) return null;
  dropImpliedTableBody(compounds, combinators);
  return { compounds, combinators };
}

// Markup without a tbody still has one in a browser, so a plain tbody in a
// selector says nothing about the markup.
function dropImpliedTableBody(
  compounds: Compound[],
  combinators: Array<" " | ">">,
) {
  for (let index = compounds.length - 2; index > 0; index--) {
    const { tag, classes, id } = compounds[index];
    if (tag !== "tbody" || classes.length > 0 || id) continue;
    compounds.splice(index, 1);
    combinators.splice(index, 1);
  }
}

function parseCompound(token: string): Compound | null {
  const match = SIMPLE_COMPOUND.exec(token);
  if (!match || !token) return null;
  const rest = match[2] ?? "";
  const ids = [...rest.matchAll(/#([\w-]+)/g)].map((part) => part[1]);
  if (ids.length > 1) return null;
  return {
    tag: (match[1] ?? "*").toLowerCase(),
    classes: [...rest.matchAll(/\.([\w-]+)/g)].map((part) => part[1]),
    id: ids[0],
  };
}

function matchesCompound(element: ElementNode, compound: Compound) {
  if (compound.tag !== "*" && compound.tag !== element.name) return false;
  if (compound.id && element.attribs.id !== compound.id) return false;
  if (compound.classes.length === 0) return true;
  const present = new Set(element.attribs.class?.split(/\s+/));
  return compound.classes.every((className) => present.has(className));
}

function matchesSelector(element: ElementNode, selector: Selector) {
  const last = selector.compounds.length - 1;
  if (!matchesCompound(element, selector.compounds[last])) return false;
  return last === 0 || matchesAncestors(element, selector, last - 1);
}

function matchesAncestors(
  element: ElementNode,
  selector: Selector,
  index: number,
): boolean {
  const compound = selector.compounds[index];
  const direct = selector.combinators[index] === ">";
  let ancestor = element.parent as AnyNode | null;

  while (ancestor && isElement(ancestor)) {
    if (
      matchesCompound(ancestor, compound) &&
      (index === 0 || matchesAncestors(ancestor, selector, index - 1))
    ) {
      return true;
    }
    if (direct && ancestor.name !== "tbody") return false;
    ancestor = ancestor.parent as AnyNode | null;
  }
  return false;
}

function specificityOf(selector: string) {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length;
  const classes = (selector.match(/\.[\w-]+|\[[^\]]*\]|:[\w-]+/g) ?? []).length;
  const tags = (selector.match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return ids * 10_000 + classes * 100 + tags;
}

function isHiddenByDeclarations(declarations: Declarations) {
  if (declarations.size === 0) return false;

  if (firstToken(declarations.get("display")) === "none") return true;
  const opacity = Number.parseFloat(declarations.get("opacity") ?? "");
  if (Number.isFinite(opacity) && opacity <= INVISIBLE_ALPHA) return true;
  return (
    isFarOffScreen(declarations) ||
    isClippedAway(declarations) ||
    isCollapsedBox(declarations)
  );
}

function firstToken(value: string | undefined) {
  return value?.trim().split(/\s+/, 1)[0] ?? "";
}

function splitValues(value: string | undefined) {
  return value?.match(/[^\s(]+\([^)]*\)|\S+/g) ?? [];
}

function toPixels(value: string | undefined): number | null {
  let text = value?.trim() ?? "";
  const calc = /^calc\(\s*([^()]*?)\s*\)$/.exec(text);
  if (calc) text = calc[1];
  const match = /^(-?\d*\.?\d+)(px|pt|em|rem|vw|vh|vmin|vmax)?$/.exec(text);
  if (!match) return null;
  const amount = Number.parseFloat(match[1]);
  switch (match[2]) {
    case "em":
    case "rem":
      return amount * 16;
    case "pt":
      return amount * (4 / 3);
    case "vw":
    case "vh":
    case "vmin":
    case "vmax":
      return amount * 10;
    default:
      return amount;
  }
}

// null: the size follows the parent's, so nothing changes.
function isTinyFontSize(value: string): boolean | null {
  const token = firstToken(value);
  const match = /^(-?\d*\.?\d+)(px|pt|em|rem|%)?$/.exec(token);
  if (!match) {
    return /^(?:inherit|smaller|larger|initial|unset)$/.test(token)
      ? null
      : false;
  }
  const amount = Number.parseFloat(match[1]);
  const unit = match[2];
  if (amount <= 0) return true;
  if (unit === "px" || unit === "pt") return amount <= 1;
  if (unit === "rem") return amount <= 0.1;
  if (unit === "em" || unit === "%") return null;
  return false;
}

function fontShorthandIsTiny(value: string): boolean | null {
  for (const token of splitValues(value)) {
    const size = /^(-?\d*\.?\d+(?:px|pt|em|rem|%))(?:\/.*)?$/.exec(token);
    if (size) return isTinyFontSize(size[1]);
  }
  return /^0(?:\/|\s|$)/.test(value) ? true : null;
}

function isOffScreen(pixels: number | null) {
  return pixels !== null && (pixels <= -1000 || pixels >= 5000);
}

function isFarOffScreen(declarations: Declarations) {
  const positioned = ["absolute", "fixed", "relative", "sticky"].includes(
    firstToken(declarations.get("position")),
  );
  const single = ["text-indent", "margin-left", "margin-top"];
  if (positioned) single.push("left", "right", "top", "bottom");
  for (const property of single) {
    if (isOffScreen(toPixels(firstToken(declarations.get(property)))))
      return true;
  }

  const shorthands = positioned ? ["margin", "inset"] : ["margin"];
  for (const property of shorthands) {
    if (
      splitValues(declarations.get(property)).some((part) =>
        isOffScreen(toPixels(part)),
      )
    )
      return true;
  }

  const transform = declarations.get("transform");
  if (!transform) return false;
  for (const match of transform.matchAll(/(\w+)\(([^)]*)\)/g)) {
    const args = match[2].split(",").map((part) => part.trim());
    if (match[1].startsWith("translate")) {
      for (const arg of args) {
        if (arg.endsWith("%")) {
          if (Math.abs(Number.parseFloat(arg)) >= 500) return true;
        } else if (isOffScreen(toPixels(arg))) return true;
      }
    }
    if (
      match[1].startsWith("scale") &&
      args.every((arg) => Number.parseFloat(arg) === 0)
    )
      return true;
  }
  return false;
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
    const [top, right = top, bottom = top, left = right] = sides.map((side) =>
      side.endsWith("%") ? Number.parseFloat(side) : null,
    );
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

function isCollapsedBox(declarations: Declarations) {
  const clipsOverflow = ["overflow", "overflow-x", "overflow-y"].some(
    (property) =>
      /^(?:hidden|clip)$/.test(firstToken(declarations.get(property))),
  );
  if (!clipsOverflow) return false;

  const size = (property: string) =>
    toPixels(firstToken(declarations.get(property)));
  const height = size("height");
  const maxHeight = size("max-height");
  const width = size("width");
  const maxWidth = size("max-width");

  const flat =
    (size("min-height") ?? 0) <= 0 &&
    ((height !== null && height <= 0) ||
      (maxHeight !== null && maxHeight <= 0));
  const narrow =
    (size("min-width") ?? 0) <= 0 &&
    ((width !== null && width <= 0) || (maxWidth !== null && maxWidth <= 0));
  if (flat || narrow) return true;

  const boxHeight = height ?? maxHeight;
  const boxWidth = width ?? maxWidth;
  return (
    boxHeight !== null && boxWidth !== null && boxHeight <= 1 && boxWidth <= 1
  );
}

function isHiddenImage(element: ElementNode) {
  if (element.name !== "img") return false;
  return element.attribs.width === "0" || element.attribs.height === "0";
}

function changesPaint(
  element: ElementNode,
  declarations: Declarations,
  inherited: Paint,
) {
  if (declarations.size > 0) return true;
  const { attribs } = element;
  if (attribs.bgcolor || attribs.background) return true;
  if (element.name === "font" && attribs.color) return true;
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

  const attributeColor =
    element.name === "font"
      ? element.attribs.color
      : element.name === "body"
        ? element.attribs.text
        : undefined;
  if (attributeColor) color = toPaintState(parseAttributeColor(attributeColor));
  // Only a link with a destination takes the browser's link colour.
  if (element.name === "a" && element.attribs.href) color = null;

  let layerImage = Boolean(element.attribs.background);
  let layerColor: PaintState = element.attribs.bgcolor
    ? toBackgroundState(parseAttributeColor(element.attribs.bgcolor))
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
          layerColor = toBackgroundState(parseColor(value));
        break;
      case "background": {
        const parsed = parseBackground(value);
        layerImage = parsed.hasImage;
        if (parsed.unknown) layerColor = "unknown";
        else layerColor = parsed.color ? toBackgroundState(parsed.color) : null;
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

  if (layerImage) background = "unknown";
  else if (layerColor !== null) background = layerColor;

  return { color, background, tinyText, invisible };
}

function toPaintState(color: Rgba | null): PaintState {
  return color ?? "unknown";
}

// A background that does not paint leaves the one behind it showing.
function toBackgroundState(color: Rgba | null): PaintState {
  if (!color) return "unknown";
  if (color.a <= INVISIBLE_ALPHA) return null;
  if (color.a < 1) return "unknown";
  return color;
}

function isSameAsBackground(paint: Paint, knowsEveryRule: boolean) {
  const { color, background } = paint;
  if (!color || color === "unknown" || background === "unknown") return false;
  if (color.a <= INVISIBLE_ALPHA) return true;
  if (color.a < 1) return false;

  if (background === null) {
    if (!knowsEveryRule) return false;
    return (
      distance(color, { r: 255, g: 255, b: 255, a: 1 }) <= SAME_COLOR_TOLERANCE
    );
  }
  return distance(color, background) <= SAME_COLOR_TOLERANCE;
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
