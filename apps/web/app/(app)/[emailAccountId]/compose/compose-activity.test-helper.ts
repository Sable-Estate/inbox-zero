import type {
  ComposeActivity,
  ComposeActivityController,
} from "./compose-activity";

/** A controller without React, for tests that build the draft by hand. */
export function createTestActivity(): ComposeActivityController {
  const idle: ComposeActivity = { status: "idle" };
  const controller: ComposeActivityController = {
    activity: idle,
    activityRef: { current: idle },
    enter: (kind) => {
      if (controller.activityRef.current.status !== "idle") return;
      const entered: ComposeActivity = { status: kind };
      controller.activityRef.current = entered;
      return () => {
        if (controller.activityRef.current === entered)
          controller.activityRef.current = idle;
      };
    },
  };
  return controller;
}
