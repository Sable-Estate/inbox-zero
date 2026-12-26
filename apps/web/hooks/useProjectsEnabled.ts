import useSWR from "swr";
import type { GetProjectsEnabledResponse } from "@/app/api/user/projects/enabled/route";

// The server decides: engine on and the person belongs to an organization.
export function useProjectsEnabled() {
  return useProjectsAvailability().enabled;
}

export function useProjectsAvailability() {
  const { data } = useSWR<GetProjectsEnabledResponse>(
    "/api/user/projects/enabled",
    { revalidateOnFocus: false },
  );
  return { enabled: data?.enabled === true, sources: data?.sources ?? [] };
}
