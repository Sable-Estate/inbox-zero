/** @vitest-environment jsdom */

import React, { type ReactNode } from "react";
import { setupI18n } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import {
  cleanup,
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
import { UNCHANGED_BODIES } from "@/utils/email/unchanged-bodies";
import { AiText } from "@/components/ai-elements/ai-text";
import { Response } from "@/components/ai-elements/response";
import { AssistantInlineEmailResponse } from "@/components/assistant-chat/assistant-inline-email-response";

(globalThis as { React?: typeof React }).React = React;

const i18n = setupI18n({ locale: "en", messages: { en: {} } });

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

  describe.each(callers)("alt text in %s", (_caller, view) => {
    it.each(
      withAlt,
    )("shows only the alt text for %s", async (_kind, text, alt) => {
      const { container } = render(view(`Before\n\n${text}\n\nAfter`));
      await shown(/After/);

      const rendered = container.textContent?.replace(/\s+/g, "");
      expect(rendered).toBe(`Before${alt}After`.replace(/\s+/g, ""));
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

  describe("nothing else changes", () => {
    it("has at least 30 bodies", () => {
      expect(UNCHANGED_BODIES.length).toBeGreaterThanOrEqual(30);
    });

    it.each(
      UNCHANGED_BODIES.flatMap(({ name, html, markdown }) => [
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
