import { beforeEach, describe, expect, it } from "vitest";
import { EngineHttpError } from "@/utils/engine/client";
import {
  forgetAddressBookSupport,
  refusesContactFields,
} from "@/utils/engine/address-books/support";

describe("refusesContactFields", () => {
  beforeEach(() => forgetAddressBookSupport());

  it("counts only bulk and own_addresses when the answer names a property", () => {
    const refused = (field: string, code = "invalid_ingest") =>
      refusesContactFields(new EngineHttpError(400, code, field), {
        byCode: false,
      });
    expect(refused("bulk")).toBe(true);
    expect(refused("own_addresses", "bad_request")).toBe(true);
    expect(refused("title")).toBe(false);
    expect(refused("title", "unknown_field")).toBe(false);
  });

  it("judges by the code when no property is named", () => {
    const error = (code: string) => new EngineHttpError(400, code);
    expect(
      refusesContactFields(error("invalid_ingest"), { byCode: false }),
    ).toBe(true);
    expect(refusesContactFields(error("bad_request"), { byCode: false })).toBe(
      false,
    );
    expect(refusesContactFields(error("bad_request"), { byCode: true })).toBe(
      true,
    );
  });
});
