import type {
  Browser,
  BrowserContext,
  FrameLocator,
  Page,
} from "playwright-core";

export function findChromium(): string | undefined;
export const ALLOW_NO_BROWSER: string;
export function launchChromium(): Promise<Browser>;
export function openFrame(
  browser: Browser,
  origin: string,
  options: {
    width: number;
    height?: number;
    theme?: string;
    [param: string]: string | number | undefined;
  },
): Promise<{
  page: Page;
  frame: FrameLocator;
  context: BrowserContext;
  problems: { console: string[]; pageErrors: string[]; foreign: string[] };
}>;
export function scrollsSideways(page: Page): Promise<boolean>;
