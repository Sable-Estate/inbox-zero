import path from "node:path";
import {
  createCanvas,
  drawCanvas,
  drawSvg,
  fillCanvas,
  readSvg,
  writePng,
} from "./brand-svg.mjs";

/**
 * Generates every brand picture from the two committed SVGs in apps/web/brand:
 * the app icon, the installable icons, the wordmark, the splash screens and the
 * share preview. Names and dimensions match the files they replace, so the
 * manifest, the startup images and the metadata conventions keep working.
 * The pictures are placeholders until a logo is chosen.
 *
 * Run with: pnpm generate:brand
 */

const WEB_ROOT = path.join(import.meta.dirname, "..");
const BRAND_DIR = path.join(WEB_ROOT, "brand");

/** The app primary colour (styles/globals.css --primary, light theme). */
const INK = "#0F172A";
const ICON_INK = "#FFFFFF";
const SPLASH_BACKGROUND = "#FFFFFF";

const icon = readSvg(path.join(BRAND_DIR, "icon.svg"));
const wordmark = readSvg(path.join(BRAND_DIR, "wordmark.svg"));

/** Device splash screens, at the dimensions they ship with today. */
export const SPLASH_SCREENS = [
  ["10.2__iPad_landscape", 2160, 1620],
  ["10.2__iPad_portrait", 1620, 2160],
  ["10.5__iPad_Air_landscape", 2224, 1668],
  ["10.5__iPad_Air_portrait", 1668, 2224],
  ["10.9__iPad_Air_landscape", 2360, 1640],
  ["10.9__iPad_Air_portrait", 1640, 2360],
  ["11__iPad_Pro_M4_landscape", 2420, 1668],
  ["11__iPad_Pro_M4_portrait", 1668, 2420],
  ["11__iPad_Pro__10.5__iPad_Pro_landscape", 2388, 1668],
  ["11__iPad_Pro__10.5__iPad_Pro_portrait", 1668, 2388],
  ["12.9__iPad_Pro_landscape", 2732, 2048],
  ["12.9__iPad_Pro_portrait", 2048, 2732],
  ["13__iPad_Pro_M4_landscape", 2752, 2064],
  ["13__iPad_Pro_M4_portrait", 2064, 2752],
  ["4__iPhone_SE__iPod_touch_5th_generation_and_later_landscape", 1136, 640],
  ["4__iPhone_SE__iPod_touch_5th_generation_and_later_portrait", 640, 1136],
  ["8.3__iPad_Mini_landscape", 2266, 1488],
  ["8.3__iPad_Mini_portrait", 1488, 2266],
  [
    "9.7__iPad_Pro__7.9__iPad_mini__9.7__iPad_Air__9.7__iPad_landscape",
    2048,
    1536,
  ],
  [
    "9.7__iPad_Pro__7.9__iPad_mini__9.7__iPad_Air__9.7__iPad_portrait",
    1536,
    2048,
  ],
  ["iPhone_11_Pro_Max__iPhone_XS_Max_landscape", 2688, 1242],
  ["iPhone_11_Pro_Max__iPhone_XS_Max_portrait", 1242, 2688],
  ["iPhone_11__iPhone_XR_landscape", 1792, 828],
  ["iPhone_11__iPhone_XR_portrait", 828, 1792],
  [
    "iPhone_13_mini__iPhone_12_mini__iPhone_11_Pro__iPhone_XS__iPhone_X_landscape",
    2436,
    1125,
  ],
  [
    "iPhone_13_mini__iPhone_12_mini__iPhone_11_Pro__iPhone_XS__iPhone_X_portrait",
    1125,
    2436,
  ],
  [
    "iPhone_14_Plus__iPhone_13_Pro_Max__iPhone_12_Pro_Max_landscape",
    2778,
    1284,
  ],
  ["iPhone_14_Plus__iPhone_13_Pro_Max__iPhone_12_Pro_Max_portrait", 1284, 2778],
  [
    "iPhone_14__iPhone_13_Pro__iPhone_13__iPhone_12_Pro__iPhone_12_landscape",
    2532,
    1170,
  ],
  [
    "iPhone_14__iPhone_13_Pro__iPhone_13__iPhone_12_Pro__iPhone_12_portrait",
    1170,
    2532,
  ],
  [
    "iPhone_15_Pro_Max__iPhone_15_Plus__iPhone_14_Pro_Max_landscape",
    2796,
    1290,
  ],
  ["iPhone_15_Pro_Max__iPhone_15_Plus__iPhone_14_Pro_Max_portrait", 1290, 2796],
  ["iPhone_15_Pro__iPhone_15__iPhone_14_Pro_landscape", 2556, 1179],
  ["iPhone_15_Pro__iPhone_15__iPhone_14_Pro_portrait", 1179, 2556],
  [
    "iPhone_8_Plus__iPhone_7_Plus__iPhone_6s_Plus__iPhone_6_Plus_landscape",
    2208,
    1242,
  ],
  [
    "iPhone_8_Plus__iPhone_7_Plus__iPhone_6s_Plus__iPhone_6_Plus_portrait",
    1242,
    2208,
  ],
  [
    "iPhone_8__iPhone_7__iPhone_6s__iPhone_6__4.7__iPhone_SE_landscape",
    1334,
    750,
  ],
  [
    "iPhone_8__iPhone_7__iPhone_6s__iPhone_6__4.7__iPhone_SE_portrait",
    750,
    1334,
  ],
  ["icon", 512, 512],
];

const SHARE_PREVIEW = {
  file: "app/opengraph-image.png",
  width: 1200,
  height: 630,
};

/** Every picture this script writes, relative to apps/web. */
export const BRAND_ASSETS = [
  { file: "app/icon.png", width: 512, height: 512, render: renderIcon },
  {
    file: "public/icons/icon-192x192.png",
    width: 192,
    height: 192,
    render: renderIcon,
  },
  {
    file: "public/icons/icon-512x512.png",
    width: 512,
    height: 512,
    render: renderIcon,
  },
  {
    file: "public/logo-wordmark.png",
    width: 418,
    height: 50,
    render: renderWordmark,
  },
  ...SPLASH_SCREENS.map(([name, width, height]) => ({
    file: `public/splash_screens/${name}.png`,
    width,
    height,
    render: name === "icon" ? renderIcon : renderSplash,
  })),
  { ...SHARE_PREVIEW, render: renderSharePreview },
];

/** Pictures outside apps/web that carry the same mark, relative to the repository root. */
export const REPOSITORY_ASSETS = [
  {
    file: "apps/desktop/build/icon.png",
    width: 1024,
    height: 1024,
    render: renderIcon,
  },
  {
    file: "apps/gmail-extension/assets/icon-128.png",
    width: 128,
    height: 128,
    render: renderIcon,
  },
];

export function generateAssets(
  root = WEB_ROOT,
  repositoryRoot = path.join(WEB_ROOT, "..", ".."),
) {
  const written = [];
  for (const asset of BRAND_ASSETS) {
    const canvas = asset.render(asset.width, asset.height);
    writePng(canvas, path.join(root, asset.file));
    written.push(asset);
  }
  for (const asset of REPOSITORY_ASSETS) {
    const canvas = asset.render(asset.width, asset.height);
    writePng(canvas, path.join(repositoryRoot, asset.file));
    written.push(asset);
  }
  return written;
}

function renderIcon(width, height) {
  const canvas = createCanvas(width, height);
  drawSvg(canvas, icon, { x: 0, y: 0, width, height }, ICON_INK);
  return canvas;
}

function renderWordmark(width, height, ink = INK) {
  const canvas = createCanvas(width, height);
  drawSvg(canvas, wordmark, { x: 0, y: 0, width, height }, ink);
  return canvas;
}

function renderSplash(width, height) {
  const canvas = createCanvas(width, height);
  fillCanvas(canvas, SPLASH_BACKGROUND);
  const size = Math.max(64, Math.round(Math.min(width, height) * 0.24));
  drawCanvas(
    canvas,
    renderIcon(size, size),
    Math.round((width - size) / 2),
    Math.round((height - size) / 2),
  );
  return canvas;
}

function renderSharePreview(width, height) {
  const canvas = createCanvas(width, height);
  fillCanvas(canvas, INK);
  const tileSize = 240;
  drawCanvas(
    canvas,
    renderIcon(tileSize, tileSize),
    Math.round((width - tileSize) / 2),
    140,
  );
  const markWidth = 620;
  const markHeight = Math.round(
    (markWidth * wordmark.viewBox.height) / wordmark.viewBox.width,
  );
  drawCanvas(
    canvas,
    renderWordmark(markWidth, markHeight, ICON_INK),
    Math.round((width - markWidth) / 2),
    140 + tileSize + 60,
  );
  return canvas;
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.join(import.meta.dirname, "generate-brand-assets.mjs")
) {
  const outIndex = process.argv.indexOf("--out");
  const root =
    outIndex === -1 ? WEB_ROOT : path.resolve(process.argv[outIndex + 1]);
  const written = generateAssets(
    root,
    outIndex === -1 ? undefined : root,
  );
  console.log(`generated ${written.length} brand pictures into ${root}`);
}
