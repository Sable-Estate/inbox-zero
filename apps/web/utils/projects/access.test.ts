import { beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  ENGINE_URL: undefined as string | undefined,
  ENGINE_SERVICE_KEY: undefined as string | undefined,
  ENGINE_CLAIM_KEY: undefined as string | undefined,
}));
vi.mock("@/env", () => ({ env: settings }));
vi.mock("@/utils/prisma", () => ({
  default: new Proxy(
    {},
    {
      get: () => {
        throw new Error("the database must not be asked");
      },
    },
  ),
}));

import { EngineHttpError } from "@/utils/engine/client";
import {
  getProjectPerson,
  ProjectRefusedError,
  ProjectsUnreachableError,
  ProjectUnavailableError,
  requireProjectPerson,
  viaEngine,
} from "@/utils/projects/access";
import { listProjectsFor } from "@/utils/projects/read";
import { addItems, createProject } from "@/utils/projects/actions";

const fetchMock = vi.fn();

beforeEach(() => {
  settings.ENGINE_URL = undefined;
  settings.ENGINE_SERVICE_KEY = undefined;
  settings.ENGINE_CLAIM_KEY = undefined;
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("engine off", () => {
  it("has no person, no project, no list and no call", async () => {
    expect(await getProjectPerson("user-1")).toBeNull();
    await expect(requireProjectPerson("user-1")).rejects.toThrow(
      ProjectUnavailableError,
    );
    await expect(listProjectsFor("user-1")).rejects.toThrow(
      ProjectUnavailableError,
    );
    await expect(
      createProject("user-1", { name: "n", kind: "project" }),
    ).rejects.toThrow(ProjectUnavailableError);
    await expect(
      addItems("user-1", "p", {
        kind: "message",
        emailAccountId: "a",
        id: "m",
      }),
    ).rejects.toThrow(ProjectUnavailableError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("what the engine's answer means for a person", () => {
  it("shows an unknown project, a project of another and a refused item as one and the same", async () => {
    for (const status of [404, 403]) {
      const error = await viaEngine(async () => {
        throw new EngineHttpError(status, "not_found");
      }).catch((e) => e);
      expect(error).toBeInstanceOf(ProjectUnavailableError);
      expect(error.message).toBe("This page isn't available");
    }
  });

  it("says Projects can't be reached for no answer, a failing engine and a lost key", async () => {
    for (const status of [0, 500, 503, 401]) {
      await expect(
        viaEngine(async () => {
          throw new EngineHttpError(status, "unreachable");
        }),
      ).rejects.toThrow(ProjectsUnreachableError);
    }
  });

  it("tells a refused change with its code", async () => {
    await expect(
      viaEngine(async () => {
        throw new EngineHttpError(409, "conflict");
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await expect(
      viaEngine(async () => {
        throw new EngineHttpError(409, "conflict");
      }),
    ).rejects.toBeInstanceOf(ProjectRefusedError);
  });
});
