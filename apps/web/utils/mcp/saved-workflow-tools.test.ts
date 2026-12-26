import { beforeEach, describe, expect, it, vi } from "vitest";
import { FakeSavedWorkflowsEngine } from "@/__tests__/helpers/engine-fake-saved-workflows";

vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: "https://engine.example.test",
    ENGINE_SERVICE_KEY: "made-up-service-key",
    ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
    NEXT_PUBLIC_BASE_URL: "https://app.example.test",
  },
}));
vi.mock("@/utils/prisma");
vi.mock("next/server", () => ({
  after: (job: () => unknown) => {
    job();
  },
}));
vi.mock("@/utils/mcp/account-selection", () => ({
  listMcpEmailAccounts: vi.fn(async () => [{ id: "ea1" }]),
}));
vi.mock("@/utils/workflows/drive-copy", async (importActual) => ({
  ...(await importActual<typeof import("@/utils/workflows/drive-copy")>()),
  copyWorkflowToDrive: vi.fn(async () => undefined),
  trashWorkflowCopy: vi.fn(async () => undefined),
}));

import prisma from "@/utils/__mocks__/prisma";
import { copyWorkflowToDrive } from "@/utils/workflows/drive-copy";
import {
  listWorkflowsForMcp,
  readWorkflowForMcp,
  saveWorkflowForMcp,
  WorkflowToolError,
} from "@/utils/mcp/saved-workflow-tools";

const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  trace: vi.fn(),
  with: vi.fn(),
} as never;

const people: Record<string, { id: string; orgId: string }> = {
  anna: { id: "p-anna", orgId: "o1" },
  ben: { id: "p-ben", orgId: "o1" },
};

let engine: FakeSavedWorkflowsEngine;

beforeEach(() => {
  vi.clearAllMocks();
  engine = new FakeSavedWorkflowsEngine();
  vi.stubGlobal("fetch", engine.fetch);
  prisma.enginePerson.findFirst.mockImplementation(
    (async ({ where }: { where: { userId: string } }) =>
      people[where.userId] ?? null) as never,
  );
  prisma.engineConnection.findMany.mockImplementation((async ({
    where,
  }: {
    where: { personId: string };
  }) => [
    {
      id: `conn-of-${where.personId}`,
      source: "gmail",
      sourceRowId: `ea-of-${where.personId}`,
    },
  ]) as never);
  prisma.emailAccount.findMany.mockImplementation((async ({
    where,
  }: {
    where: { id: { in: string[] } };
  }) =>
    where.id.in.map((id) => ({
      id,
      email: `${id}@mail.example.test`,
    }))) as never);
  prisma.oauthClient.findUnique.mockResolvedValue({
    name: "Test AI app",
  } as never);
});

const newItem = { type: "new_item", sources: ["gmail"], words: ["invoice"] };
const findStep = { id: "a", do: "find", instruction: "Find the invoice." };
const sendStep = {
  id: "b",
  do: "send",
  instruction: "Send a short thanks.",
  to: ["sender"],
};

function save(userId: string, args: Record<string, unknown>) {
  return saveWorkflowForMcp({ userId, clientId: "c1", args, logger });
}

async function refusal(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (e) => e,
  );
  expect(error).toBeInstanceOf(WorkflowToolError);
  return (error as Error).message;
}

function linkOnly(id: string, source = "gmail") {
  prisma.engineConnection.findMany.mockResolvedValue([
    { id, source, sourceRowId: `ea-${id}` },
  ] as never);
}

function bodies() {
  return engine.saveRequests().map((r) => JSON.stringify(r.body));
}

describe("save_workflow", () => {
  it("makes a new workflow at once, with the app name and a link", async () => {
    const result = await save("anna", {
      name: "Invoices",
      trigger: newItem,
      steps: [findStep],
    });
    expect(result).toMatchObject({
      version: 1,
      state: "ready",
      href: expect.stringMatching(/\/ea1\/workflows\/wf-/),
    });
    expect(result).not.toHaveProperty("needsYourOk");
    const [request] = engine.saveRequests();
    expect(request.path).toBe("/v1/workflows");
    expect(request.body).toMatchObject({
      name: "Invoices",
      kind: "workflow",
      app: "Test AI app",
      trigger: {
        type: "new_item",
        match: { sources: ["gmail"], words: ["invoice"] },
      },
    });
    expect(copyWorkflowToDrive).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "anna", emailAccountId: "ea1" }),
    );
  });

  it("makes no second workflow when the same call comes twice", async () => {
    const args = { name: "Invoices", trigger: newItem, steps: [findStep] };
    const first = (await save("anna", args)) as { id: string };
    const second = (await save("anna", args)) as {
      id: string;
      version: number;
    };
    expect(second.id).toBe(first.id);
    expect(second.version).toBe(1);
    expect(engine.workflowIds()).toHaveLength(1);
    expect(engine.allVersions(first.id)).toHaveLength(1);
  });

  it("saves the next version of a changed workflow and keeps its kind", async () => {
    const first = (await save("anna", {
      name: "Invoices",
      trigger: newItem,
      steps: [findStep],
    })) as { id: string };
    const second = await save("anna", {
      workflowId: first.id,
      version: 1,
      name: "Invoices 2",
      trigger: newItem,
      steps: [findStep],
    });
    expect(second).toMatchObject({ id: first.id, version: 2 });
    expect(engine.saveRequests()[1].body).toMatchObject({
      from: 1,
      kind: "workflow",
    });
  });

  it("tells the AI to read again when the workflow changed meanwhile", async () => {
    const first = (await save("anna", {
      name: "Invoices",
      trigger: newItem,
      steps: [findStep],
    })) as { id: string };
    await save("anna", {
      workflowId: first.id,
      version: 1,
      name: "Invoices B",
      trigger: newItem,
      steps: [findStep],
    });
    const message = await refusal(
      save("anna", {
        workflowId: first.id,
        version: 1,
        name: "Invoices C",
        trigger: newItem,
        steps: [findStep],
      }),
    );
    expect(message).toContain("Read it again, then save with the new version");
    expect(engine.allVersions(first.id)).toHaveLength(2);
  });

  it("cannot change a colleague's workflow, nor one that is gone", async () => {
    const mine = (await save("anna", {
      name: "Invoices",
      trigger: newItem,
      steps: [findStep],
    })) as { id: string };
    engine.share(mine.id, "p-ben");
    await save("ben", {
      name: "Own",
      trigger: { type: "hand" },
      steps: [findStep],
    });
    const before = engine.saveRequests().length;
    const message = await refusal(
      save("ben", {
        workflowId: mine.id,
        version: 1,
        name: "Hijack",
        trigger: { type: "hand" },
        steps: [findStep],
      }),
    );
    expect(message).toMatch(/colleague/i);
    expect(engine.saveRequests()).toHaveLength(before);

    engine.remove(mine.id);
    expect(
      await refusal(
        save("anna", {
          workflowId: mine.id,
          version: 1,
          name: "x",
          trigger: { type: "hand" },
          steps: [findStep],
        }),
      ),
    ).toMatch(/no longer exists|gone/i);
  });

  it.each([
    ["post", { id: "p", do: "post", instruction: "Post it.", to: ["channel"] }],
    [
      "invite",
      { id: "p", do: "invite", instruction: "Invite.", to: ["a@example.test"] },
    ],
    [
      "channel recipient",
      { id: "p", do: "send", instruction: "Send.", to: ["channel"] },
    ],
  ])("refuses %s as not possible yet and sends nothing to the engine", async (_n, step) => {
    const message = await refusal(
      save("anna", { name: "W", trigger: { type: "hand" }, steps: [step] }),
    );
    expect(message).toContain("Not possible yet");
    expect(engine.saveRequests()).toHaveLength(0);
  });

  it("refuses recipients on a step that does not send, and sender with a hand trigger", async () => {
    expect(
      await refusal(
        save("anna", {
          name: "W",
          trigger: { type: "hand" },
          steps: [
            { id: "a", do: "archive", instruction: "Archive.", to: ["me"] },
          ],
        }),
      ),
    ).toMatch(/can't have recipients/);
    expect(
      await refusal(
        save("anna", {
          name: "W",
          trigger: { type: "hand" },
          steps: [{ ...sendStep, to: ["sender"] }],
        }),
      ),
    ).toMatch(/new_item/);
    expect(engine.saveRequests()).toHaveLength(0);
  });

  it("turns tag names into ids, and names an unknown tag", async () => {
    const tagId = engine.addTag("p-anna", "Clients");
    await save("anna", {
      name: "W",
      trigger: { ...newItem, tags: ["clients"] },
      steps: [findStep],
    });
    expect(engine.saveRequests()[0].body).toMatchObject({
      trigger: { match: { tags: [tagId] } },
    });
    const message = await refusal(
      save("anna", {
        name: "W2",
        trigger: { ...newItem, tags: ["Nonexistent"] },
        steps: [findStep],
      }),
    );
    expect(message).toContain("Nonexistent");
  });

  it("keeps an id and a project already in the workflow", async () => {
    const tagId = engine.addTag("p-anna", "Clients");
    const first = (await save("anna", {
      name: "W",
      trigger: { ...newItem, tags: ["Clients"] },
      steps: [findStep],
    })) as { id: string };
    // Write a project into the stored trigger the way the screen would.
    const stored = engine.latest(first.id)!;
    (stored.trigger as { match: Record<string, unknown> }).match.subject_id =
      "proj-1";
    stored.steps[0].subject_id = "proj-2";
    await save("anna", {
      workflowId: first.id,
      version: 1,
      name: "W",
      trigger: { ...newItem, tags: [tagId] },
      steps: [findStep],
    });
    expect(engine.saveRequests()[1].body).toMatchObject({
      trigger: { match: { tags: [tagId], subject_id: "proj-1" } },
      steps: [{ id: "a", subject_id: "proj-2" }],
    });
  });

  it("gives a new sending step the first mailbox, a reply none, and keeps them on change", async () => {
    const first = (await save("anna", {
      name: "W",
      trigger: newItem,
      steps: [
        sendStep,
        { id: "c", do: "reply", instruction: "Reply.", to: ["thread"] },
        { id: "d", do: "forward", instruction: "Forward.", to: ["me"] },
      ],
    })) as { id: string };
    const steps = (
      engine.saveRequests()[0].body as { steps: Record<string, unknown>[] }
    ).steps;
    expect(steps[0]).toMatchObject({
      connection_id: "conn-of-p-anna",
      source: "gmail",
    });
    expect(steps[1]).not.toHaveProperty("connection_id");
    expect(steps[1]).not.toHaveProperty("source");
    expect(steps[2]).toMatchObject({
      connection_id: "conn-of-p-anna",
      source: "gmail",
    });

    engine.latest(first.id)!.steps[0].connection_id = "conn-old";
    linkOnly("conn-old");
    await save("anna", {
      workflowId: first.id,
      version: 1,
      name: "W",
      trigger: newItem,
      steps: [sendStep, findStep],
    });
    expect(engine.saveRequests()[1].body).toMatchObject({
      steps: [{ id: "b", connection_id: "conn-old" }, { id: "a" }],
    });
  });

  it("does not give a new step without an id the settings of a removed one", async () => {
    const first = (await save("anna", {
      name: "W",
      trigger: newItem,
      steps: [sendStep],
    })) as { id: string };
    const old = engine.latest(first.id)!;
    old.steps[0].id = "step-1";
    old.steps[0].connection_id = "conn-old";
    old.steps[0].subject_id = "proj-old";
    await save("anna", {
      workflowId: first.id,
      version: 1,
      name: "W",
      trigger: newItem,
      steps: [{ do: "send", instruction: "A new one.", to: ["sender"] }],
    });
    const step = (
      engine.saveRequests()[1].body as { steps: Record<string, unknown>[] }
    ).steps[0];
    expect(step.id).not.toBe("step-1");
    expect(step.connection_id).toBe("conn-of-p-anna");
    expect(step).not.toHaveProperty("subject_id");
  });

  it("keeps the mailbox when a step turns from send into forward", async () => {
    const first = (await save("anna", {
      name: "W",
      trigger: newItem,
      steps: [sendStep],
    })) as { id: string };
    engine.latest(first.id)!.steps[0].connection_id = "conn-old";
    linkOnly("conn-old");
    await save("anna", {
      workflowId: first.id,
      version: 1,
      name: "W",
      trigger: newItem,
      steps: [{ ...sendStep, do: "forward" }],
    });
    expect(engine.saveRequests()[1].body).toMatchObject({
      steps: [{ id: "b", do: "forward", connection_id: "conn-old" }],
    });
  });

  it("answers a repeated change with the saved version, not a conflict", async () => {
    const first = (await save("anna", {
      name: "W",
      trigger: newItem,
      steps: [findStep],
    })) as { id: string };
    const change = {
      workflowId: first.id,
      version: 1,
      name: "W2",
      trigger: newItem,
      steps: [findStep],
    };
    await save("anna", change);
    const again = await save("anna", change);
    expect(again).toMatchObject({ id: first.id, version: 2 });
    expect(engine.allVersions(first.id)).toHaveLength(2);
    expect(engine.saveRequests()).toHaveLength(2);
  });

  it("leaves the recipients of an existing post step to the person", async () => {
    const first = (await save("anna", {
      name: "W",
      trigger: { type: "hand" },
      steps: [findStep],
    })) as { id: string };
    engine.latest(first.id)!.steps.push({
      id: "p",
      do: "post",
      instruction: "Post it.",
      to: ["channel"],
    });
    const message = await refusal(
      save("anna", {
        workflowId: first.id,
        version: 1,
        name: "W",
        trigger: { type: "hand" },
        steps: [
          findStep,
          {
            id: "p",
            do: "post",
            instruction: "Post it.",
            to: ["x@example.test"],
          },
        ],
      }),
    );
    expect(message).toMatch(/only be changed in Raven Elite/);
    await save("anna", {
      workflowId: first.id,
      version: 1,
      name: "W",
      trigger: { type: "hand" },
      steps: [
        findStep,
        { id: "p", do: "post", instruction: "Post it, kindly." },
      ],
    });
    expect(engine.latest(first.id)!.steps[1]).toMatchObject({
      do: "post",
      to: ["channel"],
    });
  });

  it("asks which tag when two tags have the same name", async () => {
    engine.addTag("p-anna", "Acme", "project");
    engine.addTag("p-anna", "Acme", "person");
    const message = await refusal(
      save("anna", {
        name: "W",
        trigger: { ...newItem, tags: ["Acme"] },
        steps: [findStep],
      }),
    );
    expect(message).toContain("More than one tag");
    expect(engine.saveRequests()).toHaveLength(0);
  });

  it("never sends confirm to the engine, whatever the input carries", async () => {
    const first = (await save("anna", {
      confirm: true,
      name: "W",
      trigger: { ...newItem, confirm: true },
      steps: [{ ...sendStep, confirm: true }],
    })) as { id: string };
    await save("anna", {
      confirm: true,
      confirmed: true,
      workflowId: first.id,
      version: 1,
      name: "W2",
      trigger: { ...newItem, confirm: true },
      steps: [{ ...sendStep, confirm: true }],
    });
    for (const body of bodies()) expect(body).not.toContain("confirm");
    expect(engine.requests.some((r) => /confirm/.test(r.path))).toBe(false);
  });

  describe("workflows that send", () => {
    it("asks for the person's OK and never claims it was sent", async () => {
      const result = (await save("anna", {
        name: "W",
        trigger: newItem,
        steps: [findStep, sendStep],
      })) as Record<string, unknown>;
      expect(result).toMatchObject({
        needsYourOk: true,
        state: "needs_confirmation",
        href: expect.stringContaining("/workflows/"),
      });
      expect(String(result.message)).toContain(
        "Nothing is sent until you press Allow sending in Raven Elite",
      );
      expect(JSON.stringify(result)).not.toMatch(
        /\b(was|been|has been) sent\b/i,
      );
    });

    it("keeps the OK when only find words change, asks again for a new recipient", async () => {
      const first = (await save("anna", {
        name: "W",
        trigger: newItem,
        steps: [findStep, sendStep],
      })) as { id: string };
      engine.allowSending(first.id);

      const words = (await save("anna", {
        workflowId: first.id,
        version: 1,
        name: "W",
        trigger: { ...newItem, words: ["receipt"] },
        steps: [{ ...findStep, instruction: "Find the receipt." }, sendStep],
      })) as Record<string, unknown>;
      expect(words.state).toBe("ready");
      expect(words).not.toHaveProperty("needsYourOk");

      const recipient = (await save("anna", {
        workflowId: first.id,
        version: 2,
        name: "W",
        trigger: newItem,
        steps: [findStep, { ...sendStep, to: ["new@example.test"] }],
      })) as Record<string, unknown>;
      expect(recipient.needsYourOk).toBe(true);
    });
  });

  it("asks again for the person's OK when the mailbox of a sending step changes", async () => {
    prisma.engineConnection.findFirst.mockImplementation((async ({
      where,
    }: {
      where: { id?: string };
    }) =>
      where.id === "conn-old"
        ? null
        : { id: "conn-old", source: "gmail" }) as never);
    const first = (await save("anna", {
      name: "W",
      trigger: newItem,
      steps: [findStep, sendStep],
    })) as { id: string };
    engine.allowSending(first.id);

    prisma.engineConnection.findMany.mockResolvedValue([
      { id: "conn-new", source: "microsoft_mail", sourceRowId: "ea-new" },
    ] as never);
    prisma.emailAccount.findMany.mockResolvedValue([
      { id: "ea-new", email: "new@mail.example.test" },
    ] as never);
    const moved = (await save("anna", {
      workflowId: first.id,
      version: 1,
      name: "W",
      trigger: newItem,
      steps: [findStep, sendStep],
    })) as Record<string, unknown>;
    expect(engine.latest(first.id)!.steps[1]).toMatchObject({
      connection_id: "conn-new",
    });
    expect(moved.needsYourOk).toBe(true);
  });

  it("answers in sentences when the engine is down, and when setup is not done", async () => {
    engine.down = 503;
    const down = await refusal(
      save("anna", { name: "W", trigger: { type: "hand" }, steps: [findStep] }),
    );
    expect(down).toMatch(/can't be reached/);
    expect(down).not.toMatch(/503|unavailable|made-up/);
    engine.down = 0;
    expect(
      await refusal(
        save("anna", {
          name: "W",
          trigger: { type: "hand" },
          steps: [findStep],
        }),
      ),
    ).toMatch(/can't be reached/);
    engine.down = null;
    expect(
      await refusal(
        save("nobody", {
          name: "W",
          trigger: { type: "hand" },
          steps: [findStep],
        }),
      ),
    ).toMatch(/still setting up/);
  });
});

describe("what the input gets wrong", () => {
  const base = { name: "W", trigger: { type: "hand" }, steps: [findStep] };

  it("counts a day named twice once", async () => {
    await save("anna", {
      ...base,
      trigger: {
        type: "schedule",
        days: [1, 1, 2, 3, 4, 5, 6, 0],
        time: "08:30",
        timeZone: "Europe/Berlin",
      },
    });
    expect(engine.saveRequests()[0].body).toMatchObject({
      trigger: { days: [1, 2, 3, 4, 5, 6, 0] },
    });
  });

  it("names the field and sends nothing", async () => {
    expect(
      await refusal(
        save("anna", {
          ...base,
          trigger: { type: "schedule", days: [1], time: "8am", timeZone: "x" },
        }),
      ),
    ).toMatch(/trigger/);
    expect(
      await refusal(
        save("anna", {
          ...base,
          trigger: {
            type: "schedule",
            days: [1],
            time: "08:30",
            timeZone: "Nowhere/Land",
          },
        }),
      ),
    ).toMatch(/trigger/);
    expect(await refusal(save("anna", { ...base, name: " " }))).toMatch(
      /the name/,
    );
    expect(
      await refusal(
        save("anna", {
          ...base,
          steps: [findStep, { ...sendStep, to: ["not an address"] }],
        }),
      ),
    ).toMatch(/Step 2/);
    expect(
      await refusal(
        save("anna", { ...base, steps: [findStep, { ...sendStep, to: [] }] }),
      ),
    ).toMatch(/step 2/i);
    expect(engine.saveRequests()).toHaveLength(0);
  });

  it("gives no project to a step id used again with another action", async () => {
    const first = (await save("anna", { ...base, steps: [findStep] })) as {
      id: string;
    };
    engine.latest(first.id)!.steps[0].subject_id = "proj-1";
    await save("anna", {
      workflowId: first.id,
      version: 1,
      ...base,
      steps: [{ ...findStep, do: "ask" }],
    });
    expect(
      (engine.saveRequests()[1].body as { steps: object[] }).steps[0],
    ).not.toHaveProperty("subject_id");
  });

  describe("the mailbox of a new sending step", () => {
    let own: { id: string; source: string; sourceRowId: string }[];
    let addresses: Record<string, string>;

    beforeEach(() => {
      own = [{ id: "conn-first", source: "gmail", sourceRowId: "ea-first" }];
      addresses = { "ea-first": "first@mail.example.test" };
      prisma.engineConnection.findMany.mockImplementation(
        (async () => own) as never,
      );
      prisma.emailAccount.findMany.mockImplementation((async ({
        where,
      }: {
        where: { id: { in: string[] }; account: { userId: string } };
      }) =>
        where.id.in
          .filter((id) => addresses[id])
          .map((id) => ({ id, email: addresses[id] }))) as never);
    });

    const twoSteps = [findStep, { ...sendStep, id: "b", to: ["me"] }];
    const withForward = [
      ...twoSteps,
      { do: "forward", instruction: "Pass on.", to: ["me"] },
    ];

    async function saveOldThenNew(oldMailbox: string | null) {
      const first = (await save("anna", { ...base, steps: twoSteps })) as {
        id: string;
      };
      const stored = engine.latest(first.id)!;
      if (oldMailbox) {
        stored.steps[1].connection_id = oldMailbox;
        stored.steps[1].source = "gmail";
      } else {
        stored.steps[1].connection_id = undefined;
        stored.steps[1].source = undefined;
      }
      prisma.engineConnection.findMany.mockClear();
      await save("anna", {
        workflowId: first.id,
        version: 1,
        ...base,
        steps: withForward,
      });
      return (engine.saveRequests()[1].body as { steps: object[] }).steps[2];
    }

    it("keeps the mailbox of a kept step that is still linked, and gives a new step the same one when it is the only one", async () => {
      expect(await saveOldThenNew("conn-first")).toMatchObject({
        connection_id: "conn-first",
        source: "gmail",
      });
    });

    it("asks only for mailboxes of the person that are linked, not retired and not signed out, and whose address is the person's own", async () => {
      await saveOldThenNew("conn-first");
      expect(prisma.engineConnection.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            personId: "p-anna",
            retiredAt: null,
            signedOut: false,
            source: { in: ["gmail", "microsoft_mail"] },
          },
        }),
      );
      expect(prisma.emailAccount.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ account: { userId: "anna" } }),
        }),
      );
    });

    it("takes the one linked mailbox when the mailbox of the old step is not linked any more", async () => {
      expect(await saveOldThenNew("conn-second")).toMatchObject({
        connection_id: "conn-first",
        source: "gmail",
      });
    });

    describe("a kept sending step whose mailbox is not linked any more", () => {
      let workflowId: string;

      beforeEach(async () => {
        const first = (await save("anna", { ...base, steps: twoSteps })) as {
          id: string;
        };
        workflowId = first.id;
        const stored = engine.latest(first.id)!;
        stored.steps[1].connection_id = "conn-gone";
        stored.steps[1].source = "gmail";
      });

      const saveAgain = (mailbox?: string) =>
        save("anna", {
          workflowId,
          version: 1,
          ...base,
          steps: [
            findStep,
            {
              ...sendStep,
              id: "b",
              to: ["me"],
              ...(mailbox ? { mailbox } : {}),
            },
          ],
        });
      const savedStep = () =>
        (engine.saveRequests()[1].body as { steps: object[] }).steps[1];

      it("takes the one linked mailbox", async () => {
        await saveAgain();
        expect(savedStep()).toMatchObject({
          connection_id: "conn-first",
          source: "gmail",
        });
      });

      it("refuses when no mailbox is linked at all, and saves nothing", async () => {
        own.length = 0;
        const message = await refusal(saveAgain());
        expect(message).toMatch(/mailbox/i);
        expect(engine.saveRequests()).toHaveLength(1);
      });

      it("asks which mailbox, naming them, when several are linked", async () => {
        own.push({
          id: "conn-second",
          source: "microsoft_mail",
          sourceRowId: "ea-second",
        });
        addresses["ea-second"] = "second@mail.example.test";
        const message = await refusal(saveAgain());
        expect(message).toContain("first@mail.example.test");
        expect(message).toContain("second@mail.example.test");
        expect(message).toMatch(/ask the person/i);
        expect(engine.saveRequests()).toHaveLength(1);
      });

      it("uses the mailbox the person named by address", async () => {
        own.push({
          id: "conn-second",
          source: "microsoft_mail",
          sourceRowId: "ea-second",
        });
        addresses["ea-second"] = "second@mail.example.test";
        await saveAgain("Second@Mail.example.test");
        expect(savedStep()).toMatchObject({
          connection_id: "conn-second",
          source: "microsoft_mail",
        });
      });

      it("refuses an address that is not one of the person's own mailboxes", async () => {
        own.push({
          id: "conn-second",
          source: "microsoft_mail",
          sourceRowId: "ea-second",
        });
        addresses["ea-second"] = "second@mail.example.test";
        const message = await refusal(saveAgain("stranger@mail.example.test"));
        expect(message).toContain("first@mail.example.test");
        expect(engine.saveRequests()).toHaveLength(1);
      });

      it("names the step in the question", async () => {
        own.push({
          id: "conn-second",
          source: "microsoft_mail",
          sourceRowId: "ea-second",
        });
        addresses["ea-second"] = "second@mail.example.test";
        expect(await refusal(saveAgain())).toMatch(/^Step 2:/);
      });

      it("uses an address given on a step whose mailbox is still linked, and refuses an unknown one", async () => {
        own.push({
          id: "conn-second",
          source: "microsoft_mail",
          sourceRowId: "ea-second",
        });
        addresses["ea-second"] = "second@mail.example.test";
        own.push({ id: "conn-gone", source: "gmail", sourceRowId: "ea-gone" });
        addresses["ea-gone"] = "gone@mail.example.test";
        expect(await refusal(saveAgain("stranger@mail.example.test"))).toMatch(
          /^Step 2:/,
        );
        await saveAgain("second@mail.example.test");
        expect(savedStep()).toMatchObject({ connection_id: "conn-second" });
      });

      it("only looks for mailboxes of the signed-in person", async () => {
        await saveAgain();
        expect(prisma.engineConnection.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              personId: "p-anna",
              retiredAt: null,
              signedOut: false,
            }),
          }),
        );
        expect(prisma.emailAccount.findMany).toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({ account: { userId: "anna" } }),
          }),
        );
      });
    });

    const meStep = { ...sendStep, to: ["me"] };

    it("asks which mailbox for a new sending step when several are linked", async () => {
      prisma.engineConnection.findMany.mockResolvedValue([
        { id: "conn-first", source: "gmail", sourceRowId: "ea-first" },
        { id: "conn-second", source: "microsoft_mail", sourceRowId: "ea-2" },
      ] as never);
      prisma.emailAccount.findMany.mockResolvedValue([
        { id: "ea-first", email: "first@mail.example.test" },
        { id: "ea-2", email: "second@mail.example.test" },
      ] as never);
      const message = await refusal(
        save("anna", { ...base, steps: [findStep, meStep] }),
      );
      expect(message).toContain("first@mail.example.test");
      expect(message).toContain("second@mail.example.test");
      expect(message).toMatch(/^Step 2:/);
      expect(engine.saveRequests()).toHaveLength(0);
    });

    it("never gives a new sending step a connection whose mailbox is not the person's own", async () => {
      prisma.engineConnection.findMany.mockResolvedValue([
        { id: "conn-first", source: "gmail", sourceRowId: "ea-other" },
      ] as never);
      prisma.emailAccount.findMany.mockResolvedValue([] as never);
      await refusal(save("anna", { ...base, steps: [findStep, meStep] }));
      expect(engine.saveRequests()).toHaveLength(0);
    });

    it("takes the first linked mailbox when no step has one", async () => {
      expect(await saveOldThenNew(null)).toMatchObject({
        connection_id: "conn-first",
        source: "gmail",
      });
    });
  });
});

describe("list_workflows and read_workflow", () => {
  it("lists own and shared workflows, and never another person's", async () => {
    const mine = (await save("anna", {
      name: "Mine",
      trigger: { type: "hand" },
      steps: [findStep],
    })) as { id: string };
    const theirs = (await save("ben", {
      name: "Theirs",
      trigger: { type: "hand" },
      steps: [findStep],
    })) as { id: string };
    engine.share(theirs.id, "p-anna");

    const anna = (await listWorkflowsForMcp({ userId: "anna", logger })) as {
      workflows: { id: string; own: boolean; summary: string }[];
    };
    expect(anna.workflows.map((w) => [w.id, w.own]).sort()).toEqual(
      [
        [mine.id, true],
        [theirs.id, false],
      ].sort(),
    );
    expect(anna.workflows[0].summary).toMatch(/Starts/);

    const stranger = (await listWorkflowsForMcp({ userId: "ben", logger })) as {
      workflows: { id: string }[];
    };
    expect(stranger.workflows.map((w) => w.id)).toEqual([theirs.id]);
  });

  it("asks the engine about ownership at most 5 at a time", async () => {
    for (let i = 0; i < 12; i++)
      await save("anna", {
        name: `W${i}`,
        trigger: { type: "hand" },
        steps: [findStep],
      });
    let running = 0;
    let peak = 0;
    const inner = engine.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const isVersions = String(url).endsWith("/versions");
      if (isVersions) peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 5));
      const response = await inner(url, init);
      if (isVersions) running--;
      return response;
    });
    const result = (await listWorkflowsForMcp({ userId: "anna", logger })) as {
      workflows: unknown[];
    };
    expect(result.workflows).toHaveLength(12);
    expect(peak).toBeLessThanOrEqual(5);
    expect(peak).toBeGreaterThan(1);
  });

  it("gives an empty list to a person the engine does not know yet", async () => {
    const empty = { workflows: [], message: "No workflows saved yet." };
    expect(await listWorkflowsForMcp({ userId: "ben", logger })).toEqual(empty);
    expect(await listWorkflowsForMcp({ userId: "nobody", logger })).toEqual(
      empty,
    );
  });

  it("reads the file text unchanged, with version, state and own", async () => {
    const mine = (await save("anna", {
      name: "Mine",
      trigger: { type: "hand" },
      steps: [findStep],
    })) as { id: string };
    const result = (await readWorkflowForMcp({
      userId: "anna",
      workflowId: mine.id,
      logger,
    })) as Record<string, unknown>;
    expect(result).toMatchObject({
      id: mine.id,
      version: 1,
      state: "ready",
      own: true,
    });
    expect(result.text).toContain("## Lessons");
    expect(result.text).toContain("Find the invoice.");
  });

  it("answers with the notice, the app and copied_from, also for an own workflow", async () => {
    const mine = (await save("anna", {
      name: "Mine",
      trigger: { type: "hand" },
      steps: [findStep],
    })) as { id: string };
    const result = (await readWorkflowForMcp({
      userId: "anna",
      workflowId: mine.id,
      logger,
    })) as Record<string, unknown>;
    expect(result).toMatchObject({
      own: true,
      app: "Test AI app",
      copied_from: null,
      notice: expect.stringMatching(/saved instructions/),
    });
  });

  it("shows a colleague's workflow as not own, and hides it from anyone else", async () => {
    const mine = (await save("anna", {
      name: "Mine",
      trigger: { type: "hand" },
      steps: [findStep],
    })) as { id: string };
    await save("ben", {
      name: "B",
      trigger: { type: "hand" },
      steps: [findStep],
    });
    expect(
      await refusal(
        readWorkflowForMcp({ userId: "ben", workflowId: mine.id, logger }),
      ),
    ).toMatch(/no longer exists|gone|find/i);
    engine.share(mine.id, "p-ben");
    const shared = (await readWorkflowForMcp({
      userId: "ben",
      workflowId: mine.id,
      logger,
    })) as { own: boolean };
    expect(shared.own).toBe(false);
  });
});
