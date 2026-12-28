import { refIdSchema } from "./contract";

// Reads a typed id for the tool and, later, search: any letter case,
// I and L read as 1, O read as 0. U stays invalid.
export function readRefId(input: string): string | null {
  const normalized = input
    .trim()
    .toUpperCase()
    .replaceAll("I", "1")
    .replaceAll("L", "1")
    .replaceAll("O", "0");
  const parsed = refIdSchema.safeParse(normalized);
  return parsed.success ? parsed.data : null;
}
