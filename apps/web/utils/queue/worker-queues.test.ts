import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_QUEUES } from "../../../worker/src/queues.mjs";

describe("worker queue coverage", () => {
  it("includes every literal producer queue name in the worker defaults", () => {
    const producers = sourceFiles(path.resolve(import.meta.dirname, "../.."))
      .filter((file) => !file.endsWith(".test.ts"))
      .flatMap((file) => {
        const source = readFileSync(file, "utf8");
        return [
          ...source.matchAll(/queueName:\s*(?:"([^"]+)"|([A-Z_]+))/g),
        ].map((match) => ({
          file,
          name:
            match[1] ??
            new RegExp(`const ${match[2]} = "([^"]+)"`).exec(source)?.[1],
        }));
      });
    const workerQueues = new Set(DEFAULT_QUEUES.map(({ name }) => name));

    expect(producers.filter(({ name }) => !workerQueues.has(name))).toEqual([]);
  });
});

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(file);
    return file.endsWith(".ts") ? [file] : [];
  });
}
