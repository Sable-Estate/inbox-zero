import useSWR from "swr";
import type { GetWorkflowsEnabledResponse } from "@/app/api/user/workflows/enabled/route";

// Workflows show in the menu only while the engine link is on.
export function useWorkflowsEnabled() {
  const { data } = useSWR<GetWorkflowsEnabledResponse>(
    "/api/user/workflows/enabled",
  );
  return data?.enabled === true;
}
