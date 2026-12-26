import { SIGNED_OUT_ELSEWHERE_HEADER } from "@/utils/config";
import { redirectToSafeUrl } from "@/utils/redirect";

// A refused request from a device that was signed out from the Devices page:
// go to /logout so the local copy of the mail is wiped too.
export function handleSignedOutElsewhere(response: Response) {
  if (response.status !== 401) return false;
  if (!response.headers.has(SIGNED_OUT_ELSEWHERE_HEADER)) return false;
  redirectToSafeUrl("/logout");
  return true;
}
