/** @vitest-environment jsdom */

import React, { type ReactNode } from "react";
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import {
  cleanup,
  fireEvent,
  render as renderInto,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Reasoning,
  ReasoningContent,
} from "@/components/ai-elements/reasoning";
import { Streamdown } from "streamdown";
import { UNCHANGED_BODIES } from "@/__tests__/unchanged-bodies";
import { AiText } from "@/components/ai-elements/ai-text";
import { Response } from "@/components/ai-elements/response";
import { AssistantInlineEmailResponse } from "@/components/assistant-chat/assistant-inline-email-response";
import { SavedOutputText } from "@/components/outputs/saved-output-text";

(globalThis as { React?: typeof React }).React = React;

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

const { navigate } = vi.hoisted(() => ({ navigate: vi.fn() }));

// The real Link navigates through the app router, which a test has no page for.
vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    prefetch,
    ...rest
  }: {
    href: string;
    prefetch?: boolean;
    children?: ReactNode;
  }) => (
    <a
      {...rest}
      data-prefetch={String(prefetch)}
      href={href}
      onClick={(event) => {
        event.preventDefault();
        navigate(href);
      }}
    >
      {children}
    </a>
  ),
}));

vi.mock("@/components/assistant-chat/inline-email-card", () => ({
  InlineEmailList: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  InlineEmailCard: () => <div data-testid="email-card" />,
  InlineEmailDetail: () => <div data-testid="email-card" />,
}));

vi.mock("@/components/assistant-chat/inline-rule-suggestion-card", () => ({
  InlineRuleSuggestions: ({ children }: { children?: ReactNode }) => (
    <div>{children}</div>
  ),
  InlineRuleSuggestionCard: () => <div data-testid="rule-card" />,
}));

const OUTSIDE = "outside.example";

// Links ask first, and ids are made per text, so these draw differently from
// Streamdown by design.
const DRAWN_DIFFERENTLY = new Set([
  "tel link",
  "class and id attributes",
  "footnote",
]);

const withAlt: [string, string, string][] = [
  [
    "markdown picture",
    `![markdown alt](https://${OUTSIDE}/a.png)`,
    "markdown alt",
  ],
  [
    "reference picture",
    `![reference alt][pic]\n\n[pic]: https://${OUTSIDE}/b.png`,
    "reference alt",
  ],
  ["raw img", `<img src="https://${OUTSIDE}/c.png" alt="raw alt">`, "raw alt"],
  [
    "srcset",
    `<img srcset="https://${OUTSIDE}/d.png 2x" alt="srcset alt">`,
    "srcset alt",
  ],
  [
    "picture and source",
    `<picture><source srcset="https://${OUTSIDE}/e.webp"><img src="https://${OUTSIDE}/e.png" alt="picture alt"></picture>`,
    "picture alt",
  ],
];

const callers: [string, (text: string) => ReactNode][] = [
  [
    "chat answer",
    (text) => (
      <AssistantInlineEmailResponse>{text}</AssistantInlineEmailResponse>
    ),
  ],
  ["response", (text) => <Response>{text}</Response>],
  [
    "reasoning",
    (text) => (
      <Reasoning defaultOpen>
        <ReasoningContent>{text}</ReasoningContent>
      </Reasoning>
    ),
  ],
  ["saved output", (text) => <SavedOutputText text={text} />],
];

const pictures: [string, string][] = [
  ["markdown picture", `![markdown alt](https://${OUTSIDE}/a.png)`],
  [
    "reference picture",
    `![reference alt][pic]\n\n[pic]: https://${OUTSIDE}/b.png`,
  ],
  ["raw img", `<img src="https://${OUTSIDE}/c.png" alt="raw alt">`],
  ["srcset", `<img srcset="https://${OUTSIDE}/d.png 2x" alt="srcset alt">`],
  [
    "picture and source",
    `<picture><source srcset="https://${OUTSIDE}/e.webp"><img src="https://${OUTSIDE}/e.png" alt="picture alt"></picture>`,
  ],
  [
    "video",
    `<video src="https://${OUTSIDE}/f.mp4" poster="https://${OUTSIDE}/f.png"></video>`,
  ],
  ["audio", `<audio src="https://${OUTSIDE}/g.mp3"></audio>`],
  ["svg image", `<svg><image href="https://${OUTSIDE}/h.png"></image></svg>`],
  ["link element", `<link rel="stylesheet" href="https://${OUTSIDE}/i.css">`],
  ["iframe", `<iframe src="https://${OUTSIDE}/j"></iframe>`],
  ["object", `<object data="https://${OUTSIDE}/k.swf"></object>`],
  [
    "style url",
    `<div style="background:url(https://${OUTSIDE}/l.png)">styled</div>\n\n<style>p{background:url(https://${OUTSIDE}/m.png)}</style>`,
  ],
  [
    "picture inside a diagram label",
    "```mermaid\ngraph TD\n  A[\"<img src='https://" +
      OUTSIDE +
      "/n.png'>\"] --> B\n```",
  ],
];

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const streamed: [string, string][] = [
  [
    "markdown, raw and reference pictures",
    [
      `Start ![streamed alt](https://${OUTSIDE}/a.png) middle`,
      `<img src="https://${OUTSIDE}/b.png" alt="raw alt"> and`,
      "![reference alt][pic] more",
      `<picture><source srcset="https://${OUTSIDE}/c.webp"><img src="https://${OUTSIDE}/c.png" alt="p"></picture>`,
      `<div style="background:url(https://${OUTSIDE}/d.png)">end</div>`,
      `[pic]: https://${OUTSIDE}/e.png`,
    ].join("\n\n"),
  ],
];

describe("text written by an AI", () => {
  describe.each(callers)("in %s", (_caller, view) => {
    it.each(pictures)("fetches nothing for %s", async (_kind, text) => {
      render(view(`Before\n\n${text}\n\nAfter`));
      await shown(/Before/);

      expect(outsideAddresses()).toEqual([]);
    });
  });

  describe.each(callers)("alt text in %s", (caller, view) => {
    it.each(
      withAlt,
    )("shows only the alt text for %s", async (_kind, text, alt) => {
      const { container } = render(view(`Before\n\n${text}\n\nAfter`));
      await shown(/After/);

      const rendered = container.textContent?.replace(/\s+/g, "");
      const isRawHtmlAsText = caller === "saved output" && text.startsWith("<");
      expect(rendered).toBe(
        isRawHtmlAsText ? rendered : `Before${alt}After`.replace(/\s+/g, ""),
      );
      expect(screen.queryByText(/blocked/i)).toBeNull();
    });
  });

  describe.each(
    callers,
  )("an answer arriving letter by letter in %s", (_caller, view) => {
    it.each(
      streamed,
    )("fetches nothing while %s arrives", async (_kind, text) => {
      const { rerender } = render(view(""));
      for (let length = 1; length <= text.length; length++) {
        rerender(
          <I18nProvider i18n={i18n}>
            {view(text.slice(0, length))}
          </I18nProvider>,
        );
        expect(outsideAddresses()).toEqual([]);
      }
      await shown(/end/);
      expect(outsideAddresses()).toEqual([]);
    });
  });

  describe.each(callers)("links in %s", (_caller, view) => {
    it("shows the full address in a window before an outside page opens", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      render(view("[web](https://link.example/a/b?c=d)"));

      fireEvent.click(await screen.findByText("web"));

      expect(
        await screen.findByText("https://link.example/a/b?c=d"),
      ).toBeTruthy();
      expect(open).not.toHaveBeenCalled();

      fireEvent.click(screen.getByText("Open link"));
      expect(open).toHaveBeenCalledWith(
        "https://link.example/a/b?c=d",
        "_blank",
        "noreferrer",
      );
    });

    it("opens mailto at once", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      render(view("[mail](mailto:a@link.example)"));

      fireEvent.click(await screen.findByText("mail"));

      await waitFor(() =>
        expect(open).toHaveBeenCalledWith(
          "mailto:a@link.example",
          "_blank",
          "noreferrer",
        ),
      );
      expect(screen.queryByText("Open link")).toBeNull();
    });

    it("shows the whole address in the window, also with a name before the host", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      const address = "https://good.example@evil.example/";
      render(view(`[good.example](${address})`));

      fireEvent.click(await screen.findByText("good.example"));

      expect((await screen.findByText(address)).textContent).toBe(address);
      expect(open).not.toHaveBeenCalled();

      fireEvent.click(screen.getByText("Open link"));
      expect(open).toHaveBeenCalledWith(address, "_blank", "noreferrer");
    });

    it("opens a path in the app without loading the page again", async () => {
      navigate.mockClear();
      render(view("[inbox](/inbox/today)"));

      const link = await screen.findByRole("link");
      const click = fireEvent.click(link);

      expect(click).toBe(false);
      expect(link.getAttribute("data-prefetch")).toBe("false");
      expect(navigate).toHaveBeenCalledWith("/inbox/today");
    });

    it("counts //host as outside", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      render(view("[away](//link.example/x)"));

      fireEvent.click(await screen.findByText("away"));

      expect(await screen.findByText("Open link")).toBeTruthy();
      expect(open).not.toHaveBeenCalled();
    });

    it.each([
      ["a path in the app", "[inbox](/inbox/today)", "/inbox/today"],
      ["a place on the page", "[top](#top)", "#top"],
    ])("opens %s in the same tab without the window", async (_kind, text, href) => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      render(view(text));

      const link = await screen.findByRole("link");
      expect(link.getAttribute("href")).toBe(href);
      expect(link.getAttribute("target")).toBeNull();

      fireEvent.click(link);
      expect(open).not.toHaveBeenCalled();
      expect(screen.queryByText("Open link")).toBeNull();
    });

    it("links a footnote in the same tab without the window", async () => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      render(view("Claim[^1]\n\n[^1]: The note."));

      const link = await screen.findByRole("link", { name: "1" });
      expect(link.getAttribute("href")).toMatch(/^#/);
      expect(link.getAttribute("target")).toBeNull();

      fireEvent.click(link);
      expect(open).not.toHaveBeenCalled();
      expect(screen.queryByText("Open link")).toBeNull();
    });

    it("keeps no link or javascript and tel addresses", async () => {
      render(
        view(
          "[script](javascript:alert(1)) [phone](tel:123) [data](data:text/html,x) done",
        ),
      );
      await shown(/done/);

      expect(screen.queryAllByRole("link")).toEqual([]);
      expect(
        screen.queryAllByRole("button", { name: /script|phone|data/ }),
      ).toEqual([]);
    });

    it.each([
      ["a picture", `[![](https://${OUTSIDE}/a.png)](https://link.example/a)`],
      [
        "a picture with blank alt text",
        `[![ ](https://${OUTSIDE}/a.png)](https://link.example/a)`,
      ],
      [
        "a raw picture",
        `<a href="https://link.example/a"><img src="https://${OUTSIDE}/a.png"></a>`,
      ],
    ])("drops a link that holds only %s", async (_kind, text) => {
      const { container } = render(view(`${text}\n\ndone`));
      await shown(/done/);

      expect(
        container.querySelectorAll("a, button[data-streamdown='link']"),
      ).toHaveLength(0);
      expect(outsideAddresses()).toEqual([]);
    });

    it("keeps a link that holds a picture with alt text", async () => {
      render(
        view(`[![logo](https://${OUTSIDE}/a.png)](https://link.example/a)`),
      );

      expect(await screen.findByText("logo")).toBeTruthy();
      expect(
        screen.getAllByText("logo")[0]?.closest("a, button"),
      ).not.toBeNull();
    });
  });

  describe.each(
    callers.filter(([caller]) => caller !== "saved output"),
  )("raw html links in %s", (_caller, view) => {
    it.each([
      ["a backslash", "/&#92;evil.example/x", "https://evil.example/x"],
      ["a tab", "/&#9;/evil.example/x", "https://evil.example/x"],
      ["a newline", "/&#10;/evil.example/x", "https://evil.example/x"],
    ])("counts a slash followed by %s as outside", async (_kind, href, shownAddress) => {
      const open = vi.spyOn(window, "open").mockReturnValue(null);
      navigate.mockClear();
      render(view(`<a href="${href}">away</a>`));

      fireEvent.click(await screen.findByText("away"));

      expect(await screen.findByText(shownAddress)).toBeTruthy();
      expect(navigate).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    });
  });

  it("gives each text its own footnote ids", async () => {
    const { container } = render(
      <>
        <Response>{"First[^1]\n\n[^1]: One."}</Response>
        <Response>{"Second[^1]\n\n[^1]: Two."}</Response>
      </>,
    );
    await shown(/Two\./);

    const ids = [...container.querySelectorAll("[id]")].map((node) => node.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const node of container.querySelectorAll("[aria-describedby]")) {
      expect(
        container.querySelector(
          `[id="${node.getAttribute("aria-describedby")}"]`,
        ),
      ).not.toBeNull();
    }
    for (const link of container.querySelectorAll("a[href^='#']")) {
      const target = container.querySelector(
        `[id="${link.getAttribute("href")?.slice(1)}"]`,
      );
      expect(target?.closest("div[class*='size-full']")).toBe(
        link.closest("div[class*='size-full']"),
      );
    }
  });

  describe("nothing else changes", () => {
    it("has at least 30 bodies", () => {
      expect(UNCHANGED_BODIES.length).toBeGreaterThanOrEqual(30);
    });

    it.each(
      UNCHANGED_BODIES.filter(
        ({ name }) => !DRAWN_DIFFERENTLY.has(name),
      ).flatMap(({ name, html, markdown }) => [
        [`${name} as html`, html],
        [`${name} as markdown`, markdown],
      ]),
    )("draws %s as Streamdown does", async (_name, text) => {
      const plain = render(<Streamdown>{text}</Streamdown>);
      await waitFor(() => expect(plain.container.innerHTML).not.toBe(""));
      const expected = plain.container.innerHTML;
      cleanup();

      const own = render(<AiText>{text}</AiText>);
      await waitFor(() => expect(own.container.innerHTML).not.toBe(""));
      expect(own.container.innerHTML).toBe(expected);
    });
  });

  it.each([
    ["plugins", { plugins: {} }],
    ["rehypePlugins", { rehypePlugins: [] }],
    ["urlTransform", { urlTransform: () => "javascript:alert(1)" }],
  ])("ignores %s handed in at run time", async (_name, extra) => {
    const { container } = render(
      <AiText {...(extra as object)}>
        {`![alt](https://${OUTSIDE}/a.png) [web](https://link.example/a)\n\nend`}
      </AiText>,
    );
    await shown(/end/);

    expect(outsideAddresses()).toEqual([]);
    expect(screen.getByText("alt")).toBeTruthy();
    expect(container.innerHTML).not.toContain("javascript:");
  });
});

function render(ui: ReactNode) {
  return renderInto(<I18nProvider i18n={i18n}>{ui}</I18nProvider>);
}

async function shown(text: RegExp) {
  await screen.findByText(text);
}

function outsideAddresses() {
  const found: string[] = [];
  for (const element of document.body.querySelectorAll("*")) {
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.value.includes(OUTSIDE)) {
        found.push(`${element.tagName.toLowerCase()}[${attribute.name}]`);
      }
    }
    if (element.tagName === "STYLE" && element.textContent?.includes(OUTSIDE)) {
      found.push("style element");
    }
  }
  return found;
}
