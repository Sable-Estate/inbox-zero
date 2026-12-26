import { describe, expect, it, vi } from "vitest";

// Runs only against a running stand-in: ENGINE_STUB_URL, ENGINE_STUB_SERVICE_KEY
// and ENGINE_STUB_CLAIM_KEY (made-up keys the stand-in was started with).
const stub = { url: process.env.ENGINE_STUB_URL };
const run = Math.random().toString(36).slice(2, 8);
const person = { personId: `cp-${run}`, orgId: `co-${run}` };

vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: process.env.ENGINE_STUB_URL,
    ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
    ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
  },
}));
vi.mock("@/utils/prisma", () => ({
  default: {
    enginePerson: {
      findFirst: async () => ({ id: person.personId, orgId: person.orgId }),
    },
  },
}));

import {
  findContacts,
  ingest,
  readTimeline,
  sendAddressBookPage,
  sendContactLinks,
  sendLinkedinDecision,
  undoDecision,
} from "@/utils/engine/client";
import {
  lookupContactLinkedin,
  suggestEngineContacts,
} from "@/utils/engine/contacts";

const connection = `cc-${run}`;
const first = `mia.${run}@one.example`;
const second = `Mia.Work.${run}@Two.example`;
const profile = `https://www.linkedin.com/in/mia-made-up-${run}`;

describe.skipIf(!stub.url)("contacts against the engine stand-in", () => {
  it("a contact with two addresses: found by a word, by either address in other capitals, offered while writing", async () => {
    await ingest({
      person_id: person.personId,
      org_id: person.orgId,
      connection_id: connection,
      source: "gmail",
      epoch: `e-${run}`,
      batch_id: `b-${run}`,
      items: [
        {
          item_id: "mail-1",
          kind: "email",
          version: 1,
          op: "upsert",
          title: `Made-up mail ${run}`,
          people: [{ address: first, name: `Mia Quill${run}`, role: "from" }],
          dates: { sent_at: "2026-12-01T10:00:00Z" },
        },
      ],
    });
    await sendAddressBookPage(person, {
      connection_id: connection,
      epoch: `e-${run}`,
      book: "saved",
      kind: "saved",
      mode: "full",
      run_id: `r-${run}`,
      page: 0,
      final: true,
      entries: [
        {
          entry_id: `people/${run}`,
          name: `Mia Quill${run}`,
          addresses: [first, second],
        },
      ],
      removed: [],
    });

    const byWord = await findContacts(person, { words: `quill${run}` });
    expect(byWord.contacts).toHaveLength(1);
    expect(byWord.next_cursor).toBeNull();
    const mia = byWord.contacts[0];
    expect(mia.addresses.map((a) => a.toLowerCase()).sort()).toEqual(
      [first, second].map((a) => a.toLowerCase()).sort(),
    );

    for (const asked of [first.toUpperCase(), second.toLowerCase()]) {
      const found = await findContacts(person, { address: asked });
      expect(found.contacts.map((c) => c.id)).toEqual([mia.id]);
    }

    const offered = await suggestEngineContacts({
      userId: "user-made-up",
      query: `quill${run}`,
    });
    expect(offered.map((c) => c.emailAddress.toLowerCase()).sort()).toEqual(
      [first, second].map((a) => a.toLowerCase()).sort(),
    );

    const looked = await lookupContactLinkedin({
      userId: "user-made-up",
      addresses: [second.toUpperCase()],
    });
    expect(Object.values(looked)[0]?.contactId).toBe(mia.id);
  });

  it("timeline of a contact, and the links read from their mail", async () => {
    const [mia] = (await findContacts(person, { address: first })).contacts;
    const { items } = await readTimeline(person, { contact: mia.id });
    expect(items.map((i) => i.item_id)).toEqual(["mail-1"]);
    expect(items[0]).toMatchObject({
      connection_id: connection,
      direction: "from",
    });
    const sent = await sendContactLinks(person, {
      links: [
        {
          connection_id: connection,
          item_id: "mail-1",
          address: first,
          linkedin: profile,
        },
      ],
    });
    expect(sent).toEqual({ saved: 1, skipped: 0 });
    const withLink = (await findContacts(person, { address: first }))
      .contacts[0];
    expect(withLink.linkedin).toMatchObject({ url: profile });
  });

  it("LinkedIn: refuse, set, and Undo of each by the decision's id", async () => {
    const [mia] = (await findContacts(person, { address: first })).contacts;
    const refused = await sendLinkedinDecision(person, {
      kind: "linkedin",
      action: "refuse",
      contact: mia.id,
      url: profile,
    });
    expect(refused.decision.id).toEqual(expect.any(String));
    expect(
      (await findContacts(person, { address: first })).contacts[0].linkedin,
    ).toBeNull();
    await undoDecision(person, refused.decision.id);
    expect(
      (await findContacts(person, { address: first })).contacts[0].linkedin,
    ).toMatchObject({ url: profile });

    const byHand = `https://www.linkedin.com/in/mia-by-hand-${run}`;
    const set = await sendLinkedinDecision(person, {
      kind: "linkedin",
      action: "set",
      contact: mia.id,
      url: byHand,
    });
    expect(
      (await findContacts(person, { address: first })).contacts[0].linkedin,
    ).toMatchObject({ url: byHand, from: "hand" });
    await undoDecision(person, set.decision.id);
    expect(
      (await findContacts(person, { address: first })).contacts[0].linkedin,
    ).toMatchObject({ url: profile });
  });
  it("an address taken out of a contact does not come back as a suggestion", async () => {
    const kept = `kept.${run}@three.example`;
    const gone = `gone.${run}@three.example`;
    const page = (
      addresses: string[],
      mode: "full" | "changes",
      n: number,
      after?: string,
    ) =>
      sendAddressBookPage(person, {
        connection_id: connection,
        epoch: `e-${run}`,
        book: "other",
        kind: "other",
        mode,
        run_id: `r-out-${run}-${n}`,
        ...(after && { after }),
        page: 0,
        final: true,
        entries: [
          {
            entry_id: `people/out-${run}`,
            name: `Nora Vale${run}`,
            addresses,
          },
        ],
        removed: [],
      });
    await page([kept, gone], "full", 1);
    expect(
      (await findContacts(person, { address: gone })).contacts,
    ).toHaveLength(1);

    await page([kept], "changes", 2, `r-out-${run}-1`);
    expect((await findContacts(person, { address: gone })).contacts).toEqual(
      [],
    );
    const offered = await suggestEngineContacts({
      userId: "user-made-up",
      query: `vale${run}`,
    });
    expect(offered.map((c) => c.emailAddress.toLowerCase())).toEqual([
      kept.toLowerCase(),
    ]);
  });

  it("another person's decision id cannot be undone", async () => {
    const [mia] = (await findContacts(person, { address: first })).contacts;
    const byHand = `https://www.linkedin.com/in/mia-not-yours-${run}`;
    const set = await sendLinkedinDecision(person, {
      kind: "linkedin",
      action: "set",
      contact: mia.id,
      url: byHand,
    });
    const other = { personId: `cp-other-${run}`, orgId: person.orgId };
    await expect(undoDecision(other, set.decision.id)).rejects.toMatchObject({
      status: 404,
    });
    expect(
      (await findContacts(person, { address: first })).contacts[0].linkedin,
    ).toMatchObject({ url: byHand });
    await undoDecision(person, set.decision.id);
  });
});
