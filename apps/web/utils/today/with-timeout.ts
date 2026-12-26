export const READ_TIMEOUT_MS = 8000;

export class ReadTimeoutError extends Error {
  constructor() {
    super("The read took too long");
  }
}

/** The read itself cannot be called off; the page just stops waiting for it. */
export function withTimeout<T>(
  work: Promise<T>,
  ms = READ_TIMEOUT_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new ReadTimeoutError()), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}
