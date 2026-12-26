import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { aiDraftMeetingFollowUp } from "@/utils/ai/meeting-recorder/draft-meeting-follow-up";
import { createEmailProvider } from "@/utils/email/provider";
import { processMeetingForAccount } from "@/utils/meeting-recorder/process-meeting";

vi.mock("server-only", () => ({}));
vi.mock("@/utils/prisma");
vi.mock("@/utils/error", () => ({ captureException: vi.fn() }));
vi.mock("@/utils/posthog", () => ({
  posthogCaptureEvent: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/utils/ai/meeting-recorder/summarize-meeting", () => ({
  aiSummarizeMeeting: vi.fn(),
  parseMeetingSummary: () => ({ summary: "s" }),
}));
vi.mock("@/utils/ai/meeting-recorder/draft-meeting-follow-up", () => ({
  aiDraftMeetingFollowUp: vi.fn(),
}));
vi.mock("@/utils/meeting-recorder/send-recap", () => ({
  sendMeetingRecapEmail: vi.fn(),
}));
vi.mock("@/utils/user/get", () => ({
  getEmailAccountWithAi: vi.fn().mockResolvedValue({
    id: "email-account-1",
    email: "user@example.com",
    userId: "user-1",
    account: { provider: "google" },
    user: {},
  }),
  getWritingStyle: vi.fn(),
}));
vi.mock("@/utils/premium/server", () => ({
  checkHasAccess: vi.fn().mockResolvedValue(true),
}));
vi.mock("@/utils/email/provider", () => ({
  createEmailProvider: vi.fn(),
}));

describe("meeting follow-up draft", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.meeting.updateMany.mockResolvedValue({ count: 1 });
    prisma.meeting.update.mockResolvedValue({} as never);
    prisma.meeting.findUnique.mockResolvedValue({
      id: "meeting-1",
      emailAccountId: "email-account-1",
      eventTitle: "Planning",
      attendees: [{ email: "guest@example.com" }],
      summary: { summary: "s" },
      followUpDraftStartedAt: null,
      recapSentAt: new Date(),
      recording: {
        transcript: [
          {
            speakerName: "A",
            isHost: true,
            startTime: 0,
            endTime: 1,
            text: "Hi",
          },
        ],
      },
      emailAccount: {
        meetingRecorderEnabled: true,
        meetingRecorderRecapEmailEnabled: false,
        meetingRecorderFollowUpDraftEnabled: true,
      },
    } as never);
  });

  it("shows a picture in the written follow-up as its alt text", async () => {
    const createDraft = vi.fn().mockResolvedValue({ id: "draft-1" });
    vi.mocked(createEmailProvider).mockResolvedValue({ createDraft } as never);
    vi.mocked(aiDraftMeetingFollowUp).mockResolvedValue({
      subject: "Notes",
      body: 'See ![chart](https://pictures.example/a.png) and <img src="https://pictures.example/b.png" alt="graph">.',
    } as never);

    await processMeetingForAccount({
      meetingId: "meeting-1",
      logger: { info: vi.fn(), error: vi.fn() } as never,
    });

    expect(createDraft).toHaveBeenCalledWith(
      expect.objectContaining({ messageHtml: "<p>See chart and graph.</p>" }),
    );
  });
});
