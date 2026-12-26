const LOADING_CSS = /url\s*\(|image-set\s*\(|@import/;

/** Whether CSS text holds something a browser fetches by itself. */
export function cssLoadsByItself(css: string) {
  return LOADING_CSS.test(readCss(css));
}

/**
 * The declarations of a style attribute without those that load by
 * themselves. The input itself comes back when none do.
 */
export function withoutLoadingDeclarations(style: string) {
  const declarations = splitDeclarations(style);
  const kept = declarations.filter(
    (declaration) => !cssLoadsByItself(declaration),
  );
  return kept.length === declarations.length ? style : kept.join(";");
}

function splitDeclarations(style: string) {
  const declarations: string[] = [];
  let start = 0;
  let depth = 0;
  let quote = "";

  for (let at = 0; at < style.length; at++) {
    const character = style[at];

    if (character === "\\") {
      at++;
    } else if (quote) {
      if (character === quote) quote = "";
    } else if (character === "/" && style[at + 1] === "*") {
      const close = style.indexOf("*/", at + 2);
      at = close === -1 ? style.length : close + 1;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === "(") {
      depth++;
    } else if (character === ")") {
      if (depth > 0) depth--;
    } else if (character === ";" && depth === 0) {
      declarations.push(style.slice(start, at));
      start = at + 1;
    }
  }

  const last = style.slice(start);
  if (last.trim()) declarations.push(last);
  return declarations.filter((declaration) => declaration.trim());
}

// What a browser reads: comments gone, escapes decoded, lower case.
function readCss(css: string) {
  const parts: string[] = [];
  let from = 0;
  let quote = "";

  for (let at = 0; at < css.length; ) {
    const character = css[at];

    if (quote) {
      if (character === quote || character === "\n") quote = "";
    } else if (character === '"' || character === "'") {
      quote = character;
    }

    if (!quote && character === "/" && css[at + 1] === "*") {
      parts.push(css.slice(from, at));
      const close = css.indexOf("*/", at + 2);
      at = close === -1 ? css.length : close + 2;
      from = at;
    } else if (character === "\\") {
      parts.push(css.slice(from, at));
      const decoded = readEscape(css, at + 1);
      parts.push(decoded.text);
      at = decoded.end;
      from = at;
    } else {
      at++;
    }
  }
  parts.push(css.slice(from));
  return parts.join("").toLowerCase();
}

function readEscape(css: string, at: number) {
  let end = at;
  while (end < css.length && end - at < 6 && /[0-9a-fA-F]/.test(css[end]))
    end++;

  if (end > at) {
    if (/\s/.test(css[end] ?? "")) end++;
    const code = Number.parseInt(css.slice(at, end).trim(), 16);
    const valid =
      code > 0 && code <= 0x10_ff_ff && !(code >= 0xd8_00 && code <= 0xdf_ff);
    return { text: valid ? String.fromCodePoint(code) : "\ufffd", end };
  }
  if (at >= css.length) return { text: "", end: at };
  if (css[at] === "\n") return { text: "", end: at + 1 };
  const point = css.codePointAt(at) ?? 0;
  const width = point > 0xff_ff ? 2 : 1;
  return { text: css.slice(at, at + width), end: at + width };
}
