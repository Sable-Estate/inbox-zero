import { describe, it, expect } from "vitest";
import { beforeSendTransaction, scrubSentryEvent } from "./sentry-scrub";

describe("scrubSentryEvent", () => {
  it("drops uninspected data beyond the redaction depth limit", () => {
    let nested: unknown = { accessToken: "private-token" };
    for (let i = 0; i < 15; i++) nested = [nested];
    const output = JSON.stringify(scrubSentryEvent({ extra: { nested } }));
    expect(output).not.toContain("private-token");
    expect(output).toContain("[redacted]");
  });

  it("redacts correspondent address fields in extra, preserving non-sensitive keys", () => {
    const event = {
      extra: { from: "sender@other.com", to: "rcpt@other.com", scope: "reply" },
    };

    const result = scrubSentryEvent(event as never) as typeof event;

    expect(result.extra.from).toBe("[redacted]");
    expect(result.extra.to).toBe("[redacted]");
    expect(result.extra.scope).toBe("reply");
  });

  it("redacts tokens and content fields recursively", () => {
    const event = {
      extra: {
        nested: { access_token: "secret", body: "private email body" },
      },
    };

    const result = scrubSentryEvent(event as never) as typeof event;

    expect(result.extra.nested.access_token).toBe("[redacted]");
    expect(result.extra.nested.body).toBe("[redacted]");
  });

  it("redacts field names with variant casing and separators recursively", () => {
    const event = {
      extra: {
        Authorization: "Bearer secret",
        nested: {
          "access-token": "secret",
          reply_to: "sender@other.com",
          "text plain": "private email body",
          messages: [{ "Decoded-Snippet": "private preview" }],
        },
      },
    };

    const result = scrubSentryEvent(event as never) as typeof event;

    expect(result.extra.Authorization).toBe("[redacted]");
    expect(result.extra.nested["access-token"]).toBe("[redacted]");
    expect(result.extra.nested.reply_to).toBe("[redacted]");
    expect(result.extra.nested["text plain"]).toBe("[redacted]");
    expect(result.extra.nested.messages[0]["Decoded-Snippet"]).toBe(
      "[redacted]",
    );
  });

  it("redacts actual email content fields in rich extra objects", () => {
    const event = {
      extra: {
        thread: {
          messages: [
            {
              subject: "Private invoice details",
              textPlain: "Plain private body",
              textHtml: "<p>HTML private body</p>",
              snippet: "Private preview",
              decodedSnippet: "Decoded private preview",
              metadata: { id: "message-1" },
            },
          ],
        },
      },
      user: { email: "me@own.com", id: "user-1" },
    };

    const result = scrubSentryEvent(event as never) as typeof event;
    const message = result.extra.thread.messages[0];

    expect(message.subject).toBe("[redacted]");
    expect(message.textPlain).toBe("[redacted]");
    expect(message.textHtml).toBe("[redacted]");
    expect(message.snippet).toBe("[redacted]");
    expect(message.decodedSnippet).toBe("[redacted]");
    expect(message.metadata.id).toBe("message-1");
    expect(result.user.email).toBe("me@own.com");
  });

  it("redacts complete calendar events while preserving surrounding context", () => {
    const meeting = {
      id: "event-1",
      title: "Private meeting",
      description: "Confidential agenda",
      attendees: [{ name: "Guest", email: "guest@example.org" }],
      location: "Private venue",
      videoConferenceLink: "https://meet.example.org/private",
      eventUrl: "https://calendar.example.org/private",
      additionalNotes: "Private notes",
    };
    const result = scrubSentryEvent({
      extra: { action: "sendBrief", input: [{ event: meeting }] },
      request: { data: { meetings: [meeting] } },
    });
    expect(result.extra).toEqual({
      action: "sendBrief",
      input: [{ event: "[redacted]" }],
    });
    expect(result.request.data).toEqual({ meetings: ["[redacted]"] });
  });

  it("redacts sensitive request data and headers", () => {
    const event = {
      request: {
        data: { from: "sender@other.com" },
        headers: { authorization: "Bearer secret" },
      },
    };

    const result = scrubSentryEvent(event as never) as typeof event;

    expect(result.request.data.from).toBe("[redacted]");
    expect(result.request.headers.authorization).toBe("[redacted]");
  });

  it("preserves the authenticated user's own email on event.user", () => {
    const event = { user: { email: "me@own.com", id: "user-1" } };

    const result = scrubSentryEvent(event as never) as typeof event;

    expect(result.user.email).toBe("me@own.com");
  });
});

describe("scrubSentryEvent on the tracking picture", () => {
  it("drops request headers and the address", () => {
    const event = scrubSentryEvent({
      request: {
        url: "https://app.example.com/t/abcdefghijklmnopqrstuvwxyz012345",
        headers: {
          "user-agent": "Some Agent/1.0",
          "x-forwarded-for": "203.0.113.9",
        },
      },
      user: { ip_address: "203.0.113.9" },
    });
    expect(JSON.stringify(event)).not.toContain("Some Agent");
    expect(JSON.stringify(event)).not.toContain("203.0.113.9");
  });
});

describe("beforeSendTransaction on the tracking picture", () => {
  const url = "https://app.example.com/t/abcdefghijklmnopqrstuvwxyz012345";
  const trace = (data: Record<string, unknown>) => ({
    contexts: { trace: { trace_id: "a", span_id: "b", data } },
  });
  const spans = [
    {
      description: "SELECT",
      data: {
        "user_agent.original": "Some Agent/1.0",
        "client.address": "203.0.113.9",
      },
    },
  ];

  it.each([
    [
      "by transaction name",
      { transaction: "GET /t/[token]", ...trace({}), spans },
    ],
    [
      "by transaction name without a method",
      { transaction: "/t/[token]", ...trace({}), spans },
    ],
    [
      "by request url",
      { transaction: "other", request: { url }, ...trace({}), spans },
    ],
    [
      "by the path in the trace data",
      {
        transaction: "other",
        ...trace({
          "url.path": "/t/abcdefghijklmnopqrstuvwxyz012345",
          "user_agent.original": "Some Agent/1.0",
          "client.address": "203.0.113.9",
        }),
        spans,
      },
    ],
    [
      "by the full url in the trace data",
      { transaction: "other", ...trace({ "url.full": url }), spans },
    ],
    [
      "by the target in the trace data",
      {
        transaction: "other",
        ...trace({ "http.target": "/t/abcdefghijklmnopqrstuvwxyz012345?x=1" }),
        spans,
      },
    ],
  ])("drops the whole transaction %s", (_name, event) => {
    expect(
      beforeSendTransaction({ type: "transaction", ...event } as never),
    ).toBeNull();
  });

  it("also drops a file link opening", () => {
    expect(
      beforeSendTransaction({
        type: "transaction",
        transaction: "POST /f/[token]",
        spans,
      } as never),
    ).toBeNull();
    expect(
      beforeSendTransaction({
        type: "transaction",
        transaction: "other",
        request: { url: "https://app.example.com/f/abc.def" },
      } as never),
    ).toBeNull();
  });

  it("keeps an unrelated report that only has a picture request among its spans", () => {
    expect(
      beforeSendTransaction({
        type: "transaction",
        transaction: "GET /api/user/settings",
        spans: [{ description: "GET https://app.example.com/t/abc" }],
      } as never),
    ).not.toBeNull();
  });

  it("drops a late transaction that holds only the request url", () => {
    expect(
      beforeSendTransaction({
        type: "transaction",
        transaction: "SELECT",
        request: { url },
        spans: [],
      } as never),
    ).toBeNull();
  });

  it("keeps other transactions, also when only the path starts with t", () => {
    for (const event of [
      { transaction: "GET /team/[id]" },
      {
        transaction: "GET /api/user/settings",
        request: { url: "https://app.example.com/api/t/x" },
      },
      { transaction: "other", ...trace({ "url.path": "/tasks" }) },
    ]) {
      expect(
        beforeSendTransaction({ type: "transaction", ...event } as never),
      ).not.toBeNull();
    }
  });

  it("keeps the document editor's access token out of events", () => {
    const event = {
      request: {
        url: "https://app.example.test/api/wopi/files/abc?access_token=editor-token",
        query_string: "access_token=editor-token",
      },
      contexts: {
        trace: {
          data: {
            "url.full":
              "https://app.example.test/api/wopi/files/abc?access_token=editor-token",
          },
        },
      },
    };
    const output = JSON.stringify(scrubSentryEvent(event as never));
    expect(output).not.toContain("editor-token");
    expect(beforeSendTransaction(event as never)).toBeNull();
  });
});
