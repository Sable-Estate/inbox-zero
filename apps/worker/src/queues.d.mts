export type WorkerQueue = {
  name: string;
  concurrency: number;
};

export declare const DEFAULT_QUEUES: WorkerQueue[];
export declare function getWorkerQueues(value?: string): WorkerQueue[];
