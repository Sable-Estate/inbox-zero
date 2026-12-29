import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { FakeEngine } from "@/__tests__/helpers/engine-fake";
import { fakeContact } from "@/__tests__/helpers/engine-fake-books";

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
  undoContactDecisionAction,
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
      fakeContact({
        id: "c1",
        addresses: ["mia@example.invalid"],
        item_count: 1,
        written_to: true,
        linkedin: { url, from: "signature" },
      }),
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

    expect(refused?.data?.decisionId).toBeTruthy();

    const undone = await undoContactDecisionAction("account-1", {
      decisionId: refused!.data!.decisionId,
    });
    expect(undone?.serverError).toBeUndefined();
    expect(engine.requests.at(-1)?.body).toEqual({});
    expect(engine.people.contacts.get("person-a")![0].linkedin).toEqual({
      url,
      from: "signature",
    });
    expect(engine.people.contacts.get("person-a")![0].refused).toEqual([]);
  });

  it("set by hand answers the decision's id, and Undo uses it", async () => {
    const other = "https://www.linkedin.com/in/mia-by-hand";
    const set = await setContactLinkedinAction("account-1", {
      contactId: "c1",
      url: other,
    });
    expect(set?.data?.url).toBe(other);
    expect(set?.data?.decisionId).toBeTruthy();
    await undoContactDecisionAction("account-1", {
      decisionId: set!.data!.decisionId,
    });
    expect(engine.people.contacts.get("person-a")![0].linkedin?.url).toBe(url);
  });

  it("Undo pressed twice: the second answers done", async () => {
    const set = await setContactLinkedinAction("account-1", {
      contactId: "c1",
      url: "https://www.linkedin.com/in/mia-twice",
    });
    const input = { decisionId: set!.data!.decisionId };
    const first = await undoContactDecisionAction("account-1", input);
    const second = await undoContactDecisionAction("account-1", input);
    expect(first?.serverError).toBeUndefined();
    expect(second?.serverError).toBeUndefined();
  });

  it("Undo after a later change says it cannot be undone", async () => {
    const first = await setContactLinkedinAction("account-1", {
      contactId: "c1",
      url: "https://www.linkedin.com/in/mia-first",
    });
    const second = await setContactLinkedinAction("account-1", {
      contactId: "c1",
      url: "https://www.linkedin.com/in/mia-second",
    });
    const undone = await undoContactDecisionAction("account-1", {
      decisionId: first!.data!.decisionId,
    });
    expect(undone?.serverError).toBe(
      "This has changed since; it cannot be undone.",
    );
    expect(engine.people.contacts.get("person-a")![0].linkedin?.url).toContain(
      "mia-second",
    );
    expect(second?.serverError).toBeUndefined();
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
