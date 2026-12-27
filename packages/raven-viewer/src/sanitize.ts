const ALLOWED_TAGS = new Set([
  "a",
  "abbr",
  "b",
  "blockquote",
  "br",
  "caption",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "div",
  "dl",
  "dt",
  "em",
  "font",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "ins",
  "li",
  "ol",
  "p",
  "pre",
  "q",
  "s",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
]);
const DROP_WITH_CONTENT = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "template",
  "noscript",
  "svg",
  "math",
  "video",
  "audio",
  "canvas",
  "form",
  "select",
  "textarea",
  "head",
  "title",
  "link",
  "meta",
  "base",
]);
const ALLOWED_ATTRIBUTES = new Set([
  "align",
  "alt",
  "bgcolor",
  "border",
  "cellpadding",
  "cellspacing",
  "colspan",
  "color",
  "dir",
  "height",
  "href",
  "lang",
  "rowspan",
  "src",
  "title",
  "valign",
  "width",
]);
const SAFE_LINK = /^(https?:|mailto:|tel:)/i;

export type CleanMail = {
  html: string;
  /** Pictures that load from outside and were left out. */
  picturesLeftOut: number;
};

/**
 * Turns formatted mail into markup that cannot run code or load anything from
 * outside: scripts, styles, frames, forms, event handlers and every picture
 * that is not embedded in the mail itself are removed.
 */
export function cleanMailHtml(source: string): CleanMail {
  const doc = new DOMParser().parseFromString(source, "text/html");
  let picturesLeftOut = 0;

  const walk = (parent: Element) => {
    for (const child of Array.from(parent.children)) {
      const tag = child.tagName.toLowerCase();
      if (DROP_WITH_CONTENT.has(tag)) {
        child.remove();
        continue;
      }
      if (tag === "img") {
        const src = child.getAttribute("src") ?? "";
        if (!/^data:image\/(png|jpe?g|gif|webp);base64,/i.test(src)) {
          picturesLeftOut += 1;
          child.remove();
          continue;
        }
      }
      if (!ALLOWED_TAGS.has(tag)) {
        walk(child);
        child.replaceWith(...Array.from(child.childNodes));
        continue;
      }
      for (const attribute of Array.from(child.attributes)) {
        const name = attribute.name.toLowerCase();
        if (name === "style") {
          const kept = keepSafeStyle(attribute.value);
          if (kept) child.setAttribute("style", kept);
          else child.removeAttribute("style");
        } else if (name === "background" || name === "srcset") {
          if (name === "background") picturesLeftOut += 1;
          child.removeAttribute(attribute.name);
        } else if (!ALLOWED_ATTRIBUTES.has(name)) {
          child.removeAttribute(attribute.name);
        } else if (name === "href" && !SAFE_LINK.test(attribute.value.trim())) {
          child.removeAttribute(attribute.name);
        } else if (name === "src" && tag !== "img") {
          child.removeAttribute(attribute.name);
        }
      }
      if (tag === "a") {
        child.setAttribute("rel", "noopener noreferrer");
        child.setAttribute("data-mail-link", "");
      }
      walk(child);
    }
  };
  if (doc.body) {
    walk(doc.body);
    return { html: doc.body.innerHTML, picturesLeftOut };
  }
  return { html: "", picturesLeftOut };
}

const SAFE_STYLE_PROPERTY =
  /^(color|background-color|font-size|font-weight|font-style|font-family|text-align|text-decoration|line-height|vertical-align|white-space|(margin|padding|border)(-(top|right|bottom|left))?(-(width|style|color))?)$/;

function keepSafeStyle(style: string) {
  return style
    .split(";")
    .map((declaration) => declaration.trim())
    .filter((declaration) => {
      const colon = declaration.indexOf(":");
      if (colon < 1) return false;
      const property = declaration.slice(0, colon).trim().toLowerCase();
      const value = declaration.slice(colon + 1).toLowerCase();
      return (
        SAFE_STYLE_PROPERTY.test(property) &&
        !/url\(|expression|[\\@<]/.test(value)
      );
    })
    .join("; ");
}
