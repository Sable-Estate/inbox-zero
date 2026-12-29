import path from "node:path";
import vm from "node:vm";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const WEB_ROOT = path.resolve(import.meta.dirname, "../..");

describe("mail engine worker bundle", () => {
  it("loads in a browser worker where process.env does not exist", async () => {
    const result = await build({
      entryPoints: [path.join(import.meta.dirname, "engine-worker.ts")],
      tsconfig: path.join(WEB_ROOT, "tsconfig.json"),
      bundle: true,
      write: false,
      platform: "browser",
      format: "iife",
      logLevel: "silent",
    });

    const workerScope: Record<string, unknown> = {
      postMessage: () => undefined,
    };
    const sandbox = vm.createContext({
      self: workerScope,
      console,
      TextEncoder,
      TextDecoder,
      URL,
      URLSearchParams,
      setTimeout,
      clearTimeout,
      queueMicrotask,
    });
    Object.assign(sandbox, { globalThis: sandbox });

    expect(() =>
      new vm.Script(result.outputFiles[0].text).runInContext(sandbox),
    ).not.toThrow();
    expect(workerScope.onmessage).toBeTypeOf("function");
  }, 60_000);
});
