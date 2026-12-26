import { SIGNED_OUT_ELSEWHERE_HEADER } from "@/utils/http-headers";
import { redirectToSafeUrl } from "@/utils/redirect";

// A refused request from a device that was signed out from the Devices page:
// go to /logout so the local copy of the mail is wiped too.
export function handleSignedOutElsewhere(response: Response) {
  // The mail engine runs in a worker, which cannot navigate; the marker cookie
  // set by the refused response still sends the next page load to /logout.
  if (typeof window === "undefined") return false;
  if (response.status !== 401) return false;
  if (!response.headers.has(SIGNED_OUT_ELSEWHERE_HEADER)) return false;
  redirectToSafeUrl("/logout");
  return true;
}
