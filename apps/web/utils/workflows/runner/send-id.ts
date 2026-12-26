import { createHash } from "node:crypto";

// A valid v4-shaped UUID made from the run and the step: the same on every
// repeat, so it can be the claim id and the key the letter is sent under.
export function sendIdFor(runId: string, stepId: string) {
  const hex = createHash("sha256")
    .update(`${runId}\u0000${stepId}`)
    .digest("hex");
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
