import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  ENGINE_URL: "http://engine.invalid/" as string | undefined,
  ENGINE_SERVICE_KEY: "made-up-service-key" as string | undefined,
  ENGINE_CLAIM_KEY: "made-up-claim-key-of-32-characters!!" as
    | string
    | undefined,
}));
vi.mock("@/env", () => ({ env: settings }));

import {
  addSubjectMember,
  confirmRemovedCopies,
  createShare,
  createSubject,
  deleteSubject,
  EngineHttpError,
  feedHealth,
  getSubject,
  listSubjects,
  personLeft,
  removedCopies,
  removeShare,
  removeSubjectMember,
  sharesMine,
  updateSubject,
  ingest,
  reconcile,
  removeConnection,
  removePerson,
  search,
} from "@/utils/engine/client";
import { EngineOffError } from "@/utils/engine/config";

const subject = { personId: "person-1", orgId: "org-1" };
const fetchMock = vi.fn();

beforeEach(() => {
  settings.ENGINE_URL = "http://engine.invalid/";
  settings.ENGINE_SERVICE_KEY = "made-up-service-key";
  settings.ENGINE_CLAIM_KEY = "made-up-claim-key-of-32-characters!!";
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe("engine client", () => {
  it.each([
    "ENGINE_URL",
    "ENGINE_SERVICE_KEY",
    "ENGINE_CLAIM_KEY",
  ] as const)("says engine off and calls nothing when %s is missing", async (name) => {
    settings[name] = undefined;
    await expect(search(subject, {})).rejects.toThrow(EngineOffError);
    await expect(search(subject, {})).rejects.toThrow("engine off");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the service key, and a five-minute claim for one person only where asked", async () => {
    fetchMock.mockResolvedValue(json({ batch_id: "b", applied: 0 }));
    await ingest({
      person_id: "person-1",
      org_id: "org-1",
      connection_id: "c",
      source: "gmail",
      epoch: "e",
      batch_id: "b",
      items: [],
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://engine.invalid/v1/ingest");
    expect(init.headers.authorization).toBe("Bearer made-up-service-key");
    expect(init.headers["x-user-claim"]).toBeUndefined();
    expect(init.signal).toBeInstanceOf(AbortSignal);

    fetchMock.mockResolvedValue(json({ groups: [], items: [] }));
    await search({ ...subject, groups: ["g"] }, { query: "x" });
    const claim = fetchMock.mock.calls[1][1].headers["x-user-claim"] as string;
    const [h, p, s] = claim.split(".");
    expect(JSON.parse(Buffer.from(h, "base64url").toString())).toMatchObject({
      alg: "HS256",
    });
    const payload = JSON.parse(Buffer.from(p, "base64url").toString());
    expect(payload).toMatchObject({
      sub: "person-1",
      org: "org-1",
      groups: ["g"],
    });
    expect(payload.exp - payload.iat).toBe(300);
    expect(s).toBe(
      createHmac("sha256", settings.ENGINE_CLAIM_KEY!)
        .update(`${h}.${p}`)
        .digest("base64url"),
    );
  });

  it("uses the contract's paths and methods", async () => {
    fetchMock.mockImplementation(async () => json({ hidden: true }));
    await removeConnection(subject, "conn/1");
    await removePerson(subject);
    fetchMock.mockImplementation(async () => json({}));
    await reconcile(subject, {
      connection_id: "c",
      epoch: "e",
      reconcile_id: "r",
      page: 0,
      final: true,
      items: [],
    });
    await feedHealth(subject);
    const calls = fetchMock.mock.calls.map(([u, i]) => `${i.method} ${u}`);
    expect(calls).toEqual([
      "DELETE http://engine.invalid/v1/connections/conn%2F1",
      "DELETE http://engine.invalid/v1/people/person-1",
      "POST http://engine.invalid/v1/reconcile",
      "GET http://engine.invalid/v1/health/feeds",
    ]);
  });

  it("calls the project, member and share routes of the contract, with the claim of the person", async () => {
    fetchMock.mockImplementation(async () => json({}));
    await createSubject(subject, { name: "n", type: "legal" });
    await listSubjects(subject);
    await getSubject(subject, "s/1");
    await updateSubject(subject, "s1", { archived: true });
    await deleteSubject(subject, "s1");
    await addSubjectMember(subject, "s1", "p2");
    await removeSubjectMember(subject, "s1", "p2");
    await createShare(subject, "s1", { connection_id: "c", item_id: "i" });
    await sharesMine(subject);
    await removeShare(subject, "sh1");
    const calls = fetchMock.mock.calls.map(([u, i]) => [
      `${i.method} ${u}`,
      Boolean(i.headers["x-user-claim"]),
      i.body ? JSON.parse(i.body) : undefined,
    ]);
    expect(calls).toEqual([
      [
        "POST http://engine.invalid/v1/subjects",
        true,
        { name: "n", type: "legal" },
      ],
      ["GET http://engine.invalid/v1/subjects", true, undefined],
      ["GET http://engine.invalid/v1/subjects/s%2F1", true, undefined],
      ["POST http://engine.invalid/v1/subjects/s1", true, { archived: true }],
      ["DELETE http://engine.invalid/v1/subjects/s1", true, undefined],
      [
        "POST http://engine.invalid/v1/subjects/s1/members",
        true,
        { person_id: "p2" },
      ],
      [
        "DELETE http://engine.invalid/v1/subjects/s1/members/p2",
        true,
        undefined,
      ],
      [
        "POST http://engine.invalid/v1/subjects/s1/shares",
        true,
        { connection_id: "c", item_id: "i" },
      ],
      ["GET http://engine.invalid/v1/shares/mine", true, undefined],
      ["DELETE http://engine.invalid/v1/shares/sh1", true, undefined],
    ]);
  });

  it("calls the service-only routes with the service key and no claim", async () => {
    fetchMock.mockImplementation(async () => json({ share_ids: [] }));
    await personLeft("person-1", "org-1");
    await removedCopies();
    await confirmRemovedCopies(["a", "b"]);
    const calls = fetchMock.mock.calls.map(([u, i]) => [
      `${i.method} ${u}`,
      i.headers.authorization,
      i.headers["x-user-claim"],
      i.body ? JSON.parse(i.body) : undefined,
    ]);
    const key = "Bearer made-up-service-key";
    expect(calls).toEqual([
      [
        "POST http://engine.invalid/v1/people/person-1/left",
        key,
        undefined,
        { org_id: "org-1" },
      ],
      [
        "GET http://engine.invalid/v1/copies/removed",
        key,
        undefined,
        undefined,
      ],
      [
        "POST http://engine.invalid/v1/copies/removed/confirm",
        key,
        undefined,
        { share_ids: ["a", "b"] },
      ],
    ]);
  });

  it("keeps only status and code in errors, never keys, claims, titles or addresses", async () => {
    fetchMock.mockResolvedValue(
      json(
        {
          error: {
            code: "bad_request",
            message: "title Secret Plan from boss@example.invalid",
          },
        },
        400,
      ),
    );
    const error = await search(subject, {}).catch((e) => e);
    expect(error).toBeInstanceOf(EngineHttpError);
    expect(error).toMatchObject({ status: 400, code: "bad_request" });
    const text = `${error.message} ${error.stack} ${JSON.stringify(error)}`;
    for (const secret of [
      "Secret Plan",
      "boss@example.invalid",
      "made-up-service-key",
      "made-up-claim-key",
      "engine.invalid",
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it("drops a code that is not a short plain code", async () => {
    fetchMock.mockResolvedValue(
      json({ error: { code: "Secret Plan with spaces" } }, 400),
    );
    await expect(search(subject, {})).rejects.toMatchObject({
      code: "unknown",
    });
  });

  it("reports a time-out and an unreachable engine as no answer", async () => {
    fetchMock.mockRejectedValueOnce(
      new DOMException("took http://engine.invalid", "TimeoutError"),
    );
    await expect(search(subject, {})).rejects.toMatchObject({
      status: 0,
      code: "timeout",
    });
    fetchMock.mockRejectedValueOnce(new TypeError("fetch failed"));
    const error = await search(subject, {}).catch((e) => e);
    expect(error).toMatchObject({ status: 0, code: "unreachable" });
    expect(error.message).not.toContain("engine.invalid");
  });

  it("reports an answer that can't be read as no answer", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response("<html>not json", { status: 200 }),
    );
    const error = await listSubjects(subject).catch((e) => e);
    expect(error).toBeInstanceOf(EngineHttpError);
    expect(error).toMatchObject({ status: 0, code: "unreachable" });
  });
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
