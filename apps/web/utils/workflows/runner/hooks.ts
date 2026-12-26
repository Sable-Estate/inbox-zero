export type RunnerPoint =
  | "own_row"
  | "start"
  | "letter_saved"
  | "claim"
  | "hold"
  | "release"
  | "report";

// Called after each point where a process could stop. Does nothing here; the
// crash tests replace it to throw at a chosen point and then go on.
export const runnerHooks: {
  after: (point: RunnerPoint) => void | Promise<void>;
} = {
  after: () => undefined,
};
