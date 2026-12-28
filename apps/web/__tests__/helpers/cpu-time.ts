/** Processor time (user plus system) of this process, in milliseconds. */
export function cpuTimeMs() {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
}
