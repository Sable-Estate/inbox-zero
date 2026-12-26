import { load, type CheerioAPI } from "cheerio";
import { readableText } from "@/utils/ai/readable-text";

type AnyNode = ReturnType<
  ReturnType<ReturnType<CheerioAPI["root"]>["contents"]>["get"]
>[number];
type ElementNode = Extract<AnyNode, { name: string }>;
type Declarations = Map<string, string>;
type Rgba = { r: number; g: number; b: number; a: number };
// null: not set. "unknown": set to something we cannot compare (image,
// gradient, variable, partial transparency), so text on it always stays.
type PaintState = Rgba | "unknown" | null;
type Paint = { color: PaintState; background: PaintState };
type StyleRule = {
  declarations: Declarations;
  important: Set<string>;
  specificity: number;
  order: number;
};

const MAX_STYLE_LENGTH = 300_000;
const MAX_STYLE_RULES = 2000;
const MAX_COMPLEX_SELECTORS = 40;
const OFF_SCREEN_PX = -1000;
const SAME_COLOR_TOLERANCE = 10;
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
  "overflow",
  "overflow-x",
  "overflow-y",
  "color",
  "-webkit-text-fill-color",
  "background",
  "background-color",
  "background-image",
]);
const SIMPLE_SELECTOR = /^(\*|[a-z][a-z0-9-]*)?((?:[.#][\w-]+)*)$/i;
const IGNORED_PSEUDO = /:(?:hover|active|focus|visited|link|target)|::/i;
const NAMED_COLORS: Record<string, [number, number, number]> = {
  white: [255, 255, 255],
  black: [0, 0, 0],
  silver: [192, 192, 192],
  gray: [128, 128, 128],
  grey: [128, 128, 128],
  red: [255, 0, 0],
  maroon: [128, 0, 0],
  yellow: [255, 255, 0],
  olive: [128, 128, 0],
  lime: [0, 255, 0],
  green: [0, 128, 0],
  aqua: [0, 255, 255],
  cyan: [0, 255, 255],
  teal: [0, 128, 128],
  blue: [0, 0, 255],
  navy: [0, 0, 128],
  fuchsia: [255, 0, 255],
  magenta: [255, 0, 255],
  purple: [128, 0, 128],
  orange: [255, 165, 0],
  whitesmoke: [245, 245, 245],
  snow: [255, 250, 250],
  ivory: [255, 255, 240],
  gainsboro: [220, 220, 220],
};

const MAX_HIDDEN_PIECES = 100;
const MAX_HIDDEN_PIECE_LENGTH = 2000;

/** The html without what a reader never sees, and the text that was taken out. */
export function removeHiddenHtml(html: string): {
  html: string;
  hiddenText: string[];
} {
  const $ = load(html, { _useHtmlParser2: true });
  const sheet = collectStyleSheet($);

  const removals: AnyNode[] = [];
  const stack: Array<{ node: AnyNode; paint: Paint }> = [];
  const rootPaint: Paint = { color: null, background: null };
  for (const child of childrenOf($.root().get(0))) {
    stack.push({ node: child, paint: rootPaint });
  }

  while (stack.length > 0) {
    const { node, paint } = stack.pop()!;

    if (node.type === "comment") {
      removals.push(node);
      continue;
    }

    if (node.type === "text") {
      node.data = readableText(node.data);
      if (node.data.trim() && isSameAsBackground(paint, sheet.knowsEveryRule)) {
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
      isHiddenByAttributes(node)
    ) {
      removals.push(node);
      continue;
    }

    const childPaint = paintFor(node, declarations, paint);
    for (const child of childrenOf(node)) {
      stack.push({ node: child, paint: childPaint });
    }
  }

  const hiddenText: string[] = [];
  for (const node of removals) {
    if (node.type === "comment" || hiddenText.length >= MAX_HIDDEN_PIECES) {
      continue;
    }
    const text = $(node).text().replace(/\s+/g, " ").trim();
    if (isElement(node) && REMOVED_TAGS.has(node.name)) continue;
    if (text) hiddenText.push(text.slice(0, MAX_HIDDEN_PIECE_LENGTH));
  }
  for (const node of removals) $(node).remove();

  return { html: $.root().html() ?? "", hiddenText };
}

function childrenOf(node: AnyNode | undefined): AnyNode[] {
  if (!node || !("children" in node)) return [];
  return node.children as AnyNode[];
}

function isElement(node: AnyNode): node is ElementNode {
  return node.type === "tag" || node.type === "script" || node.type === "style";
}

function collectStyleSheet($: CheerioAPI) {
  const rules: Array<{ selector: string; rule: StyleRule }> = [];
  let order = 0;

  $("style").each((_index, element) => {
    const media = $(element).attr("media")?.toLowerCase().trim();
    if (media && media !== "all" && media !== "screen") return;
    const css = $(element).text().slice(0, MAX_STYLE_LENGTH);
    for (const parsed of parseStyleRules(css)) {
      if (rules.length >= MAX_STYLE_RULES) return;
      rules.push({
        selector: parsed.selector,
        rule: {
          declarations: parsed.declarations,
          important: parsed.important,
          specificity: specificityOf(parsed.selector),
          order: order++,
        },
      });
    }
  });

  const byKey = new Map<string, StyleRule[]>();
  const compounds = new Map<StyleRule, ReturnType<typeof parseCompound>>();
  const complexMatches = new Map<AnyNode, StyleRule[]>();
  let complexCount = 0;
  let knowsEveryRule = true;

  for (const { selector, rule } of rules) {
    if (IGNORED_PSEUDO.test(selector)) continue;
    const compound = parseCompound(selector);
    if (compound) {
      compounds.set(rule, compound);
      const key = compound.id
        ? `#${compound.id}`
        : compound.classes[0]
          ? `.${compound.classes[0]}`
          : `<${compound.tag}>`;
      byKey.set(key, [...(byKey.get(key) ?? []), rule]);
      continue;
    }

    if (complexCount >= MAX_COMPLEX_SELECTORS) {
      knowsEveryRule = false;
      continue;
    }
    complexCount++;
    try {
      $(selector).each((_index, matched) => {
        complexMatches.set(matched, [
          ...(complexMatches.get(matched) ?? []),
          rule,
        ]);
      });
    } catch {
      knowsEveryRule = false;
    }
  }

  function declarationsFor(element: ElementNode): Declarations {
    const matching: StyleRule[] = [...(complexMatches.get(element) ?? [])];
    const keys = [`<${element.name}>`, "<*>"];
    const id = element.attribs.id;
    if (id) keys.push(`#${id}`);
    for (const className of element.attribs.class?.split(/\s+/) ?? []) {
      if (className) keys.push(`.${className}`);
    }
    for (const key of keys) {
      for (const rule of byKey.get(key) ?? []) {
        if (matchesCompound(element, compounds.get(rule))) matching.push(rule);
      }
    }
    matching.sort((a, b) => a.specificity - b.specificity || a.order - b.order);

    const result: Declarations = new Map();
    const important = new Set<string>();
    for (const rule of matching) {
      for (const [property, value] of rule.declarations) {
        if (important.has(property) && !rule.important.has(property)) continue;
        result.set(property, value);
        if (rule.important.has(property)) important.add(property);
      }
    }

    const inline = parseDeclarations(element.attribs.style);
    for (const [property, value] of inline.declarations) {
      if (important.has(property) && !inline.important.has(property)) continue;
      result.set(property, value);
    }
    return result;
  }

  return { declarationsFor, knowsEveryRule };
}

function parseStyleRules(css: string) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const parsed: Array<{
    selector: string;
    declarations: Declarations;
    important: Set<string>;
  }> = [];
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
      position = skipBlock(text, open);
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
      parsed.push({
        selector: trimmed,
        declarations: body.declarations,
        important: body.important,
      });
    }
  }

  return parsed;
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

  for (const declaration of style.split(";")) {
    const separator = declaration.indexOf(":");
    if (separator === -1) continue;
    const property = declaration.slice(0, separator).trim().toLowerCase();
    if (onlyRelevant && !RELEVANT_PROPERTIES.has(property)) continue;
    let value = declaration
      .slice(separator + 1)
      .trim()
      .toLowerCase();
    if (!value) continue;
    if (/!\s*important\s*$/.test(value)) {
      value = value.replace(/\s*!\s*important\s*$/, "");
      important.add(property);
    }
    declarations.set(property, value);
  }

  return { declarations, important };
}

function parseCompound(selector: string) {
  const match = SIMPLE_SELECTOR.exec(selector);
  if (!match || !selector) return null;
  const tag = (match[1] ?? "*").toLowerCase();
  const rest = match[2] ?? "";
  const classes = [...rest.matchAll(/\.([\w-]+)/g)].map((part) => part[1]);
  const ids = [...rest.matchAll(/#([\w-]+)/g)].map((part) => part[1]);
  if (ids.length > 1) return null;
  return { tag, classes, id: ids[0] };
}

function matchesCompound(
  element: ElementNode,
  compound: ReturnType<typeof parseCompound> | undefined,
) {
  if (!compound) return false;
  if (compound.tag !== "*" && compound.tag !== element.name) return false;
  if (compound.id && element.attribs.id !== compound.id) return false;
  if (compound.classes.length === 0) return true;
  const present = new Set(element.attribs.class?.split(/\s+/));
  return compound.classes.every((className) => present.has(className));
}

function specificityOf(selector: string) {
  const ids = (selector.match(/#[\w-]+/g) ?? []).length;
  const classes = (selector.match(/\.[\w-]+|\[[^\]]*\]|:[\w-]+/g) ?? []).length;
  const tags = (selector.match(/(?:^|[\s>+~])[a-z][\w-]*/gi) ?? []).length;
  return ids * 10_000 + classes * 100 + tags;
}

function isHiddenByDeclarations(declarations: Declarations) {
  if (declarations.size === 0) return false;

  const value = (property: string) => firstToken(declarations.get(property));

  if (value("display") === "none") return true;
  const visibility = value("visibility");
  if (visibility === "hidden" || visibility === "collapse") return true;
  if (isTinyFontSize(declarations)) return true;
  if (isZeroOpacity(value("opacity"))) return true;
  if (isFarOffScreen(declarations)) return true;
  if (isClippedAway(declarations)) return true;
  if (isCollapsedBox(declarations)) return true;
  return false;
}

function firstToken(value: string | undefined) {
  return value?.trim().split(/\s+/, 1)[0] ?? "";
}

function toPixels(value: string | undefined): number | null {
  const match = /^(-?\d*\.?\d+)(px|pt|em|rem|vw|vh|%)?$/.exec(
    value?.trim() ?? "",
  );
  if (!match) return null;
  const amount = Number.parseFloat(match[1]);
  if (match[2] === "em" || match[2] === "rem") return amount * 16;
  if (match[2] === "pt") return amount * (4 / 3);
  if (match[2] === "vw" || match[2] === "vh" || match[2] === "%") return null;
  return amount;
}

function isTinyFontSize(declarations: Declarations) {
  const fontSize = firstToken(declarations.get("font-size"));
  if (fontSize) {
    const unit = /[a-z%]+$/.exec(fontSize)?.[0];
    const amount = Number.parseFloat(fontSize);
    if (Number.isFinite(amount) && /^-?\d*\.?\d+[a-z%]*$/.test(fontSize)) {
      if (amount <= 0) return true;
      if (unit === "px" || unit === "pt") return amount <= 1;
      if (unit === "em" || unit === "rem") return amount <= 0.1;
      if (unit === "%") return amount <= 5;
    }
  }

  const font = declarations.get("font");
  return !!font && /^(?:[a-z-]+\s+)*0(?:px|pt|em|rem)?(?:\/|\s|$)/.test(font);
}

function isZeroOpacity(value: string) {
  if (!value) return false;
  const amount = Number.parseFloat(value);
  return Number.isFinite(amount) && amount <= 0;
}

function isFarOffScreen(declarations: Declarations) {
  const positioned = ["absolute", "fixed", "relative", "sticky"].includes(
    firstToken(declarations.get("position")),
  );
  const offsets = ["text-indent", "margin-left", "margin-top"];
  if (positioned) offsets.push("left", "right", "top", "bottom");

  for (const property of offsets) {
    const pixels = toPixels(firstToken(declarations.get(property)));
    if (pixels !== null && pixels <= OFF_SCREEN_PX) return true;
  }

  const transform = declarations.get("transform");
  if (transform) {
    for (const match of transform.matchAll(
      /translate[xy3d]*\(\s*([^),]+)(?:,\s*([^),]+))?/g,
    )) {
      for (const part of [match[1], match[2]]) {
        const pixels = toPixels(part?.trim());
        if (pixels !== null && pixels <= OFF_SCREEN_PX) return true;
      }
    }
  }
  return false;
}

function isClippedAway(declarations: Declarations) {
  const clip = declarations.get("clip");
  const rect = clip && /^rect\(([^)]*)\)/.exec(clip);
  if (rect) {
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
    const [top, right = top, bottom = top, left = right] = inset[1]
      .split(/\s+round\s+/)[0]
      .split(/\s+/)
      .filter(Boolean)
      .map((side) => (side.endsWith("%") ? Number.parseFloat(side) : null));
    if (top !== null && bottom !== null && top + bottom >= 100) return true;
    if (left !== null && right !== null && left + right >= 100) return true;
  }
  return /^(?:circle|ellipse)\(\s*0(?:px|%)?\s*(?:0(?:px|%)?\s*)?(?:at|\))/.test(
    clipPath,
  );
}

function isCollapsedBox(declarations: Declarations) {
  const overflow = ["overflow", "overflow-x", "overflow-y"].some((property) =>
    /^(?:hidden|clip)$/.test(firstToken(declarations.get(property))),
  );
  if (!overflow) return false;

  const size = (property: string) =>
    toPixels(firstToken(declarations.get(property)));
  const dimensions = ["height", "max-height", "width", "max-width"].map(size);
  if (dimensions.some((pixels) => pixels !== null && pixels <= 0)) return true;

  const height = size("height") ?? size("max-height");
  const width = size("width") ?? size("max-width");
  return height !== null && width !== null && height <= 1 && width <= 1;
}

function isHiddenImage(element: ElementNode) {
  if (element.name !== "img") return false;
  return element.attribs.width === "0" || element.attribs.height === "0";
}

function isHiddenByAttributes(element: ElementNode) {
  return element.name === "input" && element.attribs.type === "hidden";
}

function paintFor(
  element: ElementNode,
  declarations: Declarations,
  inherited: Paint,
): Paint {
  let { color, background } = inherited;

  const attributeColor =
    element.name === "font"
      ? element.attribs.color
      : element.name === "body"
        ? element.attribs.text
        : undefined;
  if (attributeColor && !declarations.has("color")) {
    color = toPaintState(parseColor(attributeColor));
  }
  if (element.name === "a" && !declarations.has("color")) color = null;
  if (element.attribs.bgcolor) {
    background = toBackgroundState(parseColor(element.attribs.bgcolor));
  }
  if (element.attribs.background) background = "unknown";

  const textFill = declarations.get("-webkit-text-fill-color");
  const colorValue = textFill ?? declarations.get("color");
  if (colorValue && colorValue !== "inherit") {
    color = toPaintState(parseColor(colorValue));
  }

  const backgroundColor = declarations.get("background-color");
  const shorthand = declarations.get("background");
  const image = declarations.get("background-image");
  if (shorthand) {
    const parsed = parseBackground(shorthand);
    if (parsed.hasImage) background = "unknown";
    else if (parsed.color) background = toBackgroundState(parsed.color);
    else if (parsed.unknownColor) background = "unknown";
  }
  if (backgroundColor && backgroundColor !== "inherit") {
    background = toBackgroundState(parseColor(backgroundColor));
  }
  if (image && image !== "none") background = "unknown";

  return { color, background };
}

function toPaintState(color: Rgba | null): PaintState {
  if (!color) return "unknown";
  return color;
}

// A background that does not paint (transparent) leaves the one behind it.
function toBackgroundState(color: Rgba | null): PaintState {
  if (!color) return "unknown";
  if (color.a === 0) return null;
  if (color.a < 1) return "unknown";
  return color;
}

function isSameAsBackground(paint: Paint, knowsEveryRule: boolean) {
  const { color, background } = paint;
  if (!color || color === "unknown") return false;
  if (color.a === 0) return true;
  if (color.a < 1) return false;

  if (background === "unknown") return false;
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
  const tokens = value.match(/(?:[^\s(]+\([^)]*\)|\S+)/g) ?? [];
  let color: Rgba | null = null;
  let unknownColor = false;
  let hasImage = false;

  for (const token of tokens) {
    if (
      /^(?:url|(?:repeating-)?(?:linear|radial|conic)-gradient|image-set)\(/.test(
        token,
      )
    ) {
      hasImage = true;
      continue;
    }
    if (/^var\(|^currentcolor$/.test(token)) {
      unknownColor = true;
      continue;
    }
    const parsed = parseColor(token);
    if (parsed) color = parsed;
  }
  return { color, unknownColor, hasImage };
}

function parseColor(value: string): Rgba | null {
  const text = value
    .trim()
    .toLowerCase()
    .replace(/\s*!important$/, "");

  if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };

  const named = NAMED_COLORS[text];
  if (named) return { r: named[0], g: named[1], b: named[2], a: 1 };

  const hex = /^#([0-9a-f]{3,8})$/.exec(text)?.[1];
  if (hex) {
    if (hex.length === 3 || hex.length === 4) {
      const [r, g, b, a = "ff"] = hex.split("").map((digit) => digit + digit);
      return {
        r: Number.parseInt(r, 16),
        g: Number.parseInt(g, 16),
        b: Number.parseInt(b, 16),
        a: Number.parseInt(a, 16) / 255,
      };
    }
    if (hex.length === 6 || hex.length === 8) {
      return {
        r: Number.parseInt(hex.slice(0, 2), 16),
        g: Number.parseInt(hex.slice(2, 4), 16),
        b: Number.parseInt(hex.slice(4, 6), 16),
        a: hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1,
      };
    }
    return null;
  }

  const functional = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(text);
  if (!functional) return null;
  const parts = functional[2].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const alpha = parts[3] === undefined ? 1 : parseAlpha(parts[3]);
  if (alpha === null) return null;

  if (functional[1].startsWith("rgb")) {
    const channels = parts.slice(0, 3).map((part) => {
      const amount = Number.parseFloat(part);
      return part.endsWith("%") ? (amount / 100) * 255 : amount;
    });
    if (channels.some((channel) => !Number.isFinite(channel))) return null;
    return { r: channels[0], g: channels[1], b: channels[2], a: alpha };
  }

  const hue = Number.parseFloat(parts[0]);
  const saturation = Number.parseFloat(parts[1]) / 100;
  const lightness = Number.parseFloat(parts[2]) / 100;
  if (![hue, saturation, lightness].every(Number.isFinite)) return null;
  const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
  const channel = (offset: number) => {
    const k = (offset + hue / 30) % 12;
    return (
      (lightness - (chroma / 2) * Math.max(-1, Math.min(k - 3, 9 - k, 1)) + 0) *
      255
    );
  };
  return { r: channel(0), g: channel(8), b: channel(4), a: alpha };
}

function parseAlpha(value: string) {
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return null;
  return value.endsWith("%") ? amount / 100 : amount;
}
