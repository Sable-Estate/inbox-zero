import { type RefObject, useCallback, useRef, useState } from "react";

export type ComposeActivityKind = "changing-sender" | "sending";

export type ComposeActivity =
  | { status: "idle" }
  | { status: ComposeActivityKind };

export type ComposeActivityController = {
  activity: ComposeActivity;
  /** Read at the moment of a press, before React has re-rendered. */
  activityRef: RefObject<ComposeActivity>;
  /**
   * Starts an activity when the form is idle and returns the function that
   * ends it, or returns `undefined` when something else is already running.
   */
  enter: (kind: ComposeActivityKind) => (() => void) | undefined;
};

const IDLE: ComposeActivity = { status: "idle" };

/**
 * The one state of a compose form that says what it is busy with. A change of
 * sender and a send are exclusive, and attaching, discarding and popping out
 * wait for both.
 */
export function useComposeActivity(): ComposeActivityController {
  const activityRef = useRef<ComposeActivity>(IDLE);
  const [activity, setActivity] = useState<ComposeActivity>(IDLE);
  const transition = useCallback((next: ComposeActivity) => {
    activityRef.current = next;
    setActivity(next);
  }, []);
  const enter = useCallback(
    (kind: ComposeActivityKind) => {
      if (activityRef.current.status !== "idle") return;
      const entered: ComposeActivity = { status: kind };
      transition(entered);
      return () => {
        if (activityRef.current === entered) transition(IDLE);
      };
    },
    [transition],
  );
  return { activity, activityRef, enter };
}
