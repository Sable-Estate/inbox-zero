import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { acquireLocalLock } from "./lock";

test("recovers from a malformed PID file without manual deletion", async () => {
  const directory = mkdtempSync(join(tmpdir(), "local-dev-lock-"));
  const path = join(directory, "launcher.pid");
  writeFileSync(path, "not a PID");
  try {
    const unlock = await acquireLocalLock(path);
    expect(readFileSync(path, "utf8")).toBe(String(process.pid));
    await unlock();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("only one concurrent launcher acquires a stale lock", async () => {
  const directory = mkdtempSync(join(tmpdir(), "local-dev-lock-"));
  const path = join(directory, "launcher.pid");
  writeFileSync(path, String(process.pid));
  const results = await Promise.allSettled([
    acquireLocalLock(path),
    acquireLocalLock(path),
  ]);
  try {
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    const rejection = results.find((result) => result.status === "rejected");
    expect(rejection?.reason.message).toContain("lock port");
  } finally {
    for (const result of results) {
      if (result.status === "fulfilled") {
        try {
          await result.value();
        } catch {}
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("releases the lock so the next launcher can start", async () => {
  const directory = mkdtempSync(join(tmpdir(), "local-dev-lock-"));
  const path = join(directory, "launcher.pid");
  try {
    const unlock = await acquireLocalLock(path);
    await unlock();
    const nextUnlock = await acquireLocalLock(path);
    await nextUnlock();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("releases the lock even if its informational PID file is removed", async () => {
  const directory = mkdtempSync(join(tmpdir(), "local-dev-lock-"));
  const path = join(directory, "launcher.pid");
  try {
    const unlock = await acquireLocalLock(path);
    unlinkSync(path);
    await expect(unlock()).resolves.toBeUndefined();
    const nextUnlock = await acquireLocalLock(path);
    await nextUnlock();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a second launcher reaching the same checkout through a symlink is refused", async () => {
  const directory = mkdtempSync(join(tmpdir(), "local-dev-lock-"));
  mkdirSync(join(directory, "checkout"));
  symlinkSync(join(directory, "checkout"), join(directory, "link"));
  try {
    const unlock = await acquireLocalLock(
      join(directory, "checkout", "launcher.pid"),
    );
    try {
      await expect(
        acquireLocalLock(join(directory, "link", "launcher.pid")),
      ).rejects.toThrow("lock port");
    } finally {
      await unlock();
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("other processes' outgoing connections never hold a launcher's lock", async () => {
  // Outgoing connections take their local ports from the OS ephemeral range,
  // as every busy process on the machine does.
  const server = createServer((socket) => socket.on("error", () => {}));
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as { port: number };
  const sockets = await Promise.all(
    Array.from(
      { length: 2000 },
      () =>
        new Promise<Socket>((resolve, reject) => {
          const socket = connect(port, "127.0.0.1", () => resolve(socket));
          socket.once("error", reject);
        }),
    ),
  );
  const directory = mkdtempSync(join(tmpdir(), "local-dev-lock-"));
  try {
    for (let i = 0; i < 300; i++) {
      mkdirSync(join(directory, `checkout-${i}`));
      const unlock = await acquireLocalLock(
        join(directory, `checkout-${i}`, "launcher.pid"),
      );
      await unlock();
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  }
});
