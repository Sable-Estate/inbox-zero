import { describe, expect, it, vi } from "vitest";

vi.mock("@/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/env")>();
  return {
    env: {
      ...actual.env,
      NEXT_PUBLIC_BASE_URL: "https://sandbox.example",
      DROPBOX_CLIENT_ID: "dbx-id",
      DROPBOX_CLIENT_SECRET: "dbx-secret",
      BOX_CLIENT_ID: "box-id",
      BOX_CLIENT_SECRET: "box-secret",
    },
  };
});

import {
  buildStorageAuthUrl,
  exchangeStorageCode,
} from "@/utils/storage/oauth";

function tokenResponse(scope: string) {
  return vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          access_token: "a",
          refresh_token: "r",
          expires_in: 14400,
          scope,
        }),
      ),
  ) as unknown as typeof fetch;
}

describe("storage authorize URLs request metadata scopes only", () => {
  it("Dropbox asks for exactly files.metadata.read and account_info.read, offline, with PKCE", () => {
    const url = new URL(
      buildStorageAuthUrl({
        provider: "dropbox",
        state: "s",
        codeChallenge: "c",
      }),
    );
    expect(url.origin + url.pathname).toBe(
      "https://www.dropbox.com/oauth2/authorize",
    );
    expect(url.searchParams.get("scope")).toBe(
      "files.metadata.read account_info.read",
    );
    expect(url.searchParams.get("token_access_type")).toBe("offline");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://sandbox.example/api/storage/dropbox/callback",
    );
  });

  it("Box asks for exactly the read-only scope", () => {
    const url = new URL(buildStorageAuthUrl({ provider: "box", state: "s" }));
    expect(url.origin + url.pathname).toBe(
      "https://account.box.com/api/oauth2/authorize",
    );
    expect(url.searchParams.get("scope")).toBe("root_readonly");
  });
});

describe("Dropbox grant assertion", () => {
  it("refuses a grant that includes a content scope", async () => {
    await expect(
      exchangeStorageCode({
        provider: "dropbox",
        code: "c".repeat(12),
        fetchFn: tokenResponse("files.metadata.read files.content.read"),
      }),
    ).rejects.toThrow("not metadata-only");
  });

  it("refuses a grant that lacks the metadata scope", async () => {
    await expect(
      exchangeStorageCode({
        provider: "dropbox",
        code: "c".repeat(12),
        fetchFn: tokenResponse("account_info.read"),
      }),
    ).rejects.toThrow("not metadata-only");
  });

  it("accepts the metadata-only grant", async () => {
    const tokens = await exchangeStorageCode({
      provider: "dropbox",
      code: "c".repeat(12),
      fetchFn: tokenResponse("files.metadata.read account_info.read"),
    });
    expect(tokens.refreshToken).toBe("r");
    expect(tokens.expiresAt).toBeInstanceOf(Date);
  });
});
