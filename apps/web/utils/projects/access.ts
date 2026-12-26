import prisma from "@/utils/prisma";
import { EngineHttpError } from "@/utils/engine/client";
import { getEngineConfig } from "@/utils/engine/config";
import { ensurePerson, PERSON_ORG_SQL } from "@/utils/engine/identity";
import type { EngineClaimSubject } from "@/utils/engine/claim";

export type ProjectPerson = {
  personId: string;
  orgId: string;
  userId: string;
  claim: EngineClaimSubject;
};

// One identical answer for an unknown project, a project the person does not
// belong to and an item that is not theirs to see.
export class ProjectUnavailableError extends Error {
  constructor() {
    super("This page isn't available");
    this.name = "ProjectUnavailableError";
  }
}

export class ProjectsUnreachableError extends Error {
  constructor() {
    super("Projects can't be reached right now");
    this.name = "ProjectsUnreachableError";
  }
}

// The engine refused a change for a reason the person can be told.
export class ProjectRefusedError extends Error {
  readonly code: string;
  constructor(code: string, message = "The change was not accepted") {
    super(message);
    this.name = "ProjectRefusedError";
    this.code = code;
  }
}

// Projects exist only with the engine on and for a person who belongs to an
// organization. Asks nothing of the engine.
export async function getProjectPerson(
  userId: string,
): Promise<ProjectPerson | null> {
  if (!getEngineConfig()) return null;
  const [org] = await prisma.$queryRaw<{ org_id: string }[]>`
    SELECT org_id FROM (${PERSON_ORG_SQL}) o WHERE user_id = ${userId}`;
  if (!org) return null;
  const person = await ensurePerson(userId, new Date());
  if (person.orgId !== org.org_id) return null;
  return {
    personId: person.id,
    orgId: person.orgId,
    userId,
    claim: { personId: person.id, orgId: person.orgId },
  };
}

export async function requireProjectPerson(userId: string) {
  const person = await getProjectPerson(userId);
  if (!person) throw new ProjectUnavailableError();
  return person;
}

// Turns what the engine answered into the two answers a person ever sees.
export async function viaEngine<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof EngineHttpError)) throw error;
    if (error.status === 404 || error.status === 403)
      throw new ProjectUnavailableError();
    if (error.status === 0 || error.status >= 500 || error.status === 401)
      throw new ProjectsUnreachableError();
    throw new ProjectRefusedError(error.code);
  }
}
