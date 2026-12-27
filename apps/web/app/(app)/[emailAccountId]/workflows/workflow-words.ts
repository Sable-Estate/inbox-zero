import type { I18n, MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type {
  WorkflowStepKind,
  WorkflowTrigger,
} from "@/utils/engine/workflow-types";
import type { RunSummary } from "@/utils/workflows/view";

export const STEP_LABELS: Record<WorkflowStepKind, MessageDescriptor> = {
  find: msg`Find`,
  ask: msg`Ask`,
  draft: msg`Write a text`,
  save_output: msg`Save as output`,
  tag: msg`Tag`,
  move: msg`Move`,
  archive: msg`Archive`,
  delete: msg`Delete`,
  create_event: msg`Add to calendar`,
  notify_me: msg`Tell me`,
  send: msg`Send`,
  reply: msg`Reply`,
  forward: msg`Forward`,
  post: msg`Post`,
  invite: msg`Invite`,
};

// Post and invite can't be done yet: they are shown and kept, not offered.
export const NOT_POSSIBLE_YET: WorkflowStepKind[] = ["post", "invite"];

const RUN_CODE_WORDS: Record<string, MessageDescriptor> = {
  too_late: msg`It was too late`,
  nothing_to_do: msg`There was nothing to do`,
  no_such_tag: msg`The tag doesn't exist any more`,
  no_such_folder: msg`The folder doesn't exist any more`,
  check_calendar: msg`Look in your calendar to see what happened`,
  check_drafts: msg`Look in your drafts to see what happened`,
  not_available_yet: msg`This can't be done yet`,
  choose_mailbox: msg`Choose which mailbox to use`,
  other_mailbox: msg`The mail is in another mailbox`,
  no_sender: msg`There was no sender to answer`,
  automatic_mail: msg`It was an automatic mail, so nobody was answered`,
  answered_already: msg`It was answered already`,
  recipients_changed: msg`The people to send to changed, so nothing was sent`,
  undone: msg`You undid it`,
  not_sent: msg`It wasn't sent`,
  sign_in_needed: msg`Sign in to the mailbox again`,
  check_sent: msg`Not sure if it was sent. Look in Sent.`,
  needs_confirmation: msg`It needs your OK to send`,
  switched_off: msg`It was switched off`,
  mailbox_missing: msg`The mailbox isn't linked any more`,
  send_interrupted: msg`Not sure if it was sent. Look in Sent.`,
  not_reached: msg`It was not reached`,
  gave_up: msg`It was tried several times and given up`,
  daily_limit: msg`The limit for today was reached`,
  no_ai_access: msg`There is no AI access`,
  draft_exists: msg`There is a draft for it already`,
};

const UNKNOWN_PROBLEM = msg`This step didn't work`;
const NOT_SURE_SENT = msg`Not sure if it was sent. Look in Sent.`;

export function runCodeWords(i18n: I18n, code: string | null | undefined) {
  return i18n._((code && RUN_CODE_WORDS[code]) || UNKNOWN_PROBLEM);
}

export function stepStateWords(
  i18n: I18n,
  step: { status: string; code: string | null; found?: number | null },
) {
  if (step.code === "undone") return i18n._(msg`Undone`);
  switch (step.status) {
    case "undone":
      return i18n._(msg`Undone`);
    case "done":
      if (step.found === null || step.found === undefined)
        return i18n._(msg`Done`);
      return step.found === 0
        ? i18n._(msg`Found nothing`)
        : i18n._(msg`Found ${step.found}`);
    case "pending":
      return i18n._(msg`Waiting`);
    case "claimed":
      return i18n._(msg`Running`);
    case "skipped":
      return step.code ? runCodeWords(i18n, step.code) : i18n._(msg`Skipped`);
    case "uncertain":
      return i18n._(NOT_SURE_SENT);
    default:
      return runCodeWords(i18n, step.code);
  }
}

// What became of a run, without the time.
export function runStatusWords(i18n: I18n, summary: RunSummary | null) {
  if (!summary || summary.state === "none") return i18n._(msg`Not run yet`);
  if (summary.state === "running") return i18n._(msg`Running`);
  if (summary.state === "done") return i18n._(msg`Done`);
  if (summary.state === "needs_ok") return i18n._(msg`Needs your OK`);
  if (summary.state === "nothing") return i18n._(msg`Nothing to do`);
  return summary.uncertain
    ? i18n._(NOT_SURE_SENT)
    : runCodeWords(i18n, summary.code);
}

export function runSummaryWords(i18n: I18n, summary: RunSummary | null) {
  const what = runStatusWords(i18n, summary);
  return summary?.state === "problem"
    ? `${what} · ${formatTime(i18n, summary.at)}`
    : what;
}

export function triggerWords(i18n: I18n, trigger: WorkflowTrigger) {
  if (trigger.type === "hand") return i18n._(msg`By hand`);
  if (trigger.type === "new_item")
    return i18n._(msg`When something new arrives`);
  const days = weekdayList(i18n, trigger.days);
  return i18n._(msg`Every ${days} at ${trigger.time}`);
}

export function weekdayName(i18n: I18n, day: number, width: "long" | "short") {
  // 2023-01-01 was a Sunday, so day 0 is Sunday.
  return new Intl.DateTimeFormat(i18n.locale, {
    weekday: width,
    timeZone: "UTC",
  }).format(new Date(Date.UTC(2023, 0, 1 + day)));
}

export function formatTime(i18n: I18n, iso: string | Date) {
  return new Intl.DateTimeFormat(i18n.locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));
}

function weekdayList(i18n: I18n, days: number[]) {
  const names = [...days]
    .sort((a, b) => a - b)
    .map((day) => weekdayName(i18n, day, "long"));
  if (names.length === 7) return i18n._(msg`day`);
  return new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(
    names,
  );
}
