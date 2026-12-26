import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

// Runs only against a running stand-in: ENGINE_STUB_URL, ENGINE_STUB_SERVICE_KEY
// and ENGINE_STUB_CLAIM_KEY (made-up keys the stand-in was started with).
const settings = vi.hoisted(() => ({
  ENGINE_URL: process.env.ENGINE_STUB_URL,
  ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
  ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
}));
vi.mock("@/env", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/env")>();
  const env = new Proxy(original.env, {
    get: (target, key) =>
      key in settings
        ? settings[key as keyof typeof settings]
        : Reflect.get(target, key),
  });
  return { ...original, env };
});

const world = vi.hoisted(() => ({
  boxes: new Map<string, { gmail: unknown }>(),
}));
vi.mock("@/utils/email/local-mail-sync-budget", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/utils/email/local-mail-sync-budget")
    >();
  return {
    ...actual,
    withLocalMailSyncBudget: async (
      _input: unknown,
      operation: (signal: AbortSignal) => Promise<unknown>,
    ) => await operation(new AbortController().signal),
  };
});
vi.mock("@/utils/email-account-client", () => ({
  getGmailClientForEmail: async ({
    emailAccountId,
  }: {
    emailAccountId: string;
  }) => {
    const box = world.boxes.get(emailAccountId);
    if (!box) throw new Error("token failure");
    return box.gmail;
  },
}));

import {
  addSubjectMember,
  confirmRemovedCopies,
  createShare,
  createSubject,
  ingest,
  deleteSubject,
  getSubject,
  listSubjects,
  personLeft,
  removedCopies,
  removeShare,
  removeSubjectMember,
  sharesMine,
  updateSubject,
} from "@/utils/engine/client";
import prisma from "@/utils/prisma";
import { FakeMailbox } from "@/__tests__/helpers/gmail-fake";
import { registerEngineFeed, unregisterEngineFeed } from "@/utils/engine/feed";
import { mailFeed } from "@/utils/engine/mail/mail-feed";
import { ProjectUnavailableError } from "@/utils/projects/access";
import {
  addItems,
  addPerson,
  createProject,
  removeItem,
  removePerson,
} from "@/utils/projects/actions";
import { openCopy, readProject } from "@/utils/projects/read";
import { runProjectWorker } from "@/utils/projects/worker";

const tag = Math.random().toString(36).slice(2, 8);
const ana = `pj-stub-a-${tag}`;
const dana = `pj-stub-d-${tag}`;
const org = `pj-stub-org-${tag}`;

vi.setConfig({ testTimeout: 120_000 });

describe.skipIf(!process.env.RUN_DB_TESTS || !process.env.ENGINE_STUB_URL)(
  "Project pages against the engine stand-in",
  () => {
    const box = new FakeMailbox();
    beforeEach(() => {
      world.boxes = new Map([[ana, box]]);
      registerEngineFeed("gmail", mailFeed);
    });
    afterEach(() => unregisterEngineFeed("gmail"));
    afterAll(async () => {
      await prisma.projectItem.deleteMany({
        where: { projectId: { not: "" } },
      });
      await prisma.projectCopy.deleteMany();
      await prisma.projectHidden.deleteMany();
      await prisma.engineOutbox.deleteMany();
      await prisma.engineMailItem.deleteMany();
      await prisma.engineMailReader.deleteMany();
      await prisma.engineConnection.deleteMany();
      await prisma.enginePerson.deleteMany();
      await prisma.member.deleteMany({ where: { organizationId: org } });
      await prisma.organization.deleteMany({ where: { id: org } });
      await prisma.user.deleteMany({ where: { id: { in: [ana, dana] } } });
    });

    it("add a mail, share with a colleague, stop sharing: each step as the contract says", async () => {
      await prisma.organization.create({
        data: { id: org, name: org, slug: org },
      });
      for (const id of [ana, dana]) {
        await prisma.user.create({
          data: { id, email: `${id}@example.invalid`, name: id },
        });
        const account = await prisma.account.create({
          data: {
            userId: id,
            provider: "google",
            providerAccountId: `${id}-g`,
          },
        });
        await prisma.emailAccount.create({
          data: {
            id,
            email: `${id}@example.invalid`,
            userId: id,
            accountId: account.id,
          },
        });
        await prisma.member.create({
          data: { organizationId: org, emailAccountId: id },
        });
      }
      box.add({ id: "stub-m1", threadId: "t-stub-m1" });

      const { id } = await createProject(ana, {
        name: "Made-up project",
        kind: "project",
      });
      await addItems(ana, id, {
        kind: "thread",
        emailAccountId: ana,
        id: "t-stub-m1",
      });
      // The mail is not indexed yet: the worker brings it in and shares it.
      for (let i = 0; i < 6; i++) {
        await prisma.projectItem.updateMany({
          data: { nextTryAt: new Date(0), leaseUntil: null },
        });
        await runProjectWorker({ budgetMs: 20_000 });
      }
      const shown = await readProject(ana, id);
      expect(shown.items.map((i) => i.state)).toEqual(["ready"]);
      const shareId = shown.items[0].id;

      await expect(readProject(dana, id)).rejects.toThrow(
        ProjectUnavailableError,
      );
      const { personId } = await addPerson(ana, id, dana);
      expect((await openCopy(dana, id, shareId)).copy.complete).toBe(true);
      await removePerson(ana, id, personId);
      await expect(openCopy(dana, id, shareId)).rejects.toThrow(
        ProjectUnavailableError,
      );

      await removeItem(ana, id, shareId, new Date(Date.now() - 61_000));
      await runProjectWorker({ budgetMs: 20_000 });
      await runProjectWorker({ budgetMs: 20_000 });
      expect(await prisma.projectCopy.count()).toBe(0);
    });
    // Every call the project pages make that the flow above does not reach,
    // once, with the shapes of the types.
    it("subjects, members, shares and copies: each call answers as the types say", async () => {
      const owner = { personId: `pj-c-a-${tag}`, orgId: `pj-c-org-${tag}` };
      const colleague = { personId: `pj-c-b-${tag}`, orgId: owner.orgId };
      const made = await createSubject(owner, {
        name: "Made-up case",
        type: "legal",
      });
      expect(made).toMatchObject({
        name: "Made-up case",
        type: "legal",
        archived: false,
      });
      expect((await listSubjects(owner)).subjects.map((s) => s.id)).toContain(
        made.id,
      );
      await expect(
        addSubjectMember(owner, made.id, colleague.personId),
      ).resolves.toEqual({ added: true });
      const detail = await getSubject(owner, made.id);
      expect(detail.members.map((m) => m.person_id)).toContain(
        colleague.personId,
      );
      expect(detail).toMatchObject({ copies: [], live_refs: [] });
      await expect(
        updateSubject(owner, made.id, { name: "Renamed case", archived: true }),
      ).resolves.toMatchObject({ name: "Renamed case", archived: true });
      await expect(
        removeSubjectMember(owner, made.id, colleague.personId),
      ).resolves.toEqual({ removed: true });
      await expect(sharesMine(colleague)).resolves.toEqual({
        copies: [],
        live_refs: [],
      });
      expect(Array.isArray((await removedCopies()).share_ids)).toBe(true);
      await expect(confirmRemovedCopies([])).resolves.toEqual({
        confirmed: true,
      });
      await expect(deleteSubject(owner, made.id)).resolves.toEqual({
        removed: true,
      });
      await expect(
        personLeft(colleague.personId, colleague.orgId),
      ).resolves.toEqual({ hidden: true });
    });

    it("a mail shared into a project and taken out again", async () => {
      const owner = { personId: `pj-s-a-${tag}`, orgId: `pj-s-org-${tag}` };
      await ingest({
        person_id: owner.personId,
        org_id: owner.orgId,
        connection_id: `pj-s-c-${tag}`,
        source: "gmail",
        epoch: `e-${tag}`,
        batch_id: `b-${tag}`,
        items: [
          {
            item_id: "mail-1",
            kind: "email",
            version: 1,
            op: "upsert",
            title: `Made-up mail ${tag}`,
          },
        ],
      });
      const made = await createSubject(owner, {
        name: "Made-up share case",
        type: "project",
      });
      const share = await createShare(owner, made.id, {
        connection_id: `pj-s-c-${tag}`,
        item_id: "mail-1",
      });
      expect(share).toMatchObject({ subject_id: made.id, item_id: "mail-1" });
      await expect(removeShare(owner, share.id)).resolves.toEqual({
        removed: true,
      });
      await deleteSubject(owner, made.id);
    });
  },
);
