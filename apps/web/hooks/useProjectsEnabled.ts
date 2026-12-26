import useSWR from "swr";
import type { GetProjectsEnabledResponse } from "@/app/api/user/projects/enabled/route";

// The server decides: engine on and the person belongs to an organization.
export function useProjectsEnabled() {
  const { data } = useSWR<GetProjectsEnabledResponse>(
    "/api/user/projects/enabled",
    { revalidateOnFocus: false },
  );
  return data?.enabled === true;
}
