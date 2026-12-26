import { z } from "zod";

export const signOutDeviceBody = z.object({ sessionId: z.string().min(1) });
