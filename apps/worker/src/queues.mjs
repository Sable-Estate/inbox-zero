const DEFAULT_CONCURRENCY = 1;

export const DEFAULT_QUEUES = [
  { name: "automation-jobs", concurrency: 3 },
  { name: "digest-item-summarize", concurrency: 3 },
  { name: "email-summary-all", concurrency: 3 },
  { name: "email-digest-all", concurrency: 3 },
  { name: "email-inbox-health-all", concurrency: 3 },
  { name: "draft-cleanup", concurrency: 3 },
  { name: "meeting-recorder-transcript", concurrency: 3 },
  { name: "meeting-recorder-process", concurrency: 3 },
  { name: "bulk-inbox-action-process", concurrency: 3 },
  { name: "stripe-invoice-email", concurrency: 3 },
];

export function getWorkerQueues(value) {
  if (!value) return DEFAULT_QUEUES;

  return value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => {
      const [name, concurrencyValue] = entry
        .split(":")
        .map((part) => part.trim());
      const concurrency = Number.parseInt(
        concurrencyValue || String(DEFAULT_CONCURRENCY),
        10,
      );

      return {
        name,
        concurrency:
          Number.isFinite(concurrency) && concurrency > 0
            ? concurrency
            : DEFAULT_CONCURRENCY,
      };
    });
}
