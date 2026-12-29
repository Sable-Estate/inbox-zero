import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { MessageDescriptor } from "@lingui/core";
import { getActionErrorMessage } from "@/utils/error";
import {
  MAILBOX_BUSY,
  NOT_ACCEPTED,
  NOT_SUPPORTED,
  OTHER_ORGANIZATION,
  PROJECT_UNAVAILABLE,
  PROJECTS_UNREACHABLE,
  SHARE_STANDING,
} from "@/utils/projects/messages";

const TRANSLATED = new Map<string, MessageDescriptor>([
  [PROJECT_UNAVAILABLE, msg`This page isn't available`],
  [PROJECTS_UNREACHABLE, msg`Projects can't be reached right now`],
  [OTHER_ORGANIZATION, msg`Only colleagues of this organization can be added.`],
  [NOT_SUPPORTED, msg`This can't be added to a project.`],
  [NOT_ACCEPTED, msg`The change was not accepted.`],
  [
    SHARE_STANDING,
    msg`It can't be added again yet: the earlier copy is still being taken back.`,
  ],
  [MAILBOX_BUSY, msg`Your mailbox is busy. Try again in a moment.`],
]);

// The words of a failed action in the person's language; a text this page does
// not know is shown as it is.
export function useProjectError() {
  const { i18n } = useLingui();
  return (error: Parameters<typeof getActionErrorMessage>[0]) => {
    const text = getActionErrorMessage(error);
    const known = TRANSLATED.get(text);
    return known ? i18n._(known) : text;
  };
}
