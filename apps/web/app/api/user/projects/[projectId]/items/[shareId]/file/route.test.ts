import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("@/utils/middleware", () => ({
  withAuth:
    (_scope: string, handler: (...args: unknown[]) => unknown) =>
    (request: Request, context: unknown) =>
      handler(Object.assign(request, { auth: { userId: "user-1" } }), context),
}));
vi.mock("@/utils/projects/item", () => ({ readFileBytes: mocks.read }));

import { ProjectUnavailableError } from "@/utils/projects/access";
import { GET } from "./route";

const context = { params: Promise.resolve({ projectId: "p", shareId: "s" }) };
const call = () =>
  (GET as unknown as (r: Request, c: typeof context) => Promise<Response>)(
    new Request("http://localhost/x"),
    context,
  );

beforeEach(() => {
  mocks.read.mockReset();
});

describe("a file of a project", () => {
  it("is a download, never shown, and never sniffed", async () => {
    mocks.read.mockResolvedValue({
      name: "plan one.html",
      mime: "text/html",
      size: 18,
      stream: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("<script>"));
          controller.enqueue(new TextEncoder().encode("1</script>"));
          controller.close();
        },
      }),
    });
    const response = await call();
    expect(response.headers.get("content-disposition")).toMatch(
      /^attachment; filename\*=UTF-8''plan%20one\.html$/,
    );
    expect(response.headers.get("content-length")).toBe("18");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("content-security-policy")).toContain(
      "sandbox",
    );
    expect(await response.text()).toBe("<script>1</script>");
  });

  it("gives the same answer for an unknown project, a stranger and a wrong item", async () => {
    mocks.read.mockImplementation(async () => {
      throw new ProjectUnavailableError();
    });
    const response = await call();
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("This page isn't available");
  });
});
