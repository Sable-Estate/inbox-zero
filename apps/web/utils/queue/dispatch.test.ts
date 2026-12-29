import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestLogger } from "@/__tests__/helpers";

const mockSend = vi.fn();
const mockPublishToQstashQueue = vi.fn();
const mockPublishToInternalApiInBackground = vi.fn();
const mockEnqueueBullmqHttpJob = vi.fn();
const mockIsVercelQueueDispatchEnabled = vi.fn();

async function loadDispatchModule({
  queueBackend,
  qstashToken,
  redisUrl,
  workerQueues,
}: {
  queueBackend?: "bullmq" | "internal" | "qstash";
  qstashToken?: string;
  redisUrl?: string;
  workerQueues?: string;
}) {
  vi.resetModules();
  vi.clearAllMocks();

  vi.doMock("@vercel/queue", () => ({
    send: mockSend,
  }));

  vi.doMock("@/env", () => ({
    env: {
      QUEUE_BACKEND: queueBackend,
      QSTASH_TOKEN: qstashToken,
      REDIS_URL: redisUrl,
      WORKER_QUEUES: workerQueues,
    },
  }));

  vi.doMock("@/utils/upstash", () => ({
    publishToInternalApiInBackground: mockPublishToInternalApiInBackground,
    publishToQstashQueue: mockPublishToQstashQueue,
  }));

  vi.doMock("@/utils/queue/bullmq", () => ({
    enqueueBullmqHttpJob: mockEnqueueBullmqHttpJob,
  }));

  vi.doMock("@/utils/queue/vercel", () => ({
    isVercelQueueDispatchEnabled: mockIsVercelQueueDispatchEnabled,
  }));

  return import("./dispatch");
}

describe("enqueueBackgroundJob", () => {
  beforeEach(() => {
    mockPublishToInternalApiInBackground.mockReset();
    mockIsVercelQueueDispatchEnabled.mockReturnValue(false);
  });

  it("uses BullMQ when configured", async () => {
    const { enqueueBackgroundJob } = await loadDispatchModule({
      queueBackend: "bullmq",
      redisUrl: "redis://localhost:6379",
    });

    const result = await enqueueBackgroundJob({
      topic: "topic",
      body: { id: "job-1" },
      qstash: {
        queueName: "automation-jobs",
        parallelism: 3,
        path: "/api/automation-jobs/execute",
      },
      logger: createTestLogger(),
    });

    expect(result).toBe("bullmq");
    expect(mockEnqueueBullmqHttpJob).toHaveBeenCalledWith({
      queueName: "automation-jobs",
      path: "/api/automation-jobs/execute",
      body: { id: "job-1" },
      headers: undefined,
    });
    expect(mockPublishToQstashQueue).not.toHaveBeenCalled();
  });

  it("accepts a queue named only in WORKER_QUEUES", async () => {
    const { enqueueBackgroundJob } = await loadDispatchModule({
      queueBackend: "bullmq",
      redisUrl: "redis://localhost:6379",
      workerQueues: "custom-queue:2",
    });

    await expect(
      enqueueBackgroundJob({
        topic: "topic",
        body: { id: "job-custom" },
        qstash: {
          queueName: "custom-queue",
          parallelism: 2,
          path: "/api/custom-queue",
        },
        logger: createTestLogger(),
      }),
    ).resolves.toBe("bullmq");
  });

  it("refuses a queue no worker runs", async () => {
    const { enqueueBackgroundJob } = await loadDispatchModule({
      queueBackend: "bullmq",
      redisUrl: "redis://localhost:6379",
      workerQueues: "custom-queue:2",
    });

    await expect(
      enqueueBackgroundJob({
        topic: "topic",
        body: { id: "job-unknown" },
        qstash: {
          queueName: "unknown-queue",
          parallelism: 1,
          path: "/api/unknown-queue",
        },
        logger: createTestLogger(),
      }),
    ).rejects.toThrow("No worker is configured for queue unknown-queue");
    expect(mockEnqueueBullmqHttpJob).not.toHaveBeenCalled();
  });

  it("falls back to QStash when BullMQ is selected without Redis", async () => {
    const { enqueueBackgroundJob } = await loadDispatchModule({
      queueBackend: "bullmq",
      qstashToken: "qstash-token",
      redisUrl: undefined,
    });

    mockPublishToQstashQueue.mockResolvedValue(undefined);

    const result = await enqueueBackgroundJob({
      topic: "topic",
      body: { id: "job-2" },
      qstash: {
        queueName: "automation-jobs",
        parallelism: 3,
        path: "/api/automation-jobs/execute",
      },
      logger: createTestLogger(),
    });

    expect(result).toBe("qstash");
    expect(mockPublishToQstashQueue).toHaveBeenCalled();
  });

  it("keeps the existing QStash path when configured", async () => {
    const { enqueueBackgroundJob } = await loadDispatchModule({
      queueBackend: "qstash",
      qstashToken: "qstash-token",
    });

    mockPublishToQstashQueue.mockResolvedValue(undefined);

    const result = await enqueueBackgroundJob({
      topic: "topic",
      body: { id: "job-3" },
      qstash: {
        queueName: "email-digest-all",
        parallelism: 3,
        path: "/api/resend/digest",
        deduplicationId: "digest-account-1-2026-06-16",
      },
      logger: createTestLogger(),
    });

    expect(result).toBe("qstash");
    expect(mockPublishToQstashQueue).toHaveBeenCalledWith({
      queueName: "email-digest-all",
      parallelism: 3,
      path: "/api/resend/digest",
      body: { id: "job-3" },
      headers: undefined,
      deduplicationId: "digest-account-1-2026-06-16",
    });
    expect(mockEnqueueBullmqHttpJob).not.toHaveBeenCalled();
  });

  it("honors the internal backend even when QStash is configured", async () => {
    const { enqueueBackgroundJob } = await loadDispatchModule({
      queueBackend: "internal",
      qstashToken: "qstash-token",
    });

    mockPublishToInternalApiInBackground.mockResolvedValue(undefined);

    const result = await enqueueBackgroundJob({
      topic: "topic",
      body: { id: "job-4" },
      qstash: {
        queueName: "email-digest-all",
        parallelism: 3,
        path: "/api/resend/digest",
      },
      logger: createTestLogger(),
    });

    expect(result).toBe("internal-fallback");
    expect(mockPublishToInternalApiInBackground).toHaveBeenCalledWith({
      path: "/api/resend/digest",
      body: { id: "job-4" },
      headers: undefined,
    });
    expect(mockPublishToQstashQueue).not.toHaveBeenCalled();
  });
});
