import { Lexer, type Token, type Tokens } from "marked";

type TokenWithChildren = Token & {
  tokens?: Token[];
  items?: Token[];
};

/**
 * Shows each markdown picture, `![alt](address)` and `![alt][name]`, as its
 * alt text. For text that is escaped afterwards, so nothing else in it loads.
 * Everything around the pictures stays letter for letter.
 */
export function picturesAsAltText(input: string): string {
  if (!input.includes("![")) return input;

  const crlf = /\r\n/.test(input) && !/\n|\r/.test(input.replace(/\r\n/g, ""));
  const source = crlf ? input.replace(/\r\n/g, "\n") : input;
  const tokens = new Lexer().lex(source);

  const labels = { images: new Set<string>(), links: new Set<string>() };
  collectLabels(tokens, labels);
  if (!labels.images.size && !hasImage(tokens)) return input;

  const unusedDefinitions = new Set(
    [...labels.images].filter((label) => !labels.links.has(label)),
  );
  const state = { removedDefinition: false };
  let result = rewriteTokens(tokens, unusedDefinitions, state);
  if (state.removedDefinition) result = result.replace(/\s+$/, "");

  return crlf ? result.replace(/\n/g, "\r\n") : result;
}

function rewriteTokens(
  tokens: Token[],
  unusedDefinitions: Set<string>,
  state: { removedDefinition: boolean },
): string {
  return tokens
    .map((token) => rewriteToken(token, unusedDefinitions, state))
    .join("");
}

function rewriteToken(
  token: Token,
  unusedDefinitions: Set<string>,
  state: { removedDefinition: boolean },
): string {
  if (token.type === "image") return (token as Tokens.Image).text;

  if (token.type === "def") {
    if (!unusedDefinitions.has((token as Tokens.Def).tag)) return token.raw;
    state.removedDefinition = true;
    return "";
  }

  const rewrite = (children: Token[]) =>
    rewriteTokens(children, unusedDefinitions, state);

  if (token.type === "table") {
    return rewriteTableCells(token as Tokens.Table, rewrite);
  }

  const { tokens, items } = token as TokenWithChildren;
  const children = items ?? tokens;
  if (!children?.length || !hasImage(children)) return token.raw;

  const rewritten = replaceChildren(token.raw, children, rewrite);

  if (token.type === "link" && rewritten && !hasText(tokens ?? [], rewrite)) {
    return "";
  }
  return rewritten;
}

function rewriteTableCells(
  table: Tokens.Table,
  rewrite: (children: Token[]) => string,
) {
  let raw = table.raw;
  let cursor = 0;
  for (const cell of [...table.header, ...table.rows.flat()]) {
    const start = raw.indexOf(cell.text, cursor);
    if (start === -1) return table.raw;
    cursor = start + cell.text.length;
    if (!hasImage(cell.tokens)) continue;

    const text = rewrite(cell.tokens);
    raw = raw.slice(0, start) + text + raw.slice(cursor);
    cursor = start + text.length;
  }
  return raw;
}

// Children are in order inside their parent's raw text; the parent's own
// markup (`# `, `> `, `[`...) is what lies between them.
function replaceChildren(
  raw: string,
  children: Token[],
  rewrite: (children: Token[]) => string,
) {
  let result = "";
  let cursor = 0;
  for (const child of children) {
    const start = raw.indexOf(child.raw, cursor);
    if (start === -1) return raw;
    result += raw.slice(cursor, start) + rewrite([child]);
    cursor = start + child.raw.length;
  }
  return result + raw.slice(cursor);
}

// A link whose only content was pictures without alt text has nothing to click.
function hasText(children: Token[], rewrite: (children: Token[]) => string) {
  return rewrite(children).trim() !== "";
}

function hasImage(tokens: Token[]): boolean {
  const stack = [...tokens];
  while (stack.length) {
    const token = stack.pop() as Token & TokenWithChildren;
    if (token.type === "image") return true;
    if (token.type === "table") {
      const table = token as Tokens.Table;
      for (const cell of [...table.header, ...table.rows.flat()]) {
        stack.push(...cell.tokens);
      }
      continue;
    }
    stack.push(...(token.items ?? []), ...(token.tokens ?? []));
  }
  return false;
}

function collectLabels(
  tokens: Token[],
  labels: { images: Set<string>; links: Set<string> },
) {
  const stack = [...tokens];
  while (stack.length) {
    const token = stack.pop() as Token & TokenWithChildren;

    if (token.type === "image" || token.type === "link") {
      const label = referenceLabel(token as Tokens.Image | Tokens.Link);
      if (label) {
        (token.type === "image" ? labels.images : labels.links).add(label);
      }
    }

    if (token.type === "table") {
      const table = token as Tokens.Table;
      for (const cell of [...table.header, ...table.rows.flat()]) {
        stack.push(...cell.tokens);
      }
      continue;
    }
    stack.push(...(token.items ?? []), ...(token.tokens ?? []));
  }
}

function referenceLabel(token: Tokens.Image | Tokens.Link) {
  if (token.raw.endsWith(")")) return null;
  const written = /\]\[([^\]]*)\]$/.exec(token.raw)?.[1];
  return normalizeLabel(written || token.text);
}

function normalizeLabel(label: string) {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}
