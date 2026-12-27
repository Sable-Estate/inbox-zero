import { setupI18n } from "@lingui/core";
import { describe, expect, it } from "vitest";
import {
  runCodeWords,
  runSummaryWords,
  stepStateWords,
  triggerWords,
} from "./workflow-words";

const i18n = setupI18n({ locale: "en", messages: { en: {} } });
const CODES = [
  "too_late",
  "nothing_to_do",
  "no_such_tag",
  "no_such_folder",
  "check_calendar",
  "check_drafts",
  "not_available_yet",
  "choose_mailbox",
  "other_mailbox",
  "no_sender",
  "automatic_mail",
  "answered_already",
  "recipients_changed",
  "undone",
  "not_sent",
  "sign_in_needed",
  "check_sent",
  "needs_confirmation",
  "switched_off",
  "mailbox_missing",
  "send_interrupted",
  "not_reached",
  "gave_up",
  "daily_limit",
  "no_ai_access",
  "draft_exists",
];

describe("run words", () => {
  it.each(CODES)("says %s in plain words and never shows the code", (code) => {
    const words = runCodeWords(i18n, code);
    expect(words).not.toContain(code);
    expect(words).not.toContain("_");
    expect(words.length).toBeGreaterThan(5);
  });

  it("says an unknown code as 'This step didn't work'", () => {
    expect(runCodeWords(i18n, "brand_new_code")).toBe("This step didn't work");
    expect(runCodeWords(i18n, null)).toBe("This step didn't work");
  });

  it("says 'Look in Sent' for check_sent, send_interrupted and uncertain", () => {
    const sure = "Not sure if it was sent. Look in Sent.";
    expect(runCodeWords(i18n, "check_sent")).toBe(sure);
    expect(runCodeWords(i18n, "send_interrupted")).toBe(sure);
    expect(stepStateWords(i18n, { status: "uncertain", code: null })).toBe(
      sure,
    );
  });

  it("summarises the last run for the list", () => {
    expect(runSummaryWords(i18n, null)).toBe("Not run yet");
    expect(runSummaryWords(i18n, { state: "running" })).toBe("Running");
    expect(
      runSummaryWords(i18n, { state: "done", at: "2026-12-20T10:00:00Z" }),
    ).toBe("Done");
    const problem = runSummaryWords(i18n, {
      state: "problem",
      at: "2026-12-20T10:00:00Z",
      code: "no_such_tag",
      uncertain: false,
    });
    expect(problem).toContain("The tag doesn't exist any more · ");
  });

  it("names the days of a schedule from Sunday as 0", () => {
    expect(
      triggerWords(i18n, {
        type: "schedule",
        days: [0, 1],
        time: "08:00",
        time_zone: "UTC",
      }),
    ).toBe("Every Sunday and Monday at 08:00");
  });
});

describe("the words of a run", () => {
  it("says what a run needs, found nothing on or did", () => {
    const at = "2026-12-20T08:00:00.000Z";
    expect(runSummaryWords(i18n, { state: "needs_ok", at })).toBe(
      "Needs your OK",
    );
    expect(runSummaryWords(i18n, { state: "nothing", at })).toBe(
      "Nothing to do",
    );
    expect(runSummaryWords(i18n, { state: "done", at })).toBe("Done");
  });

  it("says how many a Find step found", () => {
    const find = (found: number) =>
      stepStateWords(i18n, { status: "done", code: null, found });
    expect(find(0)).toBe("Found nothing");
    expect(find(1)).toBe("Found 1");
    expect(find(3)).toBe("Found 3");
  });

  it("says Undone for a step that was taken back before a reload too", () => {
    expect(stepStateWords(i18n, { status: "skipped", code: "undone" })).toBe(
      "Undone",
    );
  });

  it("says Undone for a step that was taken back", () => {
    expect(stepStateWords(i18n, { status: "undone", code: null })).toBe(
      "Undone",
    );
  });
});
