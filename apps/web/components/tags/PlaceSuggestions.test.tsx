/** @vitest-environment jsdom */

import React from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig, useSWRConfig } from "swr";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { React?: typeof React }).React = React;

const mocks = vi.hoisted(() => ({
  answer: { value: undefined as unknown },
  requested: [] as string[],
  decideTag: vi.fn(),
  refuseProject: vi.fn(),
  addToProject: vi.fn(),
  undoAdd: vi.fn(),
  undo: vi.fn(),
  watch: vi.fn(),
  toastUndo: vi.fn(),
  toastError: vi.fn(),
  refresh: vi.fn(),
}));

vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "acc_1" }),
}));
vi.mock("@/components/Toast", () => ({
  toastError: (...args: unknown[]) => mocks.toastError(...args),
  toastUndo: (...args: unknown[]) => mocks.toastUndo(...args),
}));
vi.mock("@/components/AddToProject", () => ({
  watch: (...args: unknown[]) => mocks.watch(...args),
}));
vi.mock("@/utils/actions/engine-tags", () => ({
  decideTagSuggestionAction: (...args: unknown[]) => mocks.decideTag(...args),
  refuseProjectSuggestionAction: (...args: unknown[]) =>
    mocks.refuseProject(...args),
  undoSuggestionDecisionsAction: (...args: unknown[]) => mocks.undo(...args),
}));
vi.mock("@/utils/actions/projects", () => ({
  addToProjectAction: (...args: unknown[]) => mocks.addToProject(...args),
  undoAddToProjectAction: (...args: unknown[]) => mocks.undoAdd(...args),
}));
vi.mock("@/components/tags/use-tags", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/tags/use-tags")>()),
  refreshAllTags: (...args: unknown[]) => mocks.refresh(...args),
}));
vi.mock("@/utils/error", () => ({
  getActionErrorMessage: (error: { serverError?: string }) =>
    error.serverError ?? "Something went wrong",
}));

import { PlaceSuggestions } from "@/components/tags/PlaceSuggestions";
import { suggestionsKey } from "@/components/tags/use-tags";

const mail = {
  kind: "email" as const,
  emailAccountId: "acc_1",
  threadId: "thread-1",
};
const file = { kind: "file" as const, fileId: "file-1" };
const tag = { kind: "tag", id: "t1", name: "Acme", tagKind: "company" };
const project = (people: number) => ({
  kind: "project",
  id: "p1",
  name: "Harbor",
  people,
});

const probed = { mutate: undefined as undefined | (() => Promise<unknown>) };
function Probe() {
  const { mutate } = useSWRConfig();
  probed.mutate = () => mutate(() => true);
  return null;
}

function renderFor(place: object, suggestions: unknown[]) {
  mocks.answer.value = { suggestions };
  return render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        fetcher: async (url: string) => {
          mocks.requested.push(url);
          if (mocks.answer.value instanceof Error) throw mocks.answer.value;
          return mocks.answer.value;
        },
      }}
    >
      <Probe />
      <PlaceSuggestions place={place as never} enabled />
    </SWRConfig>,
  );
}

beforeEach(() => {
  mocks.answer.value = undefined;
  mocks.requested = [];
  for (const fn of [
    mocks.decideTag,
    mocks.refuseProject,
    mocks.addToProject,
    mocks.undoAdd,
    mocks.undo,
    mocks.watch,
    mocks.toastUndo,
    mocks.toastError,
    mocks.refresh,
  ])
    fn.mockReset();
  mocks.watch.mockResolvedValue(undefined);
  mocks.refresh.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("suggested tags", () => {
  it("asks for the place as JSON and shows the tag with a dotted edge", async () => {
    const { container } = renderFor(mail, [tag]);
    expect(await screen.findByText("Acme")).toBeTruthy();
    expect(mocks.requested[0]).toBe(
      `/api/engine/tags/suggestions?place=${encodeURIComponent(JSON.stringify(mail))}`,
    );
    expect(container.querySelector("[data-suggested]")?.className).toContain(
      "before:border-dashed",
    );
  });

  it("works out the suggestions again only for its own place after its answers", async () => {
    mocks.decideTag.mockResolvedValue({ data: { decisionId: "d1" } });
    renderFor(mail, [tag]);
    fireEvent.click(
      await screen.findByRole("button", { name: /^Accept Acme/ }),
    );
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
    expect(mocks.refresh.mock.calls[0][1]).toEqual([mail]);
  });

  it("gives both buttons of a chip a larger tap area on a phone", async () => {
    renderFor(mail, [tag]);
    const accept = await screen.findByRole("button", { name: /^Accept Acme/ });
    const refuse = screen.getByRole("button", { name: "Refuse tag Acme" });
    expect(accept.className).toContain("max-sm:after:-inset-");
    expect(refuse.className).toContain("max-sm:after:-inset-");
  });

  it("Yes hides the chip at once, sends the decision for the place and offers Undo", async () => {
    mocks.decideTag.mockResolvedValue({ data: { decisionId: "d1" } });
    renderFor(mail, [tag]);
    fireEvent.click(
      await screen.findByRole("button", { name: /^Accept Acme/ }),
    );
    await waitFor(() => expect(screen.queryByText("Acme")).toBeNull());
    expect(mocks.decideTag).toHaveBeenCalledWith({
      place: mail,
      tagId: "t1",
      action: "accept",
    });
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled());
  });

  it("No sends a refusal, and Undo gives the chip back", async () => {
    mocks.decideTag.mockResolvedValue({ data: { decisionId: "d2" } });
    mocks.undo.mockResolvedValue({ data: undefined });
    renderFor(file, [tag]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Refuse tag Acme" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    expect(mocks.decideTag.mock.calls[0][0]).toMatchObject({
      place: file,
      action: "refuse",
    });
    expect(screen.queryByText("Acme")).toBeNull();
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.undo).toHaveBeenCalledWith({ decisionIds: ["d2"] });
    expect(await screen.findByText("Acme")).toBeTruthy();
  });

  it("shows a chip again when it is suggested again after the answer was read back", async () => {
    mocks.decideTag.mockResolvedValue({ data: { decisionId: "d3" } });
    renderFor(file, [tag]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Refuse tag Acme" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    expect(screen.queryByText("Acme")).toBeNull();
    mocks.answer.value = { suggestions: [] };
    await probed.mutate?.();
    mocks.answer.value = { suggestions: [tag] };
    await probed.mutate?.();
    expect(await screen.findByText("Acme")).toBeTruthy();
  });

  it("keeps the answer for another place until that place's data says it is gone", async () => {
    mocks.decideTag.mockResolvedValue({ data: { decisionId: "d4" } });
    const view = renderFor(file, [tag]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Refuse tag Acme" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    mocks.answer.value = { suggestions: [tag] };
    view.rerender(
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          fetcher: async () => mocks.answer.value,
        }}
      >
        <PlaceSuggestions place={mail as never} enabled />
      </SWRConfig>,
    );
    await screen.findByText("Acme");
    view.rerender(
      <SWRConfig
        value={{
          provider: () => new Map(),
          dedupingInterval: 0,
          fetcher: async () => mocks.answer.value,
        }}
      >
        <PlaceSuggestions place={file as never} enabled />
      </SWRConfig>,
    );
    expect(await screen.findByText("Acme")).toBeTruthy();
  });

  it("hides the chips of a place while its suggestions are read again", async () => {
    renderFor(file, [tag]);
    expect(await screen.findByText("Acme")).toBeTruthy();
    const { refreshAllTags: real } = await vi.importActual<
      typeof import("@/components/tags/use-tags")
    >("@/components/tags/use-tags");
    let finish = () => {};
    const mutate = vi.fn((filter: (key: unknown) => boolean) =>
      filter(suggestionsKey(file))
        ? new Promise<void>((resolve) => {
            finish = resolve;
          })
        : Promise.resolve(),
    );
    const refreshing = real(mutate as never, [file]);
    await waitFor(() => expect(screen.queryByText("Acme")).toBeNull());
    finish();
    await refreshing;
    expect(await screen.findByText("Acme")).toBeTruthy();
  });

  it("an Undo that comes too late says so and leaves the chip away", async () => {
    mocks.decideTag.mockResolvedValue({ data: { decisionId: "d2" } });
    mocks.undo.mockResolvedValue({
      serverError: "This has changed since; it cannot be undone.",
    });
    renderFor(mail, [tag]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Refuse tag Acme" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "This has changed since; it cannot be undone.",
    });
    expect(screen.queryByText("Acme")).toBeNull();
  });

  it("brings the chip back with the error when the answer is not saved", async () => {
    mocks.decideTag.mockResolvedValue({
      serverError: "Couldn't reach tags. Try again.",
    });
    renderFor(mail, [tag]);
    fireEvent.click(
      await screen.findByRole("button", { name: /^Accept Acme/ }),
    );
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "Couldn't reach tags. Try again.",
    });
    expect(await screen.findByText("Acme")).toBeTruthy();
    expect(mocks.toastUndo).not.toHaveBeenCalled();
  });

  it("two presses send one decision", async () => {
    mocks.decideTag.mockResolvedValue({ data: { decisionId: "d1" } });
    renderFor(mail, [tag]);
    const yes = await screen.findByRole("button", { name: /^Accept Acme/ });
    fireEvent.click(yes);
    fireEvent.click(yes);
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    expect(mocks.decideTag).toHaveBeenCalledTimes(1);
  });
});

describe("quiet when there is nothing or the call fails", () => {
  it("shows nothing, says nothing, when the call fails", async () => {
    mocks.answer.value = new Error("boom");
    const { container } = render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          fetcher: async () => {
            throw new Error("boom");
          },
        }}
      >
        <PlaceSuggestions place={mail} enabled />
      </SWRConfig>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.textContent).toBe("");
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("asks nothing for a chat conversation or when it is off", async () => {
    renderFor({ kind: "conversation", conversationId: "c1" }, [tag]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.requested).toEqual([]);
    cleanup();
    render(
      <SWRConfig
        value={{
          provider: () => new Map(),
          fetcher: async (url: string) => mocks.requested.push(url),
        }}
      >
        <PlaceSuggestions place={mail} enabled={false} />
      </SWRConfig>,
    );
    expect(mocks.requested).toEqual([]);
  });
});

describe("suggested projects", () => {
  it("says how many see it, counting you, and 'only you' for one", async () => {
    renderFor(mail, [project(4)]);
    expect(
      await screen.findByText("Add to Harbor · 4 people see it"),
    ).toBeTruthy();
    cleanup();
    renderFor(mail, [project(1)]);
    expect(
      await screen.findByText("Add to Harbor · only you see it"),
    ).toBeTruthy();
  });

  it("Yes adds the conversation, says so with Undo, and Undo takes out only what it added", async () => {
    mocks.addToProject.mockResolvedValue({
      data: { itemIds: ["m1", "m2"], rowIds: ["r2"], added: 1, known: 1 },
    });
    mocks.undoAdd.mockResolvedValue({ data: undefined });
    renderFor(mail, [project(4)]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add to Harbor" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    expect(mocks.addToProject).toHaveBeenCalledWith({
      projectId: "p1",
      target: { kind: "thread", emailAccountId: "acc_1", id: "thread-1" },
    });
    expect(mocks.toastUndo.mock.calls[0][0].message).toBe(
      "Adding this conversation to Harbor",
    );
    expect(mocks.watch).toHaveBeenCalledWith(
      { id: "p1", name: "Harbor", kind: "project", people: 4 },
      new Set(["m1", "m2"]),
      { done: "Added to Harbor", failed: "Couldn't be added" },
      expect.any(AbortSignal),
    );
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.undoAdd).toHaveBeenCalledWith({
      projectId: "p1",
      rowIds: ["r2"],
    });
    expect(mocks.watch.mock.calls[0][3].aborted).toBe(true);
    expect(await screen.findByText(/Add to Harbor/)).toBeTruthy();
  });

  it("a file says 'Adding to Harbor' and adds the file", async () => {
    mocks.addToProject.mockResolvedValue({
      data: { itemIds: ["f1"], rowIds: ["r1"], added: 1, known: 0 },
    });
    renderFor(file, [project(2)]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add to Harbor" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    expect(mocks.addToProject.mock.calls[0][0].target).toEqual({
      kind: "file",
      storageFileId: "file-1",
    });
    expect(mocks.toastUndo.mock.calls[0][0].message).toBe("Adding to Harbor");
  });

  it("the x refuses the project for the place, and Undo takes back exactly those decisions", async () => {
    mocks.refuseProject.mockResolvedValue({
      data: { decisionIds: ["d8", "d9"] },
    });
    renderFor(mail, [project(4)]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Don't suggest Harbor" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    expect(mocks.refuseProject).toHaveBeenCalledWith({
      place: mail,
      projectId: "p1",
    });
    expect(mocks.addToProject).not.toHaveBeenCalled();
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.undo.mock.calls).toEqual([[{ decisionIds: ["d8", "d9"] }]]);
  });

  it("a partly saved No says so, and keeps its Undo", async () => {
    mocks.refuseProject.mockResolvedValue({
      data: { decisionIds: ["d8"], complete: false },
    });
    mocks.undo.mockResolvedValue({ data: { complete: true } });
    renderFor(mail, [project(4)]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Don't suggest Harbor" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    const toast = mocks.toastUndo.mock.calls[0][0];
    expect(toast.message).toBe(
      "Only a part was saved. It may be suggested again.",
    );
    await toast.onUndo();
    expect(mocks.undo).toHaveBeenCalledWith({ decisionIds: ["d8"] });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it("a partly saved Undo says so, and gives the chip back", async () => {
    mocks.refuseProject.mockResolvedValue({
      data: { decisionIds: ["d8", "d9"], complete: true },
    });
    mocks.undo.mockResolvedValue({ data: { complete: false } });
    renderFor(mail, [project(4)]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Don't suggest Harbor" }),
    );
    await waitFor(() => expect(mocks.toastUndo).toHaveBeenCalled());
    await mocks.toastUndo.mock.calls[0][0].onUndo();
    expect(mocks.toastError).toHaveBeenCalledWith({
      description: "Only a part was undone.",
    });
    expect(await screen.findByText(/Add to Harbor/)).toBeTruthy();
  });

  it("says nothing was added, and keeps the chip, when it was not saved", async () => {
    mocks.addToProject.mockResolvedValue({ serverError: "Couldn't be added" });
    renderFor(mail, [project(4)]);
    fireEvent.click(
      await screen.findByRole("button", { name: "Add to Harbor" }),
    );
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(await screen.findByText(/Add to Harbor/)).toBeTruthy();
    expect(mocks.toastUndo).not.toHaveBeenCalled();
    expect(mocks.watch).not.toHaveBeenCalled();
  });

  it("wraps onto a new line when there is no room", async () => {
    const { container } = renderFor(mail, [tag, project(4)]);
    await screen.findByText("Acme");
    expect(container.firstElementChild?.className).toContain("flex-wrap");
  });
});
