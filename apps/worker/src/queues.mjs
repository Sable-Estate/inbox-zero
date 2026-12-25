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
