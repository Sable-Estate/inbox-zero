import useSWR from "swr";
import type { GetPeopleEnabledResponse } from "@/app/api/user/people/enabled/route";

// The server decides: engine on and the person known to it.
export function usePeopleEnabled() {
  const { data } = useSWR<GetPeopleEnabledResponse>(
    "/api/user/people/enabled",
    { revalidateOnFocus: false },
  );
  return data?.enabled === true;
}
