// @vitest-environment jsdom

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import { NuqsTestingAdapter } from "nuqs/adapters/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isPhone: { value: false },
  pathname: { value: "/acc_1/projects" },
  answers: {} as Record<string, unknown>,
  execute: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  usePathname: () => mocks.pathname.value,
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock("next/link", () => ({
  default: ({ children, ...props }: React.ComponentProps<"a">) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock("@/providers/EmailAccountProvider", () => ({
  useAccount: () => ({ emailAccountId: "acc_1" }),
}));
vi.mock("../storage/use-is-phone", () => ({
  useIsPhone: () => mocks.isPhone.value,
}));
vi.mock("@/app/(app)/[emailAccountId]/storage/use-is-phone", () => ({
  useIsPhone: () => mocks.isPhone.value,
}));
vi.mock("next-safe-action/hooks", () => ({
  useAction: () => ({
    execute: mocks.execute,
    executeAsync: mocks.execute,
    isExecuting: false,
  }),
}));
vi.mock("@/utils/actions/projects", () => ({
  addPersonAction: {},
  changeProjectAction: {},
  createProjectAction: {},
  deleteProjectAction: {},
  leaveProjectAction: {},
  removeLeftShareAction: {},
  removePersonAction: {},
  removeProjectItemAction: {},
  restorePersonAction: {},
  retryProjectItemAction: {},
  takeOverProjectAction: {},
  undoDeleteProjectAction: {},
  undoRemoveProjectItemAction: {},
}));
vi.mock("@/components/Toast", () => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  toastUndo: vi.fn(),
}));
vi.mock("@/utils/error", () => ({
  captureException: vi.fn(),
  getActionErrorMessage: () => "Something went wrong",
}));
vi.mock("./ItemReader", () => ({ ItemReader: () => <div>reader</div> }));

import { ProjectsShell } from "./ProjectsShell";
import { ProjectPage } from "./ProjectPage";

const fetcher = async (url: string) => mocks.answers[url];

function view(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    data: {
      id: "p1",
      name: "Harbor",
      kind: "legal",
      archived: false,
      meId: "me",
      ownerId: "me",
      needsOwner: false,
      members: [
        { personId: "me", name: "Ana", role: "owner" },
        { personId: "dana", name: "Dana", role: "member" },
      ],
      items: [],
      correspondents: [],
      ...overrides,
    },
  };
}

function renderIn(ui: React.ReactNode) {
  return render(
    <NuqsTestingAdapter>
      <SWRConfig value={{ fetcher, dedupingInterval: 0 }}>{ui}</SWRConfig>
    </NuqsTestingAdapter>,
  );
}

beforeEach(() => {
  mocks.isPhone.value = false;
  mocks.pathname.value = "/acc_1/projects";
  mocks.execute.mockReset();
  mocks.answers = {
    "/api/user/projects": {
      status: "ok",
      data: [
        { id: "p1", name: "Harbor", kind: "legal", archived: false, items: 3 },
        {
          id: "p2",
          name: "Bridge",
          kind: "project",
          archived: false,
          items: 0,
        },
        {
          id: "p3",
          name: "Old job",
          kind: "project",
          archived: true,
          items: 1,
        },
      ],
    },
    "/api/user/projects/left-shares": { status: "ok", data: [] },
    "/api/user/projects/p1": view(),
  };
});
afterEach(cleanup);

describe("project list", () => {
  it("shows name, items and a tag per kind, and the four filters", async () => {
    renderIn(
      <ProjectsShell>
        <div>page</div>
      </ProjectsShell>,
    );
    expect(await screen.findByText("Harbor")).toBeDefined();
    expect(screen.getByText("3 items")).toBeDefined();
    expect(screen.getByText("Legal case").className).toContain("purple");
    expect(screen.getByText("Project").className).toContain("blue");
    // Archived ones are only under Archived.
    expect(screen.queryByText("Old job")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Archived" }));
    expect(screen.getByText("Old job")).toBeDefined();
    fireEvent.click(screen.getByRole("tab", { name: "Legal cases" }));
    expect(screen.queryByText("Old job")).toBeNull();
    expect(screen.getByText("Harbor")).toBeDefined();
    expect(screen.queryByText("Bridge")).toBeNull();
  });

  it("on a phone: first the list, then the page", async () => {
    mocks.isPhone.value = true;
    const { rerender } = renderIn(
      <ProjectsShell>
        <div>the page</div>
      </ProjectsShell>,
    );
    expect(await screen.findByText("Harbor")).toBeDefined();
    expect(screen.queryByText("the page")).toBeNull();
    // A button of the list is 44 px high.
    expect(
      screen.getByRole("button", { name: /New project/ }).className,
    ).toContain("min-h-[44px]");

    mocks.pathname.value = "/acc_1/projects/p1";
    rerender(
      <NuqsTestingAdapter>
        <SWRConfig value={{ fetcher, dedupingInterval: 0 }}>
          <ProjectsShell>
            <div>the page</div>
          </ProjectsShell>
        </SWRConfig>
      </NuqsTestingAdapter>,
    );
    expect(screen.getByText("the page")).toBeDefined();
    expect(screen.queryByText("Harbor")).toBeNull();
  });

  it("says Projects can't be reached, with Try again, and the rest of the page stays", async () => {
    mocks.answers["/api/user/projects"] = { status: "unreachable" };
    renderIn(
      <ProjectsShell>
        <div>page</div>
      </ProjectsShell>,
    );
    expect(
      await screen.findByText("Projects can't be reached right now"),
    ).toBeDefined();
    expect(screen.getByRole("button", { name: "Try again" })).toBeDefined();
    expect(screen.getByText("page")).toBeDefined();
  });
});

describe("project page", () => {
  it("has name, tag, Add a person, Copy link and the five tabs; empty text when nothing is in it", async () => {
    renderIn(<ProjectPage projectId="p1" />);
    expect(await screen.findByText("Harbor")).toBeDefined();
    expect(screen.getByText("Legal case")).toBeDefined();
    expect(screen.getByRole("button", { name: /Add a person/ })).toBeDefined();
    expect(screen.getByRole("button", { name: /Copy link/ })).toBeDefined();
    for (const tab of ["Everything", "Emails", "Files", "Outputs", "People"])
      expect(screen.getByRole("tab", { name: tab })).toBeDefined();
    expect(
      screen.getByText(
        "Nothing here yet. Open an email or a file and choose Add to project.",
      ),
    ).toBeDefined();
  });

  it("shows Adding… to the adder, and Couldn't be added with Try again", async () => {
    const item = (id: string, state: string) => ({
      id,
      kind: "email",
      title: "",
      threadId: null,
      sentAt: null,
      mime: null,
      size: null,
      sharedBy: { personId: "me", name: "Ana" },
      mine: true,
      state,
      failReason: null,
      openInEmails: null,
      parentOf: null,
    });
    mocks.answers["/api/user/projects/p1"] = view({
      items: [item("a", "adding"), item("b", "failed")],
    });
    renderIn(<ProjectPage projectId="p1" />);
    expect(await screen.findByText("Adding…")).toBeDefined();
    expect(screen.getByText("Couldn't be added")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(mocks.execute).toHaveBeenCalledWith({
      projectId: "p1",
      itemId: "b",
    });
  });

  it("tells the adder why an item could not be added", async () => {
    mocks.answers["/api/user/projects/p1"] = view({
      items: [
        {
          id: "b",
          kind: "email",
          title: "",
          threadId: null,
          sentAt: null,
          mime: null,
          size: null,
          sharedBy: { personId: "me", name: "Ana" },
          mine: true,
          state: "failed",
          failReason: "removed",
          openInEmails: null,
          parentOf: null,
        },
      ],
    });
    renderIn(<ProjectPage projectId="p1" />);
    expect(
      await screen.findByText(
        "Couldn't be added · It was taken out of the project while it was being added.",
      ),
    ).toBeDefined();
  });

  it("offers Take over only when the project has no owner", async () => {
    renderIn(<ProjectPage projectId="p1" />);
    await screen.findByText("Harbor");
    expect(screen.queryByRole("button", { name: "Take over" })).toBeNull();
    cleanup();

    mocks.answers["/api/user/projects/p1"] = view({
      ownerId: null,
      needsOwner: true,
      meId: "dana",
    });
    renderIn(<ProjectPage projectId="p1" />);
    const button = await screen.findByRole("button", { name: "Take over" });
    fireEvent.click(button);
    expect(mocks.execute).toHaveBeenCalledWith({ projectId: "p1" });
  });

  it("says one identical thing for an unknown project and one you are not in", async () => {
    mocks.answers["/api/user/projects/p1"] = { status: "unavailable" };
    renderIn(<ProjectPage projectId="p1" />);
    await waitFor(() =>
      expect(screen.getByText("This page isn't available")).toBeDefined(),
    );
  });

  it("on a phone the buttons are 44 px high and Back leads to the list", async () => {
    mocks.isPhone.value = true;
    renderIn(<ProjectPage projectId="p1" />);
    await screen.findByText("Harbor");
    for (const [role, name] of [
      ["button", /Add a person/],
      ["button", /Copy link/],
      ["link", /Back/],
    ] as const) {
      expect(screen.getByRole(role, { name }).className).toContain(
        "min-h-[44px]",
      );
    }
    expect(
      screen.getByRole("link", { name: "Back" }).getAttribute("href"),
    ).toBe("/acc_1/projects");
  });
});
