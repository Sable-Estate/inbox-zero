import { atom } from "jotai";
import type { z } from "zod";
import type { addToProjectBody } from "@/utils/actions/projects.validation";

export type AddToProjectTarget = z.infer<typeof addToProjectBody>["target"];

// Set by a menu of a conversation, an email or a file; the dialog that lists
// the projects lives in the app layout so it outlives the menu.
export const addToProjectTargetAtom = atom<AddToProjectTarget | null>(null);
