import type { ComponentType } from "react";
import type { ViewerPlace } from "../contract";
import type { Key } from "../i18n";
import { emails } from "./emails/view";
import { files } from "./files/view";
import { messages } from "./messages/view";
import { projects } from "./projects/view";
import { today } from "./today/view";

export type ViewDef = {
  id: ViewerPlace;
  label: Key;
  icon: string;
  /** The card shown in a conversation. */
  Inline: ComponentType;
  /** The complete place. */
  Full: ComponentType;
};

// One line per place: a later place is a new folder here and one new line.
export const views: ViewDef[] = [today, emails, files, messages, projects];

export function viewOf(place: ViewerPlace) {
  return views.find((view) => view.id === place) ?? views[0];
}
