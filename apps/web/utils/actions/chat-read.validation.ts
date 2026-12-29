import { z } from "zod";
import { ChatReadProvider } from "@/generated/prisma/enums";

export const chatReadProviderBody = z.object({
  provider: z.nativeEnum(ChatReadProvider),
});
