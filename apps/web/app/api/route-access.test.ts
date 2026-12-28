import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADMIN_WRAPPER,
  findRouteFiles,
  functionCalls,
  isSignedInWrapper,
  methodKey,
  ORG_ADMIN_CHECK,
  ORG_MEMBER_CHECKS,
  QUEUE_CHECKS,
  QUEUE_HOST_WRAPPER,
  type RouteMethod,
  sameBinding,
  scanRoutes,
  scanSource,
  SECRET_CHECKS,
  SIGNATURE_CHECKS,
  SIGNED_IN_WRAPPERS,
  usesBinding,
  WEB_ROOT,
} from "@/__tests__/route-access-scan";
import {
  ADMIN_METHODS,
  ALLOW_ORG_ADMINS_METHODS,
  ORGANISATION_METHODS,
  OTHER_METHODS,
} from "@/__tests__/route-access-list";

const ORG_STATS_UTILS = "app/api/organizations/[organizationId]/stats/utils.ts";
const CHECKS_BY_GROUP = {
  secret: SECRET_CHECKS,
  queue: QUEUE_CHECKS,
  signature: SIGNATURE_CHECKS,
};

const { methods, problems } = scanRoutes();
const byKey = new Map(methods.map((method) => [methodKey(method), method]));

describe("route scanner", () => {
  it("reads every route file under app", () => {
    const files = findRouteFiles();
    expect(files.length).toBeGreaterThan(400);
    expect(new Set(methods.map((method) => method.file))).toEqual(
      new Set(files),
    );
  });

  it("reads every exported method form", () => {
    expect(problems).toEqual([]);
  });

  it("reads one method per export, with GET and POST of one file apart", () => {
    const summary = byKey.get("GET app/api/resend/summary/route.ts");
    const summaryPost = byKey.get("POST app/api/resend/summary/route.ts");
    expect(isSignedInWrapper(summary?.wrapper ?? null)).toBe(true);
    expect(isSignedInWrapper(summaryPost?.wrapper ?? null)).toBe(false);
    expect(
      usesBinding(
        summaryPost!,
        SECRET_CHECKS.isAuthorizedCronOrInternalRequest,
      ),
    ).toBe(true);
  });
});

describe("every route method has a named group", () => {
  it.each(
    methods.map((method) => [methodKey(method), method] as const),
  )("%s", (key, method) => {
    expect(groupOf(method), `${key} has no group`).not.toBe("none");
  });
});

describe("platform admin", () => {
  it("is exactly the listed methods", () => {
    const found = methods
      .filter((method) => sameBinding(method.wrapper, ADMIN_WRAPPER))
      .map(methodKey);
    expect(found.sort()).toEqual([...ADMIN_METHODS].sort());
  });

  it.each(ADMIN_METHODS)("%s still uses withAdmin", (key) => {
    const method = byKey.get(key);
    expect(method, `${key} no longer exists`).toBeDefined();
    expect(sameBinding(method!.wrapper, ADMIN_WRAPPER)).toBe(true);
  });
});

describe("organisation admins reading a member's mailbox", () => {
  it("is exactly the listed methods", () => {
    const found = methods
      .filter((method) =>
        method.wrapperFlags.some((flag) =>
          ["allowOrgAdmins", "allowOrgAdmins?", "...?"].includes(flag),
        ),
      )
      .map(methodKey);
    expect(found.sort()).toEqual([...ALLOW_ORG_ADMINS_METHODS].sort());
  });

  it.each(ALLOW_ORG_ADMINS_METHODS)("%s exists and is signed in", (key) => {
    const method = byKey.get(key);
    expect(method, `${key} no longer exists`).toBeDefined();
    expect(isSignedInWrapper(method!.wrapper)).toBe(true);
  });
});

describe("organisation routes", () => {
  it("lists every method under app/api/organizations/", () => {
    const found = methods
      .filter((method) => method.file.startsWith("app/api/organizations/"))
      .map(methodKey);
    expect(found.sort()).toEqual(Object.keys(ORGANISATION_METHODS).sort());
  });

  it("createOrgStatsRoute checks the organisation admin", () => {
    expect(
      functionCalls(ORG_STATS_UTILS, "createOrgStatsRoute").some((binding) =>
        sameBinding(binding, ORG_ADMIN_CHECK),
      ),
    ).toBe(true);
  });

  it.each(Object.entries(ORGANISATION_METHODS))("%s uses its check", (key, {
    role,
    check,
  }) => {
    const method = byKey.get(key);
    expect(method, `${key} no longer exists`).toBeDefined();
    expect(isSignedInWrapper(method!.wrapper)).toBe(true);

    if (role === "admin" && check === "createOrgStatsRoute") {
      expect(method!.wrapper?.name).toBe("createOrgStatsRoute");
      expect(method!.wrapper?.module).toBe(
        SIGNED_IN_WRAPPERS.createOrgStatsRoute,
      );
      return;
    }
    if (role === "admin") {
      expect(check).toBe("fetchAndCheckIsAdmin");
      expect(usesBinding(method!, ORG_ADMIN_CHECK)).toBe(true);
      return;
    }
    const binding = ORG_MEMBER_CHECKS[check];
    expect(binding, `the scanner doesn't know ${check}`).toBeDefined();
    expect(usesBinding(method!, binding)).toBe(true);
  });
});

describe("methods without a signed-in wrapper", () => {
  it.each(Object.entries(OTHER_METHODS))("%s", (key, access) => {
    const method = byKey.get(key);
    expect(method, `${key} no longer exists`).toBeDefined();
    expect(
      isSignedInWrapper(method!.wrapper) ||
        sameBinding(method!.wrapper, ADMIN_WRAPPER),
      `${key} is signed in now; take it off the list`,
    ).toBe(false);

    if ("check" in access) {
      const binding = CHECKS_BY_GROUP[access.group][access.check];
      expect(binding, `the scanner doesn't know ${access.check}`).toBeDefined();
      expect(usesBinding(method!, binding), `${key} no longer uses it`).toBe(
        true,
      );
    } else {
      expect(access.reason.trim()).not.toBe("");
      // A method that uses a known check belongs to that check's group.
      expect(knownCheckGroup(method!)).toBeNull();
    }
  });
});

describe("queue routes", () => {
  const vercel = JSON.parse(
    readFileSync(path.join(WEB_ROOT, "vercel.json"), "utf8"),
  ) as { functions?: Record<string, { experimentalTriggers?: unknown[] }> };
  const queueFiles = [
    ...new Set(
      methods
        .filter((method) => knownCheckGroup(method) === "queue")
        .map((method) => method.file),
    ),
  ];

  it("finds the queue routes", () => {
    expect(queueFiles.length).toBeGreaterThanOrEqual(11);
  });

  it.each(queueFiles)("%s has a queue trigger in vercel.json", (file) => {
    expect(vercel.functions?.[file]?.experimentalTriggers?.length ?? 0).toBe(1);
  });

  it("are all wrapped in the queue host check", () => {
    expect(methodsWithoutQueueHost(methods)).toEqual([]);
  });

  const madeUpFile = "app/api/made-up/queue/route.ts";

  it.each([
    [
      "handleCallback",
      `import { handleCallback } from "@vercel/queue";
const queueHandler = handleCallback(async () => {});
export const POST = (request: Request) => queueHandler(request);`,
    ],
    [
      "createForwardingQueueHandler",
      `import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
export const POST = createForwardingQueueHandler({ path: "/api/made-up" });`,
    ],
    [
      "a handler of its own",
      "export async function POST() { return new Response(null); }",
    ],
  ])("fails a new queue route built with %s and no wrapper", (_name, source) => {
    expect(
      methodsWithoutQueueHost(scanSource(madeUpFile, source).methods),
    ).toEqual([`POST ${madeUpFile}`]);
  });

  it("passes a new queue route inside the wrapper", () => {
    const source = `import { withVercelQueueHost } from "@/utils/queue/vercel-queue-route";
import { createForwardingQueueHandler } from "@/utils/queue/create-forwarding-queue-handler";
export const POST = withVercelQueueHost(createForwardingQueueHandler({ path: "/api/made-up" }));`;
    expect(
      methodsWithoutQueueHost(scanSource(madeUpFile, source).methods),
    ).toEqual([]);
  });
});

function methodsWithoutQueueHost(scanned: RouteMethod[]) {
  const libraryChecks = Object.values(QUEUE_CHECKS).filter(
    (binding) => !sameBinding(binding, QUEUE_HOST_WRAPPER),
  );
  return scanned
    .filter(
      (method) =>
        /\/queue\/route\.tsx?$/.test(method.file) ||
        libraryChecks.some((binding) => usesBinding(method, binding)),
    )
    .filter((method) => !sameBinding(method.wrapper, QUEUE_HOST_WRAPPER))
    .map(methodKey);
}

function groupOf(method: RouteMethod) {
  if (sameBinding(method.wrapper, ADMIN_WRAPPER)) return "admin";
  if (isSignedInWrapper(method.wrapper)) return "signed in";
  return OTHER_METHODS[methodKey(method)]?.group ?? "none";
}

function knownCheckGroup(method: RouteMethod) {
  for (const [group, checks] of Object.entries(CHECKS_BY_GROUP)) {
    if (Object.values(checks).some((binding) => usesBinding(method, binding)))
      return group;
  }
  return null;
}
