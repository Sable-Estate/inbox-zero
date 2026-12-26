import { SafeError } from "@/utils/error";
import {
  ProjectRefusedError,
  ProjectsUnreachableError,
  ProjectUnavailableError,
} from "@/utils/projects/access";

// The answers a person can be given, as plain words.
export async function plain<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof ProjectUnavailableError)
      throw new SafeError("This page isn't available");
    if (error instanceof ProjectsUnreachableError)
      throw new SafeError("Projects can't be reached right now");
    if (error instanceof ProjectRefusedError)
      throw new SafeError(refusalText(error));
    throw error;
  }
}

function refusalText(error: ProjectRefusedError) {
  if (error.code === "other_organization")
    return "Only colleagues of this organization can be added.";
  if (error.code === "not_supported")
    return "This can't be added to a project.";
  if (error.code === "mailbox_busy" || error.code === "share_standing")
    return error.message;
  return "The change was not accepted.";
}
