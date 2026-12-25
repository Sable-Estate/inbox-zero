import { chatCompletionStream } from "@/utils/llms";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import type { Logger } from "@/utils/logger";
import { saveSummary } from "@/utils/redis/summary";
import { LlmUseCase } from "@/utils/llms/use-cases";

export async function summarise({
  text,
  userEmail,
  userAi,
  logger,
}: {
  text: string;
  userEmail: string;
  userAi: EmailAccountWithAI;
  logger?: Logger;
}) {
  const system = `You are an email assistant. You summarise emails.
  Summarise each email in a short ~5 word sentence.
  If you need to summarise a longer email, you can use bullet points. Each bullet should be ~5 words.`;

  const prompt = `Summarise this:\n${text}`;

  const response = await chatCompletionStream({
    userAi: userAi.user,
    userId: userAi.userId,
    emailAccountId: userAi.id,
    useCase: LlmUseCase.Summarise,
    promptHardening: { trust: "untrusted", level: "compact" },
    messages: [
      {
        role: "system",
        content: system,
      },
      {
        role: "user",
        content: prompt,
      },
    ],
    userEmail,
    usageLabel: "Summarise",
    sensitiveDataPolicy: userAi.sensitiveDataPolicy,
    onEnd: async (result) => {
      if (result.finishReason !== "stop") return;

      await saveSummary({
        emailAccountId: userAi.id,
        text,
        summary: result.text,
        logger,
      });
    },
  });

  return response;
}

// alternative prompt:
// You are an email assistant. You summarise emails.
// Summarise as bullet points.
// Aim for max 5 bullet points. But even one line may be enough to summarise it.
// Keep bullets short. ~5 words per bullet.
// Skip any mention of sponsorships.
