import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  redirectRawMessageToEmailTestSink,
  redirectToEmailTestSink,
} from "./test-sink";

describe("email test sink", () => {
  beforeEach(() => {
    process.env.EMAIL_TEST_SINK = "catch-all@example.test";
  });

  afterEach(() => {
    delete process.env.EMAIL_TEST_SINK;
  });

  it.each([
    "send",
    "reply",
    "forward",
    "scheduled",
    "draft send",
  ])("keeps intended recipients only in the subject for %s", () => {
    expect(
      redirectToEmailTestSink({
        to: "person@example.test",
        cc: "copy@example.test",
        bcc: "blind@example.test",
        subject: "Update",
      }),
    ).toEqual({
      to: "catch-all@example.test",
      cc: undefined,
      bcc: undefined,
      subject:
        "[Test recipients: to person@example.test; cc copy@example.test; bcc blind@example.test] Update",
    });
  });

  it("rewrites an existing raw draft", () => {
    const raw = redirectRawMessageToEmailTestSink(
      "From: sender@example.test\r\nTo: person@example.test\r\nCc: copy@example.test\r\nSubject: Update\r\n\r\nBody",
    );
    expect(raw).toContain("To: catch-all@example.test");
    expect(raw).toContain(
      "[Test recipients: to person@example.test; cc copy@example.test] Update",
    );
    expect(raw).not.toContain("To: person@example.test");
    expect(raw).not.toContain("Cc: copy@example.test");
  });

  it("keeps folded headers and the body byte for byte", () => {
    const raw =
      'From: sender@example.test\r\nContent-Type: multipart/mixed;\r\n boundary="abc"\r\nReferences: <first@example.test>\r\n <second@example.test>\r\nTo: person@example.test\r\nSubject: Update\r\n\r\n--abc\r\nbody\r\n--abc--\r\n';

    const redirected = redirectRawMessageToEmailTestSink(raw);

    expect(redirected).toContain(
      'Content-Type: multipart/mixed; boundary="abc"\r\n',
    );
    expect(redirected).toContain(
      "References: <first@example.test> <second@example.test>\r\n",
    );
    expect(redirected.endsWith("\r\n\r\n--abc\r\nbody\r\n--abc--\r\n")).toBe(
      true,
    );
  });

  it("leaves mail unchanged when unset", () => {
    delete process.env.EMAIL_TEST_SINK;
    const message = { to: "person@example.test", subject: "Update" };
    expect(redirectToEmailTestSink(message)).toBe(message);
  });

  it("redirects a raw message that has no blank line after its headers", () => {
    process.env.EMAIL_TEST_SINK = "sink@example.test";
    const redirected = redirectRawMessageToEmailTestSink(
      "From: me@example.test\r\nTo: ann@example.test\r\nSubject: Plan\r\n",
    );
    expect(redirected).toMatch(/^To: sink@example\.test$/m);
    expect(redirected).not.toContain("To: ann@example.test");
  });
});
