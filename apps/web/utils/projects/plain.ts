import { SafeError } from "@/utils/error";
import {
  NOT_ACCEPTED,
  NOT_SUPPORTED,
  OTHER_ORGANIZATION,
  PROJECT_UNAVAILABLE,
  PROJECTS_UNREACHABLE,
} from "@/utils/projects/messages";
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
      throw new SafeError(PROJECT_UNAVAILABLE);
    if (error instanceof ProjectsUnreachableError)
      throw new SafeError(PROJECTS_UNREACHABLE);
    if (error instanceof ProjectRefusedError)
      throw new SafeError(refusalText(error));
    throw error;
  }
}

function refusalText(error: ProjectRefusedError) {
  if (error.code === "other_organization") return OTHER_ORGANIZATION;
  if (error.code === "not_supported") return NOT_SUPPORTED;
  if (error.code === "mailbox_busy" || error.code === "share_standing")
    return error.message;
  return NOT_ACCEPTED;
}
