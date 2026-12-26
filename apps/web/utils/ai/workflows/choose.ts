import { z } from "zod";
import { createGenerateObject } from "@/utils/llms";
import type { EmailAccountWithAI } from "@/utils/llms/types";
import { getModelForUseCase, LlmUseCase } from "@/utils/llms/use-cases";

// Choosing sees only the instruction written by the person and the person's own
// names. No text of any mail, file or chat can reach these calls, so none can
// steer what is searched, tagged or moved.

const searchSchema = z.object({
  words: z.array(z.string().max(100)).max(10).default([]),
  people: z.array(z.string().max(200)).max(10).default([]),
  senderOfTrigger: z.boolean().default(false),
  daysBack: z.number().int().min(1).max(365).nullable().default(null),
});
export type SearchChoice = z.infer<typeof searchSchema>;

export const CHOOSE_SYSTEM =
  "You turn one instruction, written by the account owner, into search settings or a pick from a fixed list. You only see the instruction and the list. Answer with the requested fields only. Never invent names that are not in the list.";

export function buildSearchPrompt(instruction: string) {
  return `Instruction:
<instruction>
${instruction}
</instruction>

Fill in: words that must appear in the title (lowercase, no filler), people to look for (names or addresses written in the instruction), senderOfTrigger true only if the instruction means "from the sender of the item that started this", and daysBack if a time span is named.`;
}

export function buildPickPrompt({
  instruction,
  kind,
  names,
}: {
  instruction: string;
  kind: "tag" | "folder";
  names: string[];
}) {
  return `Instruction:
<instruction>
${instruction}
</instruction>

The person's own ${kind}s, one per line:
<names>
${names.join("\n")}
</names>

Pick the one ${kind} the instruction names or means. If none fits, answer null.`;
}

export async function chooseSearch({
  emailAccount,
  instruction,
}: {
  emailAccount: EmailAccountWithAI;
  instruction: string;
}): Promise<SearchChoice> {
  const result = await generate(emailAccount, "Workflow search", {
    prompt: buildSearchPrompt(instruction),
    schema: searchSchema,
  });
  return searchSchema.parse(result);
}

export async function chooseName({
  emailAccount,
  instruction,
  kind,
  names,
}: {
  emailAccount: EmailAccountWithAI;
  instruction: string;
  kind: "tag" | "folder";
  names: string[];
}): Promise<string | null> {
  if (!names.length) return null;
  const schema = z.object({ name: z.string().nullable() });
  const result = await generate(emailAccount, `Workflow ${kind}`, {
    prompt: buildPickPrompt({ instruction, kind, names }),
    schema,
  });
  const { name } = schema.parse(result);
  // The answer must be one of the given names.
  return name !== null && names.includes(name) ? name : null;
}

async function generate<T extends z.ZodType>(
  emailAccount: EmailAccountWithAI,
  label: string,
  { prompt, schema }: { prompt: string; schema: T },
): Promise<unknown> {
  const modelOptions = getModelForUseCase(
    emailAccount.user,
    LlmUseCase.WorkflowChoose,
  );
  const generateObject = createGenerateObject({
    emailAccount,
    label,
    modelOptions,
    promptHardening: { trust: "untrusted", level: "full" },
  });
  const result = await generateObject({
    ...modelOptions,
    instructions: CHOOSE_SYSTEM,
    prompt,
    schema,
  });
  return result.object;
}
