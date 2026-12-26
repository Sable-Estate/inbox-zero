import {
  ProjectsUnreachableError,
  ProjectUnavailableError,
} from "@/utils/projects/access";

export type Outcome<T> =
  | { status: "ok"; data: T }
  | { status: "unavailable" }
  | { status: "unreachable" };

// What a page is told: the data, or one of two plain answers.
export async function outcome<T>(run: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { status: "ok", data: await run() };
  } catch (error) {
    if (error instanceof ProjectUnavailableError)
      return { status: "unavailable" };
    if (error instanceof ProjectsUnreachableError)
      return { status: "unreachable" };
    throw error;
  }
}
