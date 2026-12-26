export type Rgba = { r: number; g: number; b: number; a: number };

const MAX_COLOR_LENGTH = 200;

const NAMED_COLORS = new Map(
  "aliceblue:f0f8ff,antiquewhite:faebd7,aqua:00ffff,aquamarine:7fffd4,azure:f0ffff,beige:f5f5dc,bisque:ffe4c4,black:000000,blanchedalmond:ffebcd,blue:0000ff,blueviolet:8a2be2,brown:a52a2a,burlywood:deb887,cadetblue:5f9ea0,chartreuse:7fff00,chocolate:d2691e,coral:ff7f50,cornflowerblue:6495ed,cornsilk:fff8dc,crimson:dc143c,cyan:00ffff,darkblue:00008b,darkcyan:008b8b,darkgoldenrod:b8860b,darkgray:a9a9a9,darkgreen:006400,darkgrey:a9a9a9,darkkhaki:bdb76b,darkmagenta:8b008b,darkolivegreen:556b2f,darkorange:ff8c00,darkorchid:9932cc,darkred:8b0000,darksalmon:e9967a,darkseagreen:8fbc8f,darkslateblue:483d8b,darkslategray:2f4f4f,darkslategrey:2f4f4f,darkturquoise:00ced1,darkviolet:9400d3,deeppink:ff1493,deepskyblue:00bfff,dimgray:696969,dimgrey:696969,dodgerblue:1e90ff,firebrick:b22222,floralwhite:fffaf0,forestgreen:228b22,fuchsia:ff00ff,gainsboro:dcdcdc,ghostwhite:f8f8ff,gold:ffd700,goldenrod:daa520,gray:808080,green:008000,greenyellow:adff2f,grey:808080,honeydew:f0fff0,hotpink:ff69b4,indianred:cd5c5c,indigo:4b0082,ivory:fffff0,khaki:f0e68c,lavender:e6e6fa,lavenderblush:fff0f5,lawngreen:7cfc00,lemonchiffon:fffacd,lightblue:add8e6,lightcoral:f08080,lightcyan:e0ffff,lightgoldenrodyellow:fafad2,lightgray:d3d3d3,lightgreen:90ee90,lightgrey:d3d3d3,lightpink:ffb6c1,lightsalmon:ffa07a,lightseagreen:20b2aa,lightskyblue:87cefa,lightslategray:778899,lightslategrey:778899,lightsteelblue:b0c4de,lightyellow:ffffe0,lime:00ff00,limegreen:32cd32,linen:faf0e6,magenta:ff00ff,maroon:800000,mediumaquamarine:66cdaa,mediumblue:0000cd,mediumorchid:ba55d3,mediumpurple:9370db,mediumseagreen:3cb371,mediumslateblue:7b68ee,mediumspringgreen:00fa9a,mediumturquoise:48d1cc,mediumvioletred:c71585,midnightblue:191970,mintcream:f5fffa,mistyrose:ffe4e1,moccasin:ffe4b5,navajowhite:ffdead,navy:000080,oldlace:fdf5e6,olive:808000,olivedrab:6b8e23,orange:ffa500,orangered:ff4500,orchid:da70d6,palegoldenrod:eee8aa,palegreen:98fb98,paleturquoise:afeeee,palevioletred:db7093,papayawhip:ffefd5,peachpuff:ffdab9,peru:cd853f,pink:ffc0cb,plum:dda0dd,powderblue:b0e0e6,purple:800080,rebeccapurple:663399,red:ff0000,rosybrown:bc8f8f,royalblue:4169e1,saddlebrown:8b4513,salmon:fa8072,sandybrown:f4a460,seagreen:2e8b57,seashell:fff5ee,sienna:a0522d,silver:c0c0c0,skyblue:87ceeb,slateblue:6a5acd,slategray:708090,slategrey:708090,snow:fffafa,springgreen:00ff7f,steelblue:4682b4,tan:d2b48c,teal:008080,thistle:d8bfd8,tomato:ff6347,turquoise:40e0d0,violet:ee82ee,wheat:f5deb3,white:ffffff,whitesmoke:f5f5f5,yellow:ffff00,yellowgreen:9acd32"
    .split(",")
    .map((entry) => entry.split(":") as [string, string]),
);

/** A CSS colour as red, green, blue and alpha; null when it cannot be worked out. */
export function parseColor(value: string): Rgba | null {
  let text = value.trim().toLowerCase();
  if (text.endsWith("!important")) text = text.slice(0, -10).trim();

  if (text.length > MAX_COLOR_LENGTH) return null;
  if (text === "transparent") return { r: 0, g: 0, b: 0, a: 0 };

  const named = NAMED_COLORS.get(text);
  if (named) return fromHex(named);

  const hex = /^#([0-9a-f]{3,8})$/.exec(text)?.[1];
  if (hex) return fromHex(hex);

  const functional = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(text);
  if (!functional) return null;
  const parts = functional[2].split(/[\s,/]+/).filter(Boolean);
  if (parts.length < 3) return null;
  const alpha = parts[3] === undefined ? 1 : parseAlpha(parts[3]);
  if (alpha === null) return null;

  if (functional[1].startsWith("rgb")) {
    const channels = parts.slice(0, 3).map((part) => {
      const amount = Number.parseFloat(part);
      return part.endsWith("%") ? (amount / 100) * 255 : amount;
    });
    if (channels.some((channel) => !Number.isFinite(channel))) return null;
    return { r: channels[0], g: channels[1], b: channels[2], a: alpha };
  }

  const hue = Number.parseFloat(parts[0]);
  const saturation = Number.parseFloat(parts[1]) / 100;
  const lightness = Number.parseFloat(parts[2]) / 100;
  if (![hue, saturation, lightness].every(Number.isFinite)) return null;
  const chroma = saturation * Math.min(lightness, 1 - lightness);
  const channel = (offset: number) => {
    const k = (offset + hue / 30) % 12;
    return (lightness - chroma * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255;
  };
  return { r: channel(0), g: channel(8), b: channel(4), a: alpha };
}

/** Colour attributes of old html, where "ffffff" without a hash is a colour. */
export function parseAttributeColor(value: string): Rgba | null {
  const text = value.trim();
  return parseColor(/^[0-9a-f]{6}$/i.test(text) ? `#${text}` : text);
}

function fromHex(hex: string): Rgba | null {
  if (hex.length === 3 || hex.length === 4) {
    const [r, g, b, a = "ff"] = hex.split("").map((digit) => digit + digit);
    return toColor(r, g, b, a);
  }
  if (hex.length === 6 || hex.length === 8) {
    return toColor(
      hex.slice(0, 2),
      hex.slice(2, 4),
      hex.slice(4, 6),
      hex.length === 8 ? hex.slice(6, 8) : "ff",
    );
  }
  return null;
}

function toColor(r: string, g: string, b: string, a: string): Rgba {
  return {
    r: Number.parseInt(r, 16),
    g: Number.parseInt(g, 16),
    b: Number.parseInt(b, 16),
    a: Number.parseInt(a, 16) / 255,
  };
}

function parseAlpha(value: string) {
  const amount = Number.parseFloat(value);
  if (!Number.isFinite(amount)) return null;
  return value.endsWith("%") ? amount / 100 : amount;
}

export function blend(top: Rgba, base: Rgba): Rgba {
  const mix = (a: number, b: number) => a * top.a + b * (1 - top.a);
  return {
    r: mix(top.r, base.r),
    g: mix(top.g, base.g),
    b: mix(top.b, base.b),
    a: 1,
  };
}

/** How far apart two colours look, from 1 (the same) to 21 (black on white). */
export function contrastRatio(a: Rgba, b: Rgba) {
  const first = luminance(a) + 0.05;
  const second = luminance(b) + 0.05;
  return Math.max(first, second) / Math.min(first, second);
}

function luminance({ r, g, b }: Rgba) {
  const linear = (channel: number) => {
    const value = Math.min(Math.max(channel, 0), 255) / 255;
    return value <= 0.039_28 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}
