import { describe, expect, it } from "vitest";
import { buildOutlookManifest } from "./outlook-manifest";

const CLIENT = "11111111-2222-3333-4444-555555555555";

describe("buildOutlookManifest", () => {
  const manifest = buildOutlookManifest({
    origin: "https://app.example.com",
    clientId: CLIENT,
  });

  it("starts on opening a message for writing and never on sending", () => {
    expect(manifest).toContain('LaunchEvent Type="OnMessageCompose"');
    expect(manifest).not.toMatch(/OnMessageSend|OnNewMessageCompose/);
    expect(manifest).toContain('FunctionName="onMessageComposeHandler"');
  });

  it("asks for read/write item and append on send, nothing more", () => {
    expect(manifest.match(/<Permissions>[^<]*<\/Permissions>/g)).toEqual([
      "<Permissions>ReadWriteItem</Permissions>",
    ]);
    expect(manifest).toContain(
      "<ExtendedPermission>AppendOnSend</ExtendedPermission>",
    );
    expect(manifest).not.toMatch(
      /ReadWriteMailbox|Graph|Mail\.|<Scope>(?!openid|profile)/,
    );
  });

  it("adds no ribbon button or pane command", () => {
    expect(manifest).not.toMatch(
      /CommandSurface|<Control |<Group |<Tab |<Button/,
    );
  });

  it("points everything at our own origin and the app registration", () => {
    expect(manifest).toContain(`<Id>${CLIENT}</Id>`);
    expect(manifest).toContain(
      `<Resource>api://app.example.com/${CLIENT}</Resource>`,
    );
    expect(manifest).toContain("https://app.example.com/outlook-addin/pane");
    expect(manifest).toContain(
      "https://app.example.com/outlook-addin/commands.js",
    );
    const urls = manifest.match(/https?:\/\/[^"<\s]+/g) ?? [];
    for (const url of urls) {
      expect(
        url.startsWith("https://app.example.com") ||
          url.startsWith("http://schemas.microsoft.com") ||
          url.startsWith("http://www.w3.org"),
      ).toBe(true);
    }
  });

  it("escapes what it is given", () => {
    const hostile = buildOutlookManifest({
      origin: 'https://app.example.com/"><x',
      clientId: "a&b",
    });
    expect(hostile).not.toContain('"><x');
    expect(hostile).toContain("a&amp;b");
  });
});
