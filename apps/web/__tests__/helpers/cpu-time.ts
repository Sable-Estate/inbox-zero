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
  const repeats = works.map((work) => {
    work();
    let repeat = 1;
    while (repeat < 4096 && sample(work, repeat) < MIN_SAMPLE_MS) repeat *= 2;
    return repeat;
  });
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

const ROUNDS = 5;
const MIN_SAMPLE_MS = 10;

function sample(work: () => unknown, repeat: number) {
  const start = cpuTimeMs();
  for (let index = 0; index < repeat; index++) work();
  return cpuTimeMs() - start;
}
