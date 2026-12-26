import { getClientIp } from "@/utils/rate-limit";

export type RequestDevice = {
  ipAddress: string | null;
  userAgent: string | null;
};

export function getRequestDevice(headers: Headers): RequestDevice {
  const ip = getClientIp(headers);
  return {
    ipAddress: ip === "unknown" ? null : ip,
    userAgent: headers.get("user-agent"),
  };
}

// For sessions made outside the sign-in library's own request, which would
// otherwise store no address or device.
export function toSessionOverride(device: RequestDevice) {
  return {
    ...(device.ipAddress && { ipAddress: device.ipAddress }),
    ...(device.userAgent && { userAgent: device.userAgent }),
  };
}
