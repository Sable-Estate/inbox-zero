import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import {
  draftFollowUpTextAction,
  finishWaitingAction,
  prepareFollowUpAction,
  undoFinishWaitingAction,
} from "@/utils/actions/waiting";
import { writeFollowUpText } from "@/utils/follow-up/generate-draft";

vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-1", email: "me@example.com" },
  })),
}));

const { envMock, getThread, getDraft } = vi.hoisted(() => ({
  envMock: { NODE_ENV: "test", NEXT_PUBLIC_AUTO_DRAFT_DISABLED: false },
  getThread: vi.fn(),
  getDraft: vi.fn(),
}));
vi.mock("@/env", () => ({ env: envMock }));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(async () => ({ getThread, getDraft })),
}));
vi.mock("@/utils/follow-up/generate-draft", () => ({
  writeFollowUpText: vi.fn(),
}));
vi.mock("@/utils/user/get", () => ({
  getEmailAccountWithAi: vi.fn(async () => ({
    id: "box-1",
    email: "me@example.com",
  })),
}));

const sentAt = new Date("2026-12-20T10:00:00Z");
const own = {
  id: "m1",
  threadId: "t1",
  internalDate: String(sentAt.getTime()),
  labelIds: ["SENT"],
  headers: { from: "me@example.com", to: "sam@example.com", subject: "Plan" },
};
const reply = {
  id: "m2",
  threadId: "t1",
  internalDate: String(sentAt.getTime() + 3_600_000),
  labelIds: ["INBOX"],
  headers: {
    from: "sam@example.com",
    to: "me@example.com",
    subject: "Re: Plan",
  },
};

function ownMailbox(userId = "user-1") {
  prisma.emailAccount.findUnique.mockResolvedValue({
    email: "me@example.com",
    account: { userId, provider: "google" },
  } as never);
}

describe("waiting actions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = false;
    ownMailbox();
    getThread.mockResolvedValue({ id: "t1", messages: [own] });
    prisma.$transaction.mockImplementation((async (
      steps: Promise<unknown>[] | ((tx: typeof prisma) => Promise<unknown>),
    ) =>
      typeof steps === "function"
        ? steps(prisma)
        : Promise.all(steps)) as never);
    prisma.threadTracker.updateMany.mockResolvedValue({ count: 1 } as never);
    prisma.threadTracker.updateManyAndReturn.mockResolvedValue([] as never);
  });

  describe("finish", () => {
    it("resolves the open trackers of this conversation and stops the reminders", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([
        { id: "a", followUpAppliedAt: null },
        { id: "b", followUpAppliedAt: new Date("2026-12-23T00:00:00Z") },
      ] as never);
      prisma.threadTracker.updateManyAndReturn
        .mockResolvedValueOnce([{ id: "a" }] as never)
        .mockResolvedValueOnce([{ id: "a" }, { id: "b" }] as never);
      const result = await finishWaitingAction("box-1", { threadId: "t1" });

      expect(prisma.threadTracker.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            emailAccountId: "box-1",
            threadId: "t1",
            type: "AWAITING",
            resolved: false,
          }),
        }),
      );
      expect(prisma.threadTracker.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          id: { in: ["a"] },
          emailAccountId: "box-1",
          resolved: false,
          followUpAppliedAt: null,
        },
        data: { followUpAppliedAt: expect.any(Date) },
        select: { id: true },
      });
      expect(prisma.threadTracker.updateManyAndReturn).toHaveBeenCalledWith({
        where: {
          id: { in: ["a", "b"] },
          emailAccountId: "box-1",
          resolved: false,
        },
        data: { resolved: true },
        select: { id: true },
      });
      expect(result?.data?.changes).toEqual([
        { id: "a", followUpAppliedAt: expect.any(String) },
        { id: "b", followUpAppliedAt: null },
      ]);
    });

    it("lists only the entries this call closed", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([
        { id: "a", followUpAppliedAt: null },
        { id: "b", followUpAppliedAt: null },
      ] as never);
      prisma.threadTracker.updateManyAndReturn
        .mockResolvedValueOnce([{ id: "a" }] as never)
        .mockResolvedValueOnce([{ id: "a" }] as never);
      const result = await finishWaitingAction("box-1", { threadId: "t1" });
      expect(result?.data?.changes).toEqual([
        { id: "a", followUpAppliedAt: expect.any(String) },
      ]);
    });

    it("changes nothing when no tracker is open", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([]);
      const result = await finishWaitingAction("box-1", { threadId: "t1" });
      expect(result?.data?.changes).toEqual([]);
      expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
    });

    it("changes nothing when another tab finished it between the read and the write", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([
        { id: "a", followUpAppliedAt: null },
      ] as never);
      const result = await finishWaitingAction("box-1", { threadId: "t1" });
      expect(result?.data?.changes).toEqual([]);
    });

    it("refuses another person's mailbox, with their ids too", async () => {
      ownMailbox("user-2");
      const result = await finishWaitingAction("box-of-other", {
        threadId: "t-other",
      });
      expect(result?.serverError).toBeTruthy();
      expect(prisma.threadTracker.findMany).not.toHaveBeenCalled();
      expect(prisma.threadTracker.updateManyAndReturn).not.toHaveBeenCalled();
    });
  });

  describe("undo", () => {
    const changes = [
      { id: "a", followUpAppliedAt: "2026-12-26T10:00:00.000Z" },
      { id: "b", followUpAppliedAt: null },
    ];

    it("restores exactly what was changed", async () => {
      prisma.threadTracker.updateMany.mockResolvedValue({ count: 1 } as never);
      await undoFinishWaitingAction("box-1", {
        threadId: "t1",
        messageId: "m1",
        changes,
      });
      expect(prisma.threadTracker.updateMany).toHaveBeenCalledWith({
        where: {
          emailAccountId: "box-1",
          threadId: "t1",
          resolved: true,
          type: "AWAITING",
          id: "a",
          followUpAppliedAt: new Date("2026-12-26T10:00:00.000Z"),
        },
        data: { resolved: false, followUpAppliedAt: null },
      });
      expect(prisma.threadTracker.updateMany).toHaveBeenCalledWith({
        where: {
          emailAccountId: "box-1",
          threadId: "t1",
          resolved: true,
          type: "AWAITING",
          id: { in: ["b"] },
        },
        data: { resolved: false },
      });
    });

    it("keeps it done once an answer has come in", async () => {
      getThread.mockResolvedValue({ id: "t1", messages: [own, reply] });
      const result = await undoFinishWaitingAction("box-1", {
        threadId: "t1",
        messageId: "m1",
        changes,
      });
      expect(result?.serverError).toMatch(/answer/);
      expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
    });

    it("keeps it done once a newer email of the person's own is there", async () => {
      getThread.mockResolvedValue({
        id: "t1",
        messages: [
          own,
          { ...own, id: "m3", internalDate: String(sentAt.getTime() + 9e6) },
        ],
      });
      const result = await undoFinishWaitingAction("box-1", {
        threadId: "t1",
        messageId: "m1",
        changes,
      });
      expect(result?.serverError).toBeTruthy();
      expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
    });

    it("refuses another person's mailbox", async () => {
      ownMailbox("user-2");
      const result = await undoFinishWaitingAction("box-of-other", {
        threadId: "t1",
        messageId: "m1",
        changes,
      });
      expect(result?.serverError).toBeTruthy();
      expect(prisma.threadTracker.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("undo with an entry that can't be restored", () => {
    it("throws inside the transaction so nothing stays written", async () => {
      // Only the restored entry is open.
      prisma.threadTracker.count.mockResolvedValue(1);
      prisma.threadTracker.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 0 } as never);
      const result = await undoFinishWaitingAction("box-1", {
        threadId: "t1",
        messageId: "m1",
        changes: [
          { id: "a", followUpAppliedAt: "2026-12-26T10:00:00.000Z" },
          { id: "b", followUpAppliedAt: null },
        ],
      });
      expect(result?.serverError).toBe("This could not be undone any more.");
      expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function));
    });

    it("is done when one is restored and the other is open already", async () => {
      prisma.threadTracker.count.mockResolvedValue(2);
      prisma.threadTracker.updateMany
        .mockResolvedValueOnce({ count: 1 } as never)
        .mockResolvedValueOnce({ count: 0 } as never);
      const result = await undoFinishWaitingAction("box-1", {
        threadId: "t1",
        messageId: "m1",
        changes: [
          { id: "a", followUpAppliedAt: "2026-12-26T10:00:00.000Z" },
          { id: "b", followUpAppliedAt: null },
        ],
      });
      expect(result?.serverError).toBeUndefined();
    });
  });

  describe("undo in a second tab", () => {
    it("is done without an error when everything is open again already", async () => {
      prisma.threadTracker.updateMany.mockResolvedValue({ count: 0 } as never);
      prisma.threadTracker.count.mockResolvedValue(2);
      const result = await undoFinishWaitingAction("box-1", {
        threadId: "t1",
        messageId: "m1",
        changes: [
          { id: "a", followUpAppliedAt: "2026-12-26T10:00:00.000Z" },
          { id: "b", followUpAppliedAt: null },
        ],
      });
      expect(prisma.threadTracker.count).toHaveBeenCalledWith({
        where: {
          emailAccountId: "box-1",
          threadId: "t1",
          type: "AWAITING",
          resolved: false,
          id: { in: ["a", "b"] },
        },
      });
      expect(result?.serverError).toBeUndefined();
    });
  });

  describe("undo that restores nothing", () => {
    it("says so instead of claiming success", async () => {
      prisma.threadTracker.count.mockResolvedValue(0);
      prisma.threadTracker.updateMany.mockResolvedValue({ count: 0 } as never);
      const result = await undoFinishWaitingAction("box-1", {
        threadId: "t1",
        messageId: "m1",
        changes: [{ id: "a", followUpAppliedAt: null }],
      });
      expect(result?.serverError).toBeTruthy();
    });
  });

  describe("follow up", () => {
    it("hands over the email to answer and asks no model", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([
        { messageId: "m1", followUpDraftId: null },
      ] as never);
      const result = await prepareFollowUpAction("box-1", { threadId: "t1" });
      expect(result?.data).toMatchObject({
        status: "ready",
        message: { id: "m1" },
      });
      expect(writeFollowUpText).not.toHaveBeenCalled();
    });

    it("sends the person to the conversation when the reminders wrote a draft", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([
        { messageId: "m1", followUpDraftId: "draft-1" },
      ] as never);
      getDraft.mockResolvedValue({ id: "draft-1" });
      const result = await prepareFollowUpAction("box-1", { threadId: "t1" });
      expect(result?.data).toEqual({ status: "draft-exists" });
    });

    it("opens the window when the reminder draft was deleted since", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([
        { messageId: "m1", followUpDraftId: "draft-1" },
      ] as never);
      getDraft.mockResolvedValue(null);
      const result = await prepareFollowUpAction("box-1", { threadId: "t1" });
      expect(result?.data).toMatchObject({ status: "ready" });
    });

    it("says an answer arrived even when the reminders wrote a draft", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([
        { messageId: "m1", followUpDraftId: "draft-1" },
      ] as never);
      getThread.mockResolvedValue({ id: "t1", messages: [own, reply] });
      const result = await prepareFollowUpAction("box-1", { threadId: "t1" });
      expect(result?.data).toEqual({ status: "answered" });
    });

    it("says so when an answer has arrived", async () => {
      prisma.threadTracker.findMany.mockResolvedValue([
        { messageId: "m1", followUpDraftId: null },
      ] as never);
      getThread.mockResolvedValue({ id: "t1", messages: [own, reply] });
      const result = await prepareFollowUpAction("box-1", { threadId: "t1" });
      expect(result?.data).toEqual({ status: "answered" });
    });

    it("finds nothing of another person's conversation", async () => {
      ownMailbox("user-2");
      const result = await prepareFollowUpAction("box-of-other", {
        threadId: "t1",
      });
      expect(result?.serverError).toBeTruthy();
      expect(prisma.threadTracker.findMany).not.toHaveBeenCalled();
    });

    it("writes the text only on request, escaped", async () => {
      vi.mocked(writeFollowUpText).mockResolvedValue(
        "Hi <b>Sam</b>, any news?",
      );
      prisma.emailAccount.findUnique.mockImplementation((async (args: {
        select: Record<string, unknown>;
      }) =>
        "allowHiddenAiDraftLinks" in args.select
          ? { allowHiddenAiDraftLinks: false }
          : {
              email: "me@example.com",
              account: { userId: "user-1", provider: "google" },
            }) as never);
      const result = await draftFollowUpTextAction("box-1", {
        threadId: "t1",
        messageId: "m1",
      });
      expect(writeFollowUpText).toHaveBeenCalledTimes(1);
      expect(result?.data?.html).toContain("&lt;b&gt;Sam&lt;/b&gt;");
      expect(result?.data?.html).not.toContain("<b>");
    });

    it("writes nothing with auto drafts off", async () => {
      envMock.NEXT_PUBLIC_AUTO_DRAFT_DISABLED = true;
      const result = await draftFollowUpTextAction("box-1", {
        threadId: "t1",
        messageId: "m1",
      });
      expect(result?.data).toEqual({ html: null });
      expect(writeFollowUpText).not.toHaveBeenCalled();
    });
  });
});
