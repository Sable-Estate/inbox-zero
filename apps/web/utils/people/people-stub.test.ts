import { describe, expect, it, vi } from "vitest";

// Runs only against a running stand-in: ENGINE_STUB_URL, ENGINE_STUB_SERVICE_KEY
// and ENGINE_STUB_CLAIM_KEY (made-up keys the stand-in was started with).
const stub = { url: process.env.ENGINE_STUB_URL };
vi.mock("@/env", () => ({
  env: {
    ENGINE_URL: process.env.ENGINE_STUB_URL,
    ENGINE_SERVICE_KEY: process.env.ENGINE_STUB_SERVICE_KEY,
    ENGINE_CLAIM_KEY: process.env.ENGINE_STUB_CLAIM_KEY,
  },
}));

import {
  createShare,
  createSubject,
  createTag,
  decideTagSuggestion,
  findContacts,
  getContact,
  ingest,
  itemSuggestions,
  listOpenItems,
  putTagOn,
  refuseProjectSuggestion,
  readTimeline,
  search,
  sendLinkedinDecision,
  sendSamePersonDecision,
  sendOpenItemDecision,
  undoDecision,
} from "@/utils/engine/client";
import type { EngineItem } from "@/utils/engine/types";

const run = Math.random().toString(36).slice(2, 8);
const person = { personId: `pp-${run}`, orgId: `po-${run}` };
const stranger = { personId: `pp2-${run}`, orgId: `po2-${run}` };
const connection = `pc-${run}`;
const epoch = `e-${run}`;

const me = `me.${run}@own.example`;
const ann = `ann.${run}@one.example`;
const bob = `bob.${run}@two.example`;
const cat = `cat.${run}@three.example`;
const robot = `noreply.${run}@news.example`;
const profile = `https://www.linkedin.com/in/ann-made-up-${run}`;

// Open items count only mail of the last 90 days: these dates are made from now.
function ago(days: number) {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

function mail(
  id: string,
  sentAt: string,
  people: NonNullable<EngineItem["people"]>,
  thread = `thread-${id}`,
  folder?: string,
): EngineItem {
  return {
    item_id: id,
    kind: "email",
    version: 1,
    op: "upsert",
    title: `Made-up mail ${id} ${run}`,
    people,
    dates: { sent_at: sentAt },
    container: { thread, ...(folder && { folder }) },
    links: { provider_thread_id: thread },
  };
}

describe.skipIf(!stub.url)("people against the engine stand-in", () => {
  it("words, paging, capitals, automatic senders, from, to, with and old times", async () => {
    const items: EngineItem[] = [
      mail("from-ann", "2026-12-03T10:00:00Z", [
        { address: ann, name: `Ann Quill${run}`, role: "from" },
      ]),
      mail("to-ann", "2026-12-02T10:00:00Z", [
        { address: ann, name: `Ann Quill${run}`, role: "to" },
      ]),
      mail("cc-ann", "2026-12-01T12:00:00Z", [
        { address: bob, name: `Bob Reed${run}`, role: "from" },
        { address: ann, name: `Ann Quill${run}`, role: "cc" },
      ]),
      mail("bcc-ann", "2026-12-01T11:00:00Z", [
        { address: bob, name: `Bob Reed${run}`, role: "from" },
        { address: ann, name: `Ann Quill${run}`, role: "bcc" },
      ]),
      mail("old-ann", "2009-03-04T10:00:00Z", [
        { address: ann, name: `Ann Quill${run}`, role: "from" },
      ]),
      mail("from-cat", "2026-11-01T10:00:00Z", [
        { address: cat, name: `Cat Moss${run}`, role: "from" },
      ]),
      mail("from-robot", "2026-11-02T10:00:00Z", [
        { address: robot, name: `Robot${run}`, role: "from" },
      ]),
    ];
    await ingest({
      person_id: person.personId,
      org_id: person.orgId,
      connection_id: connection,
      source: "gmail",
      epoch,
      batch_id: `b-${run}`,
      items,
    });

    // `words` finds one of the three people.
    const byWord = await findContacts(person, { words: `quill${run}` });
    expect(byWord.contacts).toHaveLength(1);
    const found = byWord.contacts[0];
    expect(found.addresses.map((a) => a.toLowerCase())).toContain(ann);

    // An address in other capitals gives the same one.
    const byAddress = await findContacts(person, {
      address: ann.toUpperCase(),
    });
    expect(byAddress.contacts.map((c) => c.id)).toEqual([found.id]);

    // The contact by its id.
    const one = await getContact(person, found.id);
    expect(one).toMatchObject({ id: found.id });
    expect(one.item_count).toBe(5);

    // An automatic sender is marked.
    const automatic = await findContacts(person, { address: robot });
    expect(automatic.contacts[0]?.automatic).toBe(true);
    expect(found.automatic).toBe(false);

    // Paging: no gaps, no doubles; the cursor fits only the same request.
    const everyone: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const answer = await findContacts(person, { limit: 1, cursor });
      everyone.push(...answer.contacts.map((c) => c.id));
      if (!answer.next_cursor) break;
      cursor = answer.next_cursor;
    }
    const all = await findContacts(person, { limit: 50 });
    expect(everyone).toEqual(all.contacts.map((c) => c.id));
    expect(new Set(everyone).size).toBe(everyone.length);
    expect(everyone.length).toBeGreaterThanOrEqual(3);
    const first = await findContacts(person, { limit: 1 });
    await expect(
      findContacts(person, { limit: 2, cursor: first.next_cursor ?? "" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_cursor" });

    // Timeline: newest first; to, cc and bcc are all `to`; old times too.
    const timeline = await readTimeline(person, { contact: found.id });
    expect(timeline.next_cursor).toBeNull();
    const direction = new Map(
      timeline.items.map((i) => [i.item_id, i.direction]),
    );
    expect(direction.get("from-ann")).toBe("from");
    expect(direction.get("to-ann")).toBe("to");
    expect(direction.get("cc-ann")).toBe("to");
    expect(direction.get("bcc-ann")).toBe("to");
    expect(timeline.items.at(-1)?.item_id).toBe("old-ann");
    expect(timeline.items[0].item_id).toBe("from-ann");

    // Timeline paging fits only the same limit: pages of two until the end.
    const paged: string[] = [];
    let timelineCursor: string | undefined;
    let firstCursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const answer = await readTimeline(person, {
        contact: found.id,
        limit: 2,
        cursor: timelineCursor,
      });
      expect(answer.items.length).toBeLessThanOrEqual(2);
      paged.push(...answer.items.map((i) => i.item_id));
      firstCursor ??= answer.next_cursor;
      if (!answer.next_cursor) break;
      timelineCursor = answer.next_cursor;
    }
    expect(paged).toEqual(timeline.items.map((i) => i.item_id));
    await expect(
      readTimeline(person, {
        contact: found.id,
        limit: 3,
        cursor: firstCursor ?? "",
      }),
    ).rejects.toMatchObject({ status: 400 });

    // Search by every address of the person.
    const searched = await search(person, {
      filters: { people: [[ann]], kinds: ["email"] },
      limit: 50,
    });
    expect(searched.items.map((i) => i.item_id).sort()).toEqual(
      ["bcc-ann", "cc-ann", "from-ann", "old-ann", "to-ann"].sort(),
    );
  });

  it("Done, then Undo brings the open item back", async () => {
    // "Waiting for me" needs the own address: the connection has mail in
    // `sent` from it, the person was written to before, and the open mail has
    // the own address in `to` and is less than 90 days old.
    await ingest({
      person_id: person.personId,
      org_id: person.orgId,
      connection_id: connection,
      source: "gmail",
      epoch,
      batch_id: `b-open-${run}`,
      items: [
        mail(
          "sent-to-ann",
          ago(20),
          [
            { address: me, name: `Me Own${run}`, role: "from" },
            { address: ann, name: `Ann Quill${run}`, role: "to" },
          ],
          `thread-sent-${run}`,
          "sent",
        ),
        mail(
          "ask-ann",
          ago(5),
          [
            { address: ann, name: `Ann Quill${run}`, role: "from" },
            { address: me, name: `Me Own${run}`, role: "to" },
          ],
          `thread-open-${run}`,
        ),
      ],
    });
    const [contact] = (await findContacts(person, { address: ann })).contacts;
    const before = await listOpenItems(person, { contact: contact.id });
    const open = before.items.find((i) => i.thread === `thread-open-${run}`);
    expect(open).toMatchObject({
      waiting_on: "me",
      contact_id: contact.id,
      item: { connection_id: connection },
    });

    const done = await sendOpenItemDecision(person, {
      kind: "open_item",
      action: "done",
      thread: `thread-open-${run}`,
      contact: contact.id,
    });
    expect(done.decision.id).toEqual(expect.any(String));
    expect(
      (await listOpenItems(person, { contact: contact.id })).items.some(
        (i) => i.thread === `thread-open-${run}`,
      ),
    ).toBe(false);

    await undoDecision(person, done.decision.id);
    expect(
      (await listOpenItems(person, { contact: contact.id })).items.some(
        (i) => i.thread === `thread-open-${run}`,
      ),
    ).toBe(true);
  });

  it("LinkedIn: set, refuse and Undo of each", async () => {
    const [contact] = (await findContacts(person, { address: ann })).contacts;
    const set = await sendLinkedinDecision(person, {
      kind: "linkedin",
      action: "set",
      contact: contact.id,
      url: profile,
    });
    expect(set.decision.id).toEqual(expect.any(String));
    expect((await getContact(person, contact.id)).linkedin).toMatchObject({
      url: profile,
      from: "hand",
    });

    const refused = await sendLinkedinDecision(person, {
      kind: "linkedin",
      action: "refuse",
      contact: contact.id,
      url: profile,
    });
    expect((await getContact(person, contact.id)).linkedin).toBeNull();

    await undoDecision(person, refused.decision.id);
    expect((await getContact(person, contact.id)).linkedin).toMatchObject({
      url: profile,
    });
    await undoDecision(person, set.decision.id).catch((error) => {
      // Decided again since: the engine says so.
      expect(error).toMatchObject({ status: 409, code: "undo_outdated" });
    });
  });

  it("same person: suggested for one name and two addresses, Yes, No and Undo of each", async () => {
    const first = `dana.${run}@one.example`;
    const second = `dana.${run}@two.example`;
    const name = `Dana Brook${run}`;
    await ingest({
      person_id: person.personId,
      org_id: person.orgId,
      connection_id: connection,
      source: "gmail",
      epoch,
      batch_id: `b-same-${run}`,
      items: [
        mail("dana-one", ago(3), [{ address: first, name, role: "from" }]),
        mail("dana-two", ago(2), [{ address: second, name, role: "from" }]),
      ],
    });
    const idOf = async (address: string) =>
      (await findContacts(person, { address })).contacts[0].id;
    const [a, b] = [await idOf(first), await idOf(second)];
    expect(a).not.toBe(b);

    // The two lists are not in the same order: never matched by position.
    const suggestion = (await getContact(person, a)).suggestions.find(
      (s) => s.kind === "same_person",
    );
    expect(suggestion?.contacts.slice().sort()).toEqual([a, b].sort());
    expect(suggestion?.addresses.slice().sort()).toEqual(
      [first, second].sort(),
    );

    const yes = await sendSamePersonDecision(person, {
      kind: "same_person",
      action: "accept",
      contacts: [a, b],
    });
    for (const id of [a, b])
      expect((await getContact(person, id)).addresses.slice().sort()).toEqual(
        [first, second].sort(),
      );
    await undoDecision(person, yes.decision.id);
    expect((await getContact(person, a)).addresses).toEqual([first]);
    expect((await getContact(person, b)).addresses).toEqual([second]);

    const no = await sendSamePersonDecision(person, {
      kind: "same_person",
      action: "refuse",
      contacts: [a, b],
    });
    expect(
      (await getContact(person, a)).suggestions.some(
        (s) => s.kind === "same_person",
      ),
    ).toBe(false);
    await undoDecision(person, no.decision.id);
    expect(
      (await getContact(person, a)).suggestions.some(
        (s) => s.kind === "same_person",
      ),
    ).toBe(true);

    await expect(
      sendSamePersonDecision(stranger, {
        kind: "same_person",
        action: "accept",
        contacts: [a, b],
      }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("item suggestions: a tag and a project of one mail are suggested for the other mail of the thread, with No and Undo", async () => {
    const thread = `thread-sug-${run}`;
    await ingest({
      person_id: person.personId,
      org_id: person.orgId,
      connection_id: connection,
      source: "gmail",
      epoch,
      batch_id: `b-sug-${run}`,
      items: [
        mail(
          "sug-1",
          ago(4),
          [{ address: bob, name: `Bob Reed${run}`, role: "from" }],
          thread,
        ),
        mail(
          "sug-2",
          ago(3),
          [{ address: bob, name: `Bob Reed${run}`, role: "from" }],
          thread,
        ),
      ],
    });
    const first = { connection_id: connection, item_id: "sug-1" };
    const second = { connection_id: connection, item_id: "sug-2" };
    const tag = await createTag(person, {
      name: `Harbor${run}`,
      kind: "topic",
    });
    await putTagOn(person, tag.id, { items: [first] });
    const project = await createSubject(person, {
      name: `Quay${run}`,
      type: "project",
    });
    await createShare(person, project.id, first);

    const suggested = async (kind: "tag" | "project") =>
      (await itemSuggestions(person, [second])).suggestions.find(
        (s) =>
          s.kind === kind &&
          (s.kind === "tag"
            ? s.tag_id === tag.id
            : s.project_id === project.id),
      );
    expect(await suggested("tag")).toMatchObject({
      kind: "tag",
      tag_id: tag.id,
      tag_kind: "topic",
      reason: "thread",
      item: second,
    });
    expect(await suggested("project")).toMatchObject({
      kind: "project",
      project_id: project.id,
      members_count: 1,
      item: second,
    });

    const noTag = await decideTagSuggestion(person, tag.id, "refuse", {
      items: [second],
    });
    expect(await suggested("tag")).toBeUndefined();
    await undoDecision(person, noTag.decision.id);
    expect(await suggested("tag")).toBeDefined();

    const noProject = await refuseProjectSuggestion(person, {
      kind: "project",
      action: "refuse",
      item: second,
      project_id: project.id,
    });
    expect(await suggested("project")).toBeUndefined();
    await undoDecision(person, noProject.decision.id);
    expect(await suggested("project")).toBeDefined();

    // Another person sees none of it and changes none of it.
    expect((await itemSuggestions(stranger, [second])).suggestions).toEqual([]);
    await expect(
      refuseProjectSuggestion(stranger, {
        kind: "project",
        action: "refuse",
        item: second,
        project_id: project.id,
      }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      decideTagSuggestion(stranger, tag.id, "refuse", { items: [second] }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("another person gets 404 and sees nothing", async () => {
    const [contact] = (await findContacts(person, { address: ann })).contacts;
    await expect(getContact(stranger, contact.id)).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      readTimeline(stranger, { contact: contact.id }),
    ).rejects.toMatchObject({ status: 404 });
    // Open items of another person's contact are an empty list.
    expect(
      (await listOpenItems(stranger, { contact: contact.id })).items,
    ).toEqual([]);
    await expect(
      sendLinkedinDecision(stranger, {
        kind: "linkedin",
        action: "set",
        contact: contact.id,
        url: profile,
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(
      (await findContacts(stranger, { words: `quill${run}` })).contacts,
    ).toEqual([]);
  });
});
