import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";

const settings = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key",
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!",
}));
vi.mock("@/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/env")>();
  return { ...actual, env: { ...actual.env, ...settings } };
});
vi.mock("@/utils/prisma");
vi.mock("@/utils/auth", () => ({
  auth: vi.fn(async () => ({
    user: { id: "user-a", email: "owner@example.com" },
    session: { emailOtp: false },
  })),
}));

import {
  refuseContactLinkedinAction,
  setContactLinkedinAction,
} from "@/utils/actions/contact-linkedin";

let engine: FakeEngine;
const url = "https://www.linkedin.com/in/mia-made-up";

describe("Linkedin decisions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    engine = new FakeEngine();
    vi.stubGlobal("fetch", engine.fetch);
    prisma.emailAccount.findUnique.mockResolvedValue({
      email: "owner@example.com",
      account: { userId: "user-a", provider: "google" },
    } as never);
    prisma.enginePerson.findFirst.mockResolvedValue({
      id: "person-a",
      orgId: "org-1",
    } as never);
    engine.people.contacts.set("person-a", [
      {
        id: "c1",
        address: "mia@example.invalid",
        item_count: 1,
        newest_date: null,
        written_to: true,
        saved: false,
        linkedin: { url, from: "signature" },
      },
    ]);
  });

  it("Not this person, then Undo", async () => {
    const refused = await refuseContactLinkedinAction("account-1", {
      contactId: "c1",
      url: `${url}?trk=x`,
    });
    expect(refused?.serverError).toBeUndefined();
    expect(engine.people.decisions.at(-1)?.body).toEqual({
      kind: "linkedin",
      action: "refuse",
      contact: "c1",
      url,
    });
    expect(engine.people.contacts.get("person-a")![0].linkedin).toBeNull();

    // Undo lifts the refusal of the same address
    const undone = await setContactLinkedinAction("account-1", {
      contactId: "c1",
      url,
    });
    expect(undone?.data).toEqual({ url });
    expect(engine.people.contacts.get("person-a")![0].linkedin).toEqual({
      url,
      from: "hand",
    });
    expect(engine.people.contacts.get("person-a")![0].refused).toEqual([]);
  });

  it("a wrong form is said so and nothing is sent", async () => {
    const result = await setContactLinkedinAction("account-1", {
      contactId: "c1",
      url: "https://www.linkedin.com/company/made-up",
    });
    expect(result?.serverError).toBe("That is not a LinkedIn profile address.");
    expect(engine.requests).toHaveLength(0);
  });

  it("a contact of someone else is not found", async () => {
    const result = await refuseContactLinkedinAction("account-1", {
      contactId: "of-another-person",
      url,
    });
    expect(result?.serverError).toBe("This contact was not found.");
  });
});
