import { TZDate } from "@date-fns/tz";
import { isStaleAutomationJobRun } from "@/utils/automation-jobs/stale";
import type { WorkflowTrigger } from "@/utils/engine/workflow-types";

type ScheduleTrigger = Extract<WorkflowTrigger, { type: "schedule" }>;

const DAY_MS = 24 * 60 * 60 * 1000;

export type DueTime = { runKey: string; at: Date; tooLate: boolean };

// The newest chosen time that lies after `checkedAt` and not after `now`.
// Days count from 0 = Sunday, as in JavaScript.
// `since` is when the workflow was first seen ready: a time before it never runs.
export function findDueTime({
  trigger,
  checkedAt: lastChecked,
  since,
  now,
}: {
  trigger: ScheduleTrigger;
  checkedAt: Date;
  since?: Date;
  now: Date;
}): DueTime | null {
  const checkedAt =
    since && since.getTime() > lastChecked.getTime() ? since : lastChecked;
  const minutes = parseTime(trigger.time);
  if (minutes === null || !isZone(trigger.time_zone)) return null;
  const zone = trigger.time_zone;

  const last = localDate(now, zone);
  const first = localDate(checkedAt, zone);
  // Local dates are walked as plain calendar days, newest first.
  // A week back reaches every chosen weekday, so a long gap stays cheap.
  const span = Math.min(
    Math.round((last.getTime() - first.getTime()) / DAY_MS),
    7,
  );
  for (let back = 0; back <= span + 1; back++) {
    const day = new Date(last.getTime() - back * DAY_MS);
    if (!trigger.days.includes(day.getUTCDay())) continue;
    const at = instantOf(day, minutes, zone);
    if (at.getTime() > now.getTime()) continue;
    if (at.getTime() <= checkedAt.getTime()) return null;
    const date = day.toISOString().slice(0, 10);
    return {
      runKey: `schedule:${date}T${trigger.time}`,
      at,
      tooLate: isStaleAutomationJobRun({ scheduledFor: at, now }),
    };
  }
  return null;
}

// The first minute of that day whose local time is at or after the wanted one:
// a time inside a gap becomes the first minute after it, and a time that
// comes twice counts at its first pass.
function instantOf(day: Date, minutes: number, zone: string) {
  const start = new TZDate(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    0,
    0,
    0,
    0,
    zone,
  );
  let t = start.getTime();
  for (let i = 0; i < 26 * 60; i++, t += 60_000) {
    const local = new TZDate(t, zone);
    if (local.getDate() !== day.getUTCDate()) break;
    if (local.getHours() * 60 + local.getMinutes() >= minutes) {
      return new Date(t);
    }
  }
  return new Date(t);
}

function localDate(date: Date, zone: string) {
  const local = new TZDate(date, zone);
  return new Date(
    Date.UTC(local.getFullYear(), local.getMonth(), local.getDate()),
  );
}

function parseTime(time: string) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(time);
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function isZone(zone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
