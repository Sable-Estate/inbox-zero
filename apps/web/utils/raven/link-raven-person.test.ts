import { beforeEach, describe, expect, it, vi } from "vitest";
import prisma from "@/utils/__mocks__/prisma";
import { linkRavenPerson } from "./link-raven-person";

vi.mock("@/utils/prisma");

const candidate = (
  id: string,
  email = "ada@example.test",
  verified = true,
) => ({
  ravenPersonId: id,
  email,
  emailVerified: verified,
});

describe("linkRavenPerson", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prisma.user.findUnique.mockResolvedValue({
      id: "user_1",
      email: "Ada@Example.test",
      emailVerified: true,
    } as never);
    prisma.sharedPersonLink.findUnique.mockResolvedValue(null);
    prisma.sharedPersonLink.create.mockImplementation((async ({
      data,
    }: any) => ({
      id: "link_1",
      ...data,
    })) as never);
  });

  it("links when exactly one candidate has the same verified email", async () => {
    const result = await linkRavenPerson({
      userId: "user_1",
      candidates: [
        candidate("rp_1", " ADA@example.test "),
        candidate("rp_2", "other@example.test"),
      ],
    });
    expect(result).toMatchObject({ status: "linked" });
    expect(prisma.sharedPersonLink.create).toHaveBeenCalledWith({
      data: {
        userId: "user_1",
        ravenPersonId: "rp_1",
        matchedBy: "verified-email",
      },
    });
  });

  it("refuses zero candidates with a reason of counts only", async () => {
    const result = await linkRavenPerson({ userId: "user_1", candidates: [] });
    expect(result).toEqual({
      status: "refused",
      reason: "no-match (0 candidates)",
    });
    expect(prisma.sharedPersonLink.create).not.toHaveBeenCalled();
  });

  it("refuses two candidates, naming ids and count but no email", async () => {
    const result = await linkRavenPerson({
      userId: "user_1",
      candidates: [candidate("rp_1"), candidate("rp_2")],
    });
    expect(result).toEqual({
      status: "refused",
      reason: "ambiguous (2 candidates: rp_1, rp_2)",
    });
    expect(JSON.stringify(result)).not.toContain("example.test");
    expect(prisma.sharedPersonLink.create).not.toHaveBeenCalled();
  });

  it("does not count an unverified Raven candidate", async () => {
    const result = await linkRavenPerson({
      userId: "user_1",
      candidates: [candidate("rp_1", "ada@example.test", false)],
    });
    expect(result.status).toBe("refused");
  });

  it("refuses when the Elite email is unverified", async () => {
    prisma.user.findUnique.mockResolvedValue({
      id: "user_1",
      email: "ada@example.test",
      emailVerified: false,
    } as never);
    const result = await linkRavenPerson({
      userId: "user_1",
      candidates: [candidate("rp_1")],
    });
    expect(result).toEqual({ status: "refused", reason: "unverified-email" });
    expect(prisma.sharedPersonLink.create).not.toHaveBeenCalled();
  });

  it("keeps an existing link", async () => {
    prisma.sharedPersonLink.findUnique.mockResolvedValue({
      id: "link_0",
      userId: "user_1",
      ravenPersonId: "rp_old",
    } as never);
    const result = await linkRavenPerson({
      userId: "user_1",
      candidates: [candidate("rp_1")],
    });
    expect(result).toMatchObject({ status: "kept" });
    expect(prisma.sharedPersonLink.create).not.toHaveBeenCalled();
  });

  it("refuses a Raven person already linked to another user", async () => {
    prisma.sharedPersonLink.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "link_9", userId: "user_9" } as never);
    const result = await linkRavenPerson({
      userId: "user_1",
      candidates: [candidate("rp_1")],
    });
    expect(result).toEqual({
      status: "refused",
      reason: "already-linked (rp_1)",
    });
  });
});
