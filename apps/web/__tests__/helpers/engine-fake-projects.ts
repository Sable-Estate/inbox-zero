import { randomUUID } from "node:crypto";

type Claim = { sub: string; org: string };
type Subject = {
  id: string;
  orgId: string;
  ownerId: string | null;
  name: string;
  type: "project" | "legal";
  archived: boolean;
  members: Map<string, string>;
};
type Share = {
  id: string;
  subjectId: string;
  orgId: string;
  sharerId: string;
  connectionId: string;
  itemId: string;
  sharedAt: string;
  removed: boolean;
};

export type Indexed = (
  connectionId: string,
  itemId: string,
) => { personId: string; source: string; item: Record<string, unknown> } | null;

// The project, member and share routes of the engine, as the contract has them.
// Holds names and dates only, never content.
export class FakeProjects {
  subjects = new Map<string, Subject>();
  shares = new Map<string, Share>();
  // removed ids waiting for the service to confirm that the bytes are gone
  queue = new Set<string>();
  confirmed = new Set<string>();
  leftPeople = new Set<string>();
  private readonly indexed: Indexed;
  constructor(indexed: Indexed) {
    this.indexed = indexed;
  }

  handle(
    method: string,
    path: string,
    claim: Claim | null,
    body: any,
  ): { status: number; body: unknown } | null {
    if (path === "/v1/copies/removed" && method === "GET")
      return ok({ share_ids: [...this.queue] });
    if (path === "/v1/copies/removed/confirm" && method === "POST") {
      for (const id of body?.share_ids ?? []) {
        this.queue.delete(id);
        this.confirmed.add(id);
      }
      return ok({ confirmed: true });
    }
    const left = path.match(/^\/v1\/people\/([^/]+)\/left$/);
    if (left && method === "POST") {
      this.personLeft(decodeURIComponent(left[1]));
      return { status: 200, body: { hidden: true } };
    }
    if (!path.startsWith("/v1/subjects") && !path.startsWith("/v1/shares"))
      return null;
    if (!claim) return fail(401, "invalid_claim");

    if (path === "/v1/subjects" && method === "POST") {
      if (!body?.name || !["project", "legal"].includes(body?.type))
        return fail(400, "invalid_request");
      const s: Subject = {
        id: `sub-${randomUUID()}`,
        orgId: claim.org,
        ownerId: claim.sub,
        name: body.name,
        type: body.type,
        archived: false,
        members: new Map([[claim.sub, "owner"]]),
      };
      this.subjects.set(s.id, s);
      return ok(this.plain(s));
    }
    if (path === "/v1/subjects" && method === "GET") {
      return ok({
        subjects: [...this.subjects.values()]
          .filter((s) => this.sees(s, claim))
          .map((s) => this.plain(s)),
      });
    }
    if (path === "/v1/shares/mine" && method === "GET") {
      const copies = [...this.shares.values()]
        .filter((s) => s.sharerId === claim.sub && !s.removed)
        .map((s) => this.shared(s));
      return ok({ copies, live_refs: [] });
    }
    const share = path.match(/^\/v1\/shares\/([^/]+)$/);
    if (share && method === "DELETE") {
      const s = this.shares.get(decodeURIComponent(share[1]));
      const subject = s && this.subjects.get(s.subjectId);
      const allowed =
        s &&
        (s.sharerId === claim.sub ||
          (subject &&
            this.sees(subject, claim) &&
            subject.ownerId === claim.sub));
      if (!s || !allowed) return fail(404, "not_found");
      this.removeShare(s);
      return ok({ removed: true });
    }

    const m = path.match(/^\/v1\/subjects\/([^/]+)(?:\/(.*))?$/);
    if (!m) return fail(404, "not_found");
    const subject = this.subjects.get(decodeURIComponent(m[1]));
    if (!subject || !this.sees(subject, claim)) return fail(404, "not_found");
    const rest = m[2];

    if (!rest && method === "GET") {
      const copies = [...this.shares.values()]
        .filter((s) => s.subjectId === subject.id && !s.removed)
        .map((s) => this.shared(s));
      return ok({
        ...this.plain(subject),
        members: [...subject.members].map(([person_id, role]) => ({
          subject_id: subject.id,
          person_id,
          role,
          org_id: subject.orgId,
        })),
        copies,
        live_refs: [],
        count: copies.length,
      });
    }
    if (!rest && method === "POST") {
      const wantsOwnerOnly = "name" in body || "archived" in body;
      if (wantsOwnerOnly && subject.ownerId !== claim.sub)
        return fail(403, "forbidden");
      if ("owner_id" in body) {
        const takeOver =
          subject.ownerId === null && body.owner_id === claim.sub;
        if (subject.ownerId !== claim.sub && !takeOver)
          return fail(403, "forbidden");
        if (!subject.members.has(body.owner_id))
          return fail(400, "invalid_request");
        subject.ownerId = body.owner_id;
        subject.members.set(body.owner_id, "owner");
      }
      if (body.name !== undefined) subject.name = body.name;
      if (body.archived !== undefined) subject.archived = body.archived;
      return ok(this.plain(subject));
    }
    if (!rest && method === "DELETE") {
      if (subject.ownerId !== claim.sub) return fail(403, "forbidden");
      this.deleteSubject(subject);
      return ok({ removed: true });
    }
    if (rest === "members" && method === "POST") {
      if (!body?.person_id) return fail(400, "invalid_request");
      subject.members.set(body.person_id, "member");
      return ok({ added: true });
    }
    const member = rest?.match(/^members\/([^/]+)$/);
    if (member && method === "DELETE") {
      const person = decodeURIComponent(member[1]);
      if (person !== claim.sub && subject.ownerId !== claim.sub)
        return fail(403, "forbidden");
      this.removeMember(subject, person);
      return ok({ removed: true });
    }
    if (rest === "shares" && method === "POST") {
      const found = this.indexed(body?.connection_id, body?.item_id);
      if (!found) return fail(404, "not_found");
      if (found.personId !== claim.sub) return fail(403, "forbidden");
      const again = [...this.shares.values()].find(
        (s) =>
          !s.removed &&
          s.subjectId === subject.id &&
          s.sharerId === claim.sub &&
          s.connectionId === body.connection_id &&
          s.itemId === body.item_id,
      );
      if (again) return ok(this.shared(again));
      const s: Share = {
        id: `share-${randomUUID()}`,
        subjectId: subject.id,
        orgId: subject.orgId,
        sharerId: claim.sub,
        connectionId: body.connection_id,
        itemId: body.item_id,
        sharedAt: new Date().toISOString(),
        removed: false,
      };
      this.shares.set(s.id, s);
      return ok(this.shared(s));
    }
    return fail(404, "not_found");
  }

  copiesOf(subjectId: string) {
    return [...this.shares.values()].filter(
      (s) => s.subjectId === subjectId && !s.removed,
    );
  }

  private sees(s: Subject, claim: Claim) {
    return s.members.has(claim.sub) && s.orgId === claim.org;
  }

  private plain(s: Subject) {
    return {
      id: s.id,
      org_id: s.orgId,
      owner_id: s.ownerId,
      name: s.name,
      type: s.type,
      archived: s.archived,
      needs_owner: s.ownerId === null,
    };
  }

  private shared(s: Share) {
    const found = this.indexed(s.connectionId, s.itemId);
    const subject = this.subjects.get(s.subjectId);
    return {
      id: s.id,
      person_id: s.sharerId,
      org_id: s.orgId,
      subject_id: s.subjectId,
      shared_by: s.sharerId,
      connection_id: s.connectionId,
      item_id: s.itemId,
      source: found?.source ?? "gmail",
      shared_at: s.sharedAt,
      live_only: false,
      container_ids: [],
      item: found?.item ?? {},
      sharer_left: !subject?.members.has(s.sharerId),
    };
  }

  private removeShare(s: Share) {
    if (s.removed) return;
    s.removed = true;
    this.confirmed.delete(s.id);
    this.queue.add(s.id);
  }

  private deleteSubject(s: Subject) {
    for (const share of this.shares.values())
      if (share.subjectId === s.id) this.removeShare(share);
    this.subjects.delete(s.id);
  }

  private removeMember(s: Subject, person: string) {
    s.members.delete(person);
    if (s.ownerId === person) s.ownerId = null;
    if (s.members.size === 0) this.deleteSubject(s);
  }

  personLeft(person: string) {
    this.leftPeople.add(person);
    for (const s of [...this.subjects.values()])
      if (s.members.has(person)) this.removeMember(s, person);
  }

  // Account erasure: their shares go too.
  personErased(person: string) {
    for (const share of this.shares.values())
      if (share.sharerId === person) this.removeShare(share);
    this.personLeft(person);
  }
}

function ok(body: unknown) {
  return { status: 200, body };
}
function fail(status: number, code: string) {
  return { status, body: { error: { code, message: "made up" } } };
}
