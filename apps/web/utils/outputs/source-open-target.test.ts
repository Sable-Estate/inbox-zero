import { describe, expect, it } from "vitest";
import { savedOutputSourceOpenTarget } from "./source-open-target";

describe("savedOutputSourceOpenTarget", () => {
  it("opens an email source on its own mailbox's thread", () => {
    const target = savedOutputSourceOpenTarget(
      {
        kind: "EMAIL",
        emailAccountId: "ea_1",
        messageId: "m1",
        threadId: "t1",
        conversationId: null,
        fileId: null,
        link: null,
      },
      "ea_2",
    );
    expect(target).toEqual({
      type: "internal",
      href: "/ea_1/mail?thread-id=t1",
    });
  });

  it("opens an email source of which only the thread is known", () => {
    const target = savedOutputSourceOpenTarget(
      {
        kind: "EMAIL",
        emailAccountId: "ea_1",
        messageId: null,
        threadId: "t1",
        conversationId: null,
        fileId: null,
        link: null,
      },
      "ea_1",
    );
    expect(target).toEqual({
      type: "internal",
      href: "/ea_1/mail?thread-id=t1",
    });
  });

  it("opens a chat source's conversation", () => {
    const target = savedOutputSourceOpenTarget(
      {
        kind: "CHAT",
        emailAccountId: "ea_1",
        messageId: null,
        threadId: null,
        conversationId: "conv_1",
        fileId: null,
        link: null,
      },
      "ea_1",
    );
    expect(target).toEqual({
      type: "internal",
      href: "/ea_1/mail/chats?conversationId=conv_1",
    });
  });

  it("opens a file source's link externally", () => {
    const target = savedOutputSourceOpenTarget(
      {
        kind: "FILE",
        emailAccountId: "ea_1",
        messageId: null,
        threadId: null,
        conversationId: null,
        fileId: "file_1",
        link: "https://drive.example/file_1",
      },
      "ea_1",
    );
    expect(target).toEqual({
      type: "external",
      href: "https://drive.example/file_1",
    });
  });

  it("returns null when a source is missing the ids it needs to open", () => {
    expect(
      savedOutputSourceOpenTarget(
        {
          kind: "EMAIL",
          emailAccountId: null,
          messageId: null,
          threadId: null,
          conversationId: null,
          fileId: null,
          link: null,
        },
        "ea_1",
      ),
    ).toBeNull();
  });
});
