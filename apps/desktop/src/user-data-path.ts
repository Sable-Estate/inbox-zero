import path from "node:path";
import type { App } from "electron";

/**
 * Electron names the data folder after productName, so renaming the product
 * would start with an empty folder and sign everyone out. The folder keeps the
 * name it was created under. A caller that passes --user-data-dir (the tests)
 * chose its own folder and keeps it.
 */
export function keepLegacyUserDataFolder(
  app: Pick<App, "getPath" | "setPath">,
  argv: string[],
) {
  if (argv.some((arg) => /^--user-data-dir(=|$)/.test(arg))) return;
  app.setPath("userData", path.join(app.getPath("appData"), "Inbox Zero"));
}
