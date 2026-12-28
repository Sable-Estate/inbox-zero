import { expect } from "vitest";

/** Processor time (user plus system) of this process, in milliseconds. */
export function cpuTimeMs() {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}

/**
 * The processor time of one call of each piece of work, best of several
 * rounds. The pieces take turns, so whatever else the machine does falls on
 * each of them alike, and each is repeated until a sample is long enough to
 * measure.
 */
export function fastestCpuTimesMs(works: (() => unknown)[]) {
  const repeats = works.map(repeatsForSample);
  const best = works.map(() => Number.POSITIVE_INFINITY);
  for (let round = 0; round < ROUNDS; round++) {
    works.forEach((work, index) => {
      best[index] = Math.min(
        best[index],
        sample(work, repeats[index]) / repeats[index],
      );
    });
  }
  return best;
}

/**
 * Expects work to grow linearly with its input. `prepare(scale)` builds the
 * input at 1 and at `factor` times the base size and returns the work on it;
 * building is not measured. The processor time of the large work over the
 * small one is about `factor` when the work is linear and `factor` squared
 * when it is quadratic, so the bound of three times `factor` lets a sound
 * implementation pass on a busy machine while a quadratic one cannot. A pair
 * of measurements is repeated up to five times and the first one under the
 * bound passes, so one disturbed pair does not fail the test.
 */
export function expectLinearGrowth(
  prepare: (scale: number) => () => unknown,
  factor = 16,
) {
  const small = prepare(1);
  const large = prepare(factor);
  const bound = 3 * factor;
  const ratios: number[] = [];
  const largeRepeat = repeatsForSample(large);
  const smallRepeat = repeatsForSample(small);
  for (let pair = 0; pair < GROWTH_PAIRS; pair++) {
    const largeTime = fastestSample(large, largeRepeat);
    const smallTime = fastestSample(small, smallRepeat);
    const ratio = largeTime / Math.max(smallTime, Number.EPSILON);
    ratios.push(Math.round(ratio * 10) / 10);
    if (ratio < bound) return;
  }
  expect.fail(
    `${factor} times the input took ${ratios.join(", ")} times as long; the bound is ${bound}`,
  );
}

const ROUNDS = 5;
const GROWTH_PAIRS = 5;
const SAMPLES_PER_PAIR = 3;
const MIN_SAMPLE_MS = 10;

function repeatsForSample(work: () => unknown) {
  work();
  let repeat = 1;
  while (repeat < 4096 && sample(work, repeat) < MIN_SAMPLE_MS) repeat *= 2;
  return repeat;
}

function fastestSample(work: () => unknown, repeat: number) {
  let best = Number.POSITIVE_INFINITY;
  for (let round = 0; round < SAMPLES_PER_PAIR; round++)
    best = Math.min(best, sample(work, repeat) / repeat);
  return best;
}

function sample(work: () => unknown, repeat: number) {
  const start = cpuTimeMs();
  for (let index = 0; index < repeat; index++) work();
  return cpuTimeMs() - start;
}
