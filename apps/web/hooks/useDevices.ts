import useSWR from "swr";
import type { DevicesResponse } from "@/app/api/user/devices/route";

export function useDevices() {
  return useSWR<DevicesResponse>("/api/user/devices");
}
