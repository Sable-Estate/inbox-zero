import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PRODUCT_NAME } from "./product-name";

const ROOT = path.join(import.meta.dirname, "..");
const builderConfig = fs.readFileSync(
  path.join(ROOT, "electron-builder.yml"),
  "utf8",
);
const packageJson = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
);

describe("product name", () => {
  it("is the same in the constant, package.json and electron-builder.yml", () => {
    expect(PRODUCT_NAME).toBe("Raven Elite");
    expect(packageJson.productName).toBe(PRODUCT_NAME);
    expect(builderConfig).toMatch(
      new RegExp(`^productName: ${PRODUCT_NAME}$`, "m"),
    );
    expect(builderConfig).toMatch(
      new RegExp(`^protocols:\\n  - name: ${PRODUCT_NAME}$`, "m"),
    );
  });

  it("names the downloads with the hyphenated name and keeps their ending", () => {
    expect(builderConfig).toContain(
      `artifactName: ${PRODUCT_NAME.replaceAll(" ", "-")}-\${version}-\${os}-\${arch}.\${ext}`,
    );
  });

  it("says the name in the package description and keeps the author line", () => {
    expect(packageJson.description).toContain(PRODUCT_NAME);
    expect(packageJson.author).toBe("Inbox Zero");
    expect(builderConfig).toContain("copyright: Copyright © Inbox Zero");
  });

  it("is the page title of the mail window", () => {
    const html = fs.readFileSync(
      path.join(ROOT, "src/renderer/index.html"),
      "utf8",
    );
    expect(html).toContain(`<title>${PRODUCT_NAME} Mail</title>`);
  });
});
