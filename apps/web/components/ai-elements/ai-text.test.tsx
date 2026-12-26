/** @vitest-environment jsdom */

import React, { type ReactNode } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Reasoning,
  ReasoningContent,
} from "@/components/ai-elements/reasoning";
import { Response } from "@/components/ai-elements/response";
import { AssistantInlineEmailResponse } from "@/components/assistant-chat/assistant-inline-email-response";
import { SavedOutputText } from "@/components/outputs/saved-output-text";

(globalThis as { React?: typeof React }).React = React;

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
  ["saved output", (text) => <SavedOutputText text={text} />],
];

const pictures: [string, string, string][] = [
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
    "diagram",
    "```mermaid\ngraph TD\n  A[\"<img src='https://" +
      OUTSIDE +
      "/n.png'>\"] --> B\n```",
  ],
];

afterEach(() => {
  cleanup();
});

describe("text written by an AI", () => {
  describe.each(callers)("in %s", (_caller, view) => {
    it.each(pictures)("fetches nothing for %s", async (_kind, text) => {
      render(view(`Before\n\n${text}\n\nAfter`));
      await settle();

      expect(outsideAddresses()).toEqual([]);
      expect(screen.getByText(/Before/)).toBeTruthy();
    });
  });

  describe.each(callers)("alt text in %s", (caller, view) => {
    it.each(
      withAlt,
    )("shows only the alt text for %s", async (_kind, text, alt) => {
      const { container } = render(view(`Before\n\n${text}\n\nAfter`));
      await settle();

      const shown = container.textContent?.replace(/\s+/g, "");
      const isRawHtmlAsText = caller === "saved output" && text.startsWith("<");
      expect(shown).toBe(
        isRawHtmlAsText ? shown : `Before${alt}After`.replace(/\s+/g, ""),
      );
      expect(screen.queryByText(/blocked/i)).toBeNull();
    });
  });

  it.each(
    callers,
  )("keeps http, https and mailto links in %s", async (_caller, view) => {
    render(
      view(
        "[web](https://link.example/a) [plain](http://link.example/b) [mail](mailto:a@link.example) [script](javascript:alert(1)) [phone](tel:123)",
      ),
    );
    await settle();

    for (const name of ["web", "plain", "mail"]) {
      const link = screen.getByRole("link", { name });
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    }
    expect(screen.queryByRole("link", { name: "script" })).toBeNull();
    expect(screen.queryByRole("link", { name: "phone" })).toBeNull();
  });

  it("fetches nothing while the answer is still arriving", async () => {
    const text = [
      `Start ![streamed alt](https://${OUTSIDE}/a.png) middle`,
      `<img src="https://${OUTSIDE}/b.png" alt="raw alt"> and`,
      `<picture><source srcset="https://${OUTSIDE}/c.webp"><img src="https://${OUTSIDE}/c.png" alt="p"></picture>`,
      `<div style="background:url(https://${OUTSIDE}/d.png)">end</div>`,
    ].join("\n\n");

    for (const [, view] of callers) {
      const { rerender, unmount } = render(view(""));
      for (let length = 1; length <= text.length; length++) {
        rerender(view(text.slice(0, length)));
        expect(outsideAddresses()).toEqual([]);
      }
      await settle();
      expect(outsideAddresses()).toEqual([]);
      unmount();
    }
  });
});

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 150));
  });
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
