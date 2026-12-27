import { describe, expect, it, vi } from "vitest";
import { getCollaboraDiscovery, refreshCollaboraDiscovery } from "./discovery";

const xml = `<?xml version="1.0"?>
<wopi-discovery>
 <net-zone name="external-https">
  <app name="writer"><action ext="docx" name="edit" urlsrc="http://collabora:9980/browser/abc/cool.html?"/><action ext="docx" name="view" urlsrc="http://collabora:9980/browser/abc/cool.html?"/></app>
  <app name="calc"><action ext="xlsx" name="edit" urlsrc="http://collabora:9980/browser/abc/cool.html?"/></app>
 </net-zone>
 <proof-key value="AAAA" modulus="bW9k" exponent="AQAB" oldvalue="BBBB" oldmodulus="b2xk" oldexponent="AQAB"/>
</wopi-discovery>`;

const config = {
  publicUrl: "https://editor.example.test",
  internalUrl: "http://collabora:9980",
};

describe("collabora discovery", () => {
  it("finds the editor address per file type and moves it to the public address", async () => {
    const fetchFn = vi.fn(async () => new Response(xml));
    const found = await getCollaboraDiscovery(config, {
      fetchFn: fetchFn as never,
      now: 1000,
      fresh: true,
    });
    expect(fetchFn).toHaveBeenCalledWith(
      "http://collabora:9980/hosting/discovery",
      expect.anything(),
    );
    expect(found.actionUrl("docx", "edit")).toBe(
      "https://editor.example.test/browser/abc/cool.html?",
    );
    expect(found.actionUrl("xlsx", "view")).toBeNull();
    expect(found.actionUrl("odt", "edit")).toBeNull();
    expect(found.proofKey).toEqual({
      current: { modulus: "bW9k", exponent: "AQAB" },
      old: { modulus: "b2xk", exponent: "AQAB" },
    });
  });

  it("keeps the answer for an hour", async () => {
    const fetchFn = vi.fn(async () => new Response(xml));
    const opts = { fetchFn: fetchFn as never, fresh: true };
    await getCollaboraDiscovery(config, { ...opts, now: 0 });
    await getCollaboraDiscovery(config, {
      fetchFn: fetchFn as never,
      now: 59 * 60_000,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await getCollaboraDiscovery(config, {
      fetchFn: fetchFn as never,
      now: 61 * 60_000,
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("has no proof key when the editor publishes none", async () => {
    const plain = xml.replace(/<proof-key[^>]*>/, "");
    const found = await getCollaboraDiscovery(config, {
      fetchFn: (async () => new Response(plain)) as never,
      now: 5,
      fresh: true,
    });
    expect(found.proofKey).toBeNull();
  });

  it("asks again for a changed key, but at most once a minute", async () => {
    const fetchFn = vi.fn(async () => new Response(xml));
    await getCollaboraDiscovery(config, {
      fetchFn: fetchFn as never,
      now: 0,
      fresh: true,
    });
    await refreshCollaboraDiscovery(config, {
      fetchFn: fetchFn as never,
      now: 30_000,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await refreshCollaboraDiscovery(config, {
      fetchFn: fetchFn as never,
      now: 61_000,
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
