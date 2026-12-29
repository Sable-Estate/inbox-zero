import { z } from "zod";

export const updateRavenDrivePreferenceBody = z.object({
  enabled: z.boolean(),
});
