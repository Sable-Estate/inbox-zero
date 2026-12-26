import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";

/**
 * Reads the two hand-drawn brand SVGs (apps/web/brand) and paints them into a
 * pixel buffer, so the pictures ship from a committed source with no image
 * library beyond pngjs. Only the subset those files use is understood: a root
 * viewBox, groups with a translate/scale transform, rect, circle and path
 * elements painted with a fill or a round-capped stroke.
 */

const SUB_ROWS = 2;
const CURVE_SEGMENTS = 12;
const CIRCLE_SIDES = 36;

const COMMANDS = /([MmLlHhVvCcQqAaZz])([^MmLlHhVvCcQqAaZz]*)/g;

export function parseSvg(source) {
  const root = /<svg\b([^>]*)>/.exec(source);
  if (!root) throw new Error("no <svg> root");
  const rootAttrs = parseAttributes(root[1]);
  const viewBox = (
    rootAttrs.viewBox || `0 0 ${rootAttrs.width} ${rootAttrs.height}`
  )
    .trim()
    .split(/[\s,]+/)
    .map(Number);

  const body = source.slice(root.index + root[0].length);
  const shapes = [];
  const stack = [{ attrs: {}, matrix: IDENTITY }];
  const element = /<(\/?)(g|rect|circle|path)\b([^>]*?)(\/?)>|<!--[\s\S]*?-->/g;

  for (const match of body.matchAll(element)) {
    const [raw, closing, name, rawAttrs] = match;
    if (raw.startsWith("<!--")) continue;
    if (closing) {
      stack.pop();
      continue;
    }
    const parent = stack[stack.length - 1];
    const ownAttrs = parseAttributes(rawAttrs);
    const attrs = { ...parent.attrs, ...ownAttrs };
    if (name === "g") {
      stack.push({
        attrs,
        matrix: multiply(parent.matrix, parseTransform(ownAttrs.transform)),
      });
      continue;
    }
    const matrix = multiply(parent.matrix, parseTransform(ownAttrs.transform));
    const shape = toShape(name, attrs, matrix);
    if (shape) shapes.push(shape);
  }

  return {
    viewBox: {
      x: viewBox[0],
      y: viewBox[1],
      width: viewBox[2],
      height: viewBox[3],
    },
    shapes,
  };
}

export function readSvg(file) {
  return parseSvg(fs.readFileSync(file, "utf8"));
}

export function createCanvas(width, height, background) {
  const canvas = { width, height, data: new Uint8Array(width * height * 4) };
  if (background) fillCanvas(canvas, background);
  return canvas;
}

export function fillCanvas(canvas, colour) {
  const [r, g, b, a] = parseColour(colour, "#000000");
  for (let i = 0; i < canvas.data.length; i += 4) {
    canvas.data[i] = r;
    canvas.data[i + 1] = g;
    canvas.data[i + 2] = b;
    canvas.data[i + 3] = a;
  }
}

/** Paints the whole drawing into rect, scaled to fit and centred. */
export function drawSvg(canvas, svg, rect, ink) {
  const { viewBox } = svg;
  const scale = Math.min(
    rect.width / viewBox.width,
    rect.height / viewBox.height,
  );
  const place = {
    scale,
    offsetX:
      rect.x + (rect.width - viewBox.width * scale) / 2 - viewBox.x * scale,
    offsetY:
      rect.y + (rect.height - viewBox.height * scale) / 2 - viewBox.y * scale,
  };
  for (const shape of svg.shapes) {
    const colour = shape.colour === "currentColor" ? ink : shape.colour;
    paintShape(canvas, shape.polygons, place, parseColour(colour, ink));
  }
}

export function drawCanvas(canvas, source, x, y) {
  for (let row = 0; row < source.height; row++) {
    const targetY = y + row;
    if (targetY < 0 || targetY >= canvas.height) continue;
    for (let col = 0; col < source.width; col++) {
      const targetX = x + col;
      if (targetX < 0 || targetX >= canvas.width) continue;
      const from = (row * source.width + col) * 4;
      const to = (targetY * canvas.width + targetX) * 4;
      blend(canvas.data, to, source.data.subarray(from, from + 4), 1);
    }
  }
}

export function writePng(canvas, file) {
  const png = new PNG({ width: canvas.width, height: canvas.height });
  png.data = Buffer.from(canvas.data);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, PNG.sync.write(png));
}

const IDENTITY = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

function multiply(m, n) {
  return {
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f,
  };
}

function applyMatrix(m, x, y) {
  return [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f];
}

function parseTransform(value) {
  let matrix = IDENTITY;
  if (!value) return matrix;
  for (const match of value.matchAll(/(translate|scale)\(([^)]*)\)/g)) {
    const numbers = match[2].split(/[\s,]+/).map(Number);
    matrix = multiply(
      matrix,
      match[1] === "translate"
        ? { ...IDENTITY, e: numbers[0] || 0, f: numbers[1] || 0 }
        : { ...IDENTITY, a: numbers[0], d: numbers[1] ?? numbers[0] },
    );
  }
  return matrix;
}

function parseAttributes(raw) {
  const attrs = {};
  for (const match of raw.matchAll(/([\w:-]+)\s*=\s*"([^"]*)"/g)) {
    attrs[match[1]] = match[2];
  }
  return attrs;
}

function toShape(name, attrs, matrix) {
  const strokeWidth = Number(attrs["stroke-width"] ?? 1);
  const painted = [];
  if (name === "rect") {
    const x = Number(attrs.x ?? 0);
    const y = Number(attrs.y ?? 0);
    const width = Number(attrs.width);
    const height = Number(attrs.height);
    painted.push([
      [x, y],
      [x + width, y],
      [x + width, y + height],
      [x, y + height],
    ]);
  } else if (name === "circle") {
    painted.push(
      circlePoints(Number(attrs.cx), Number(attrs.cy), Number(attrs.r)),
    );
  } else {
    for (const subpath of flattenPath(attrs.d || "")) {
      if (subpath.length < 2) continue;
      painted.push(
        ...(isStroked(attrs)
          ? strokePolygons(subpath.points, strokeWidth, subpath.closed)
          : [subpath.points]),
      );
    }
  }
  if (!painted.length) return null;

  const polygons = painted.map((points) =>
    orient(points.map(([x, y]) => applyMatrix(matrix, x, y))),
  );
  const fill = attrs.fill === "none" ? null : attrs.fill;
  if (isStroked(attrs)) return { colour: attrs.stroke, polygons };
  return { colour: fill ?? "#000000", polygons };
}

function isStroked(attrs) {
  return Boolean(attrs.stroke) && attrs.fill === "none";
}

function circlePoints(cx, cy, r, sides = CIRCLE_SIDES) {
  const points = [];
  for (let i = 0; i < sides; i++) {
    const angle = (i / sides) * Math.PI * 2;
    points.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
  }
  return points;
}

/** Nonzero winding unions overlapping polygons only when they all turn the same way. */
function orient(points) {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    area += x0 * y1 - x1 * y0;
  }
  return area < 0 ? [...points].reverse() : points;
}

/** A stroked polyline becomes capsules: one quad per segment, one disc per point. */
function strokePolygons(points, width, closed) {
  const radius = width / 2;
  const polygons = [];
  const segments = closed ? points.length : points.length - 1;
  for (let i = 0; i < segments; i++) {
    const [x0, y0] = points[i];
    const [x1, y1] = points[(i + 1) % points.length];
    const length = Math.hypot(x1 - x0, y1 - y0);
    if (length === 0) continue;
    const nx = ((y0 - y1) / length) * radius;
    const ny = ((x1 - x0) / length) * radius;
    polygons.push([
      [x0 + nx, y0 + ny],
      [x1 + nx, y1 + ny],
      [x1 - nx, y1 - ny],
      [x0 - nx, y0 - ny],
    ]);
  }
  for (const [x, y] of points) polygons.push(circlePoints(x, y, radius));
  return polygons;
}

function flattenPath(d) {
  const subpaths = [];
  let points = [];
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;

  const lineTo = (nx, ny) => {
    if (!points.length) points.push([x, y]);
    points.push([nx, ny]);
    x = nx;
    y = ny;
  };

  for (const match of d.matchAll(COMMANDS)) {
    const command = match[1];
    const numbers = (match[2].match(/-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || []).map(
      Number,
    );
    const relative = command === command.toLowerCase();
    const at = (index) =>
      relative
        ? [x + numbers[index], y + numbers[index + 1]]
        : [numbers[index], numbers[index + 1]];

    switch (command.toUpperCase()) {
      case "M": {
        if (points.length > 1) subpaths.push({ points, closed: false });
        points = [];
        [x, y] = at(0);
        startX = x;
        startY = y;
        points.push([x, y]);
        for (let i = 2; i + 1 < numbers.length; i += 2) lineTo(...at(i));
        break;
      }
      case "L":
        for (let i = 0; i + 1 < numbers.length; i += 2) lineTo(...at(i));
        break;
      case "H":
        for (const value of numbers) lineTo(relative ? x + value : value, y);
        break;
      case "V":
        for (const value of numbers) lineTo(x, relative ? y + value : value);
        break;
      case "C":
        for (let i = 0; i + 5 < numbers.length; i += 6) {
          const [cx1, cy1] = at(i);
          const [cx2, cy2] = relative
            ? [x + numbers[i + 2], y + numbers[i + 3]]
            : [numbers[i + 2], numbers[i + 3]];
          const [ex, ey] = at(i + 4);
          for (const point of cubic(x, y, cx1, cy1, cx2, cy2, ex, ey))
            lineTo(...point);
        }
        break;
      case "Q":
        for (let i = 0; i + 3 < numbers.length; i += 4) {
          const [cx, cy] = at(i);
          const [ex, ey] = at(i + 2);
          for (const point of quadratic(x, y, cx, cy, ex, ey)) lineTo(...point);
        }
        break;
      case "A":
        for (let i = 0; i + 6 < numbers.length; i += 7) {
          const [ex, ey] = relative
            ? [x + numbers[i + 5], y + numbers[i + 6]]
            : [numbers[i + 5], numbers[i + 6]];
          for (const point of arc(
            x,
            y,
            numbers[i],
            numbers[i + 1],
            numbers[i + 2],
            numbers[i + 3],
            numbers[i + 4],
            ex,
            ey,
          ))
            lineTo(...point);
        }
        break;
      case "Z": {
        if (points.length > 1) subpaths.push({ points, closed: true });
        points = [];
        x = startX;
        y = startY;
        break;
      }
    }
  }
  if (points.length > 1) subpaths.push({ points, closed: false });
  return subpaths;
}

function cubic(x0, y0, x1, y1, x2, y2, x3, y3) {
  const points = [];
  for (let i = 1; i <= CURVE_SEGMENTS; i++) {
    const t = i / CURVE_SEGMENTS;
    const u = 1 - t;
    points.push([
      u ** 3 * x0 + 3 * u ** 2 * t * x1 + 3 * u * t ** 2 * x2 + t ** 3 * x3,
      u ** 3 * y0 + 3 * u ** 2 * t * y1 + 3 * u * t ** 2 * y2 + t ** 3 * y3,
    ]);
  }
  return points;
}

function quadratic(x0, y0, x1, y1, x2, y2) {
  const points = [];
  for (let i = 1; i <= CURVE_SEGMENTS; i++) {
    const t = i / CURVE_SEGMENTS;
    const u = 1 - t;
    points.push([
      u ** 2 * x0 + 2 * u * t * x1 + t ** 2 * x2,
      u ** 2 * y0 + 2 * u * t * y1 + t ** 2 * y2,
    ]);
  }
  return points;
}

/** SVG endpoint arc, converted to centre form and sampled (SVG spec F.6.5). */
function arc(x1, y1, radiusX, radiusY, rotation, largeArc, sweep, x2, y2) {
  let rx = Math.abs(radiusX);
  let ry = Math.abs(radiusY);
  if (rx === 0 || ry === 0) return [[x2, y2]];
  const phi = (rotation * Math.PI) / 180;
  const cos = Math.cos(phi);
  const sin = Math.sin(phi);
  const x1p = (cos * (x1 - x2)) / 2 + (sin * (y1 - y2)) / 2;
  const y1p = (-sin * (x1 - x2)) / 2 + (cos * (y1 - y2)) / 2;
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const growth = Math.sqrt(lambda);
    rx *= growth;
    ry *= growth;
  }
  const numerator =
    rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const denominator = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const factor =
    (largeArc === sweep ? -1 : 1) *
    Math.sqrt(Math.max(0, numerator / denominator));
  const cxp = (factor * rx * y1p) / ry;
  const cyp = (-factor * ry * x1p) / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2;
  const cy = sin * cxp + cos * cyp + (y1 + y2) / 2;

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;
  const theta = angleBetween(1, 0, ux, uy);
  let delta = angleBetween(ux, uy, vx, vy);
  if (!sweep && delta > 0) delta -= Math.PI * 2;
  if (sweep && delta < 0) delta += Math.PI * 2;

  const steps = Math.max(2, Math.ceil((Math.abs(delta) / (Math.PI / 2)) * 8));
  const points = [];
  for (let i = 1; i <= steps; i++) {
    const t = theta + (delta * i) / steps;
    const xr = rx * Math.cos(t);
    const yr = ry * Math.sin(t);
    points.push([cos * xr - sin * yr + cx, sin * xr + cos * yr + cy]);
  }
  return points;
}

function angleBetween(ux, uy, vx, vy) {
  const lengths = Math.hypot(ux, uy) * Math.hypot(vx, vy);
  const sign = ux * vy - uy * vx < 0 ? -1 : 1;
  return (
    sign * Math.acos(Math.max(-1, Math.min(1, (ux * vx + uy * vy) / lengths)))
  );
}

function parseColour(value, ink) {
  if (!value || value === "currentColor") {
    const [r, g, b, a] = hexToRgba(ink);
    return [r, g, b, a];
  }
  return hexToRgba(value);
}

function hexToRgba(value) {
  const hex = value.replace("#", "");
  const full =
    hex.length === 3
      ? hex
          .split("")
          .map((digit) => digit + digit)
          .join("")
      : hex;
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
    full.length >= 8 ? Number.parseInt(full.slice(6, 8), 16) : 255,
  ];
}

/** Nonzero-winding scanline fill, averaged over SUB_ROWS samples per pixel row. */
function paintShape(canvas, polygons, place, colour) {
  const edges = [];
  let top = Number.POSITIVE_INFINITY;
  let bottom = Number.NEGATIVE_INFINITY;
  for (const polygon of polygons) {
    for (let i = 0; i < polygon.length; i++) {
      const [ax, ay] = placePoint(place, polygon[i]);
      const [bx, by] = placePoint(place, polygon[(i + 1) % polygon.length]);
      if (ay === by) continue;
      top = Math.min(top, ay, by);
      bottom = Math.max(bottom, ay, by);
      edges.push({
        x: ax,
        y: ay,
        slope: (bx - ax) / (by - ay),
        min: Math.min(ay, by),
        max: Math.max(ay, by),
        direction: by > ay ? 1 : -1,
      });
    }
  }
  if (!edges.length) return;

  const firstRow = Math.max(0, Math.floor(top));
  const lastRow = Math.min(canvas.height - 1, Math.ceil(bottom) - 1);
  const coverage = new Float64Array(canvas.width);
  const crossings = [];

  for (let row = firstRow; row <= lastRow; row++) {
    coverage.fill(0);
    for (let sample = 0; sample < SUB_ROWS; sample++) {
      const scanY = row + (sample + 0.5) / SUB_ROWS;
      crossings.length = 0;
      for (const edge of edges) {
        if (scanY >= edge.min && scanY < edge.max) {
          crossings.push({
            x: edge.x + (scanY - edge.y) * edge.slope,
            direction: edge.direction,
          });
        }
      }
      crossings.sort((left, right) => left.x - right.x);
      let winding = 0;
      let spanStart = 0;
      for (const crossing of crossings) {
        const before = winding;
        winding += crossing.direction;
        if (before === 0 && winding !== 0) spanStart = crossing.x;
        else if (before !== 0 && winding === 0)
          addSpan(coverage, spanStart, crossing.x, 1 / SUB_ROWS);
      }
    }
    for (let x = 0; x < canvas.width; x++) {
      if (coverage[x] <= 0) continue;
      blendAt(canvas, x, row, colour, Math.min(1, coverage[x]));
    }
  }
}

function placePoint(place, [x, y]) {
  return [x * place.scale + place.offsetX, y * place.scale + place.offsetY];
}

function blendAt(canvas, x, y, colour, alpha) {
  blend(canvas.data, (y * canvas.width + x) * 4, colour, alpha);
}

function addSpan(coverage, from, to, weight) {
  const first = Math.max(0, Math.floor(from));
  const last = Math.min(coverage.length - 1, Math.ceil(to) - 1);
  for (let x = first; x <= last; x++) {
    coverage[x] += (Math.min(x + 1, to) - Math.max(x, from)) * weight;
  }
}

/** Source-over compositing of one pixel of `source` onto target index `to`. */
function blend(target, to, source, alpha) {
  const sourceAlpha = (source[3] / 255) * alpha;
  if (sourceAlpha <= 0) return;
  const destinationAlpha = target[to + 3] / 255;
  const outAlpha = sourceAlpha + destinationAlpha * (1 - sourceAlpha);
  for (let channel = 0; channel < 3; channel++) {
    target[to + channel] = Math.round(
      (source[channel] * sourceAlpha +
        target[to + channel] * destinationAlpha * (1 - sourceAlpha)) /
        outAlpha,
    );
  }
  target[to + 3] = Math.round(outAlpha * 255);
}
