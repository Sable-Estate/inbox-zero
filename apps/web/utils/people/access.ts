import { EngineHttpError } from "@/utils/engine/client";
import type { EngineClaimSubject } from "@/utils/engine/claim";
import { engineSubjectOfUser } from "@/utils/engine/contacts";
import {
  ProjectsUnreachableError,
  ProjectUnavailableError,
} from "@/utils/projects/access";
import { type Outcome, outcome } from "@/utils/projects/outcome";

// An unknown contact, another person's contact and a person the engine does not
// know are one answer. The pages say the same plain things as the project pages.
export type PeopleOutcome<T> = Outcome<T> | { status: "restart" };

class CursorExpiredError extends Error {}

export async function peopleOutcome<T>(
  run: () => Promise<T>,
): Promise<PeopleOutcome<T>> {
  try {
    return await outcome(run);
  } catch (error) {
    if (error instanceof CursorExpiredError) return { status: "restart" };
    throw error;
  }
}

// Always found from the session, never from an id the browser sends.
export async function requireSubject(
  userId: string,
): Promise<EngineClaimSubject> {
  const subject = await engineSubjectOfUser(userId);
  if (!subject) throw new ProjectUnavailableError();
  return subject;
}

// Turns what the engine answered into the answers a person ever sees.
export async function viaPeople<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof EngineHttpError)) throw error;
    if (error.code === "invalid_cursor") throw new CursorExpiredError();
    if (error.status === 404 || error.status === 403)
      throw new ProjectUnavailableError();
    if (error.status === 0 || error.status >= 500 || error.status === 401)
      throw new ProjectsUnreachableError();
    // Anything else is a request we made wrongly: no plain words for it.
    throw new ProjectsUnreachableError();
  }
}
