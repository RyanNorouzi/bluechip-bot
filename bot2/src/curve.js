/**
 * Bot 2 — a small equity curve for the weekly digest.
 *
 * The digest is read on a lock screen. Numbers answer "how much", but the shape answers the
 * question people actually have — is the record drifting, flat, or falling off a cliff — and it
 * does so without a table of daily returns.
 *
 * Three constraints shaped this file:
 *
 *   1. **No dependencies.** The project ships with an empty `dependencies` block on purpose: a
 *      paper bot that pulls a tree of packages to draw a line is a supply chain for no reason.
 *      So the PNG is written here — 8-bit RGB, one IDAT chunk, `zlib` for the only thing that
 *      actually needs a library.
 *   2. **The image must stand on its own.** A curve with no reference point is a squiggle, so the
 *      starting equity is drawn as a dotted line: above it is a gain, below it a loss. The last
 *      interval is shaded, so "this week" is visible rather than inferred.
 *   3. **A return only means something next to what else you could have owned.** So an optional
 *      benchmark rides alongside: the same starting money held in the index, drawn as a thin grey
 *      line from the identical origin. Not the index's price — a $575 account cannot buy a $600
 *      share, and a price axis would make the bot's line unreadable. Both series are therefore in
 *      dollars of the same account, which is the only comparison a glance can settle.
 *   4. **Nothing here knows about notifications or the log.** Points in, PNG out — which is what
 *      lets the geometry be tested by decoding pixels instead of by eyeballing a screenshot.
 */

import zlib from 'node:zlib';

export const CURVE_WIDTH = 480;
export const CURVE_HEIGHT = 160;

const BG = [255, 255, 255];
const FRAME = [229, 231, 235];
const REF = [203, 213, 225];
const BAND = [238, 242, 255];
const BAND_EDGE = [199, 210, 254];
const UP = [16, 122, 72];
const DOWN = [185, 28, 28];
/** The benchmark: slate, thin, and deliberately never green or red — it is context, not a verdict. */
const BENCH = [100, 116, 139];

const PAD = 14;
const PAD_TOP = 16;
const PAD_BOTTOM = 16;

const clamp01 = (n) => (n < 0 ? 0 : n > 1 ? 1 : n);

/* ───────────────────────────── PNG encoding ───────────────────────────── */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/**
 * An 8-bit truecolour PNG. Each scanline is prefixed with filter type 0 (none): the image is tiny
 * and mostly flat, so a predictor would buy a few hundred bytes at the cost of code that can be
 * wrong.
 */
export function encodePng(width, height, rgb) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`bad image size ${width}×${height}`);
  }
  const stride = width * 3;
  if (rgb.length !== stride * height) {
    throw new Error(`expected ${stride * height} bytes of pixels, got ${rgb.length}`);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // colour type: truecolour RGB
  ihdr[10] = 0; // deflate
  ihdr[11] = 0; // adaptive filtering
  ihdr[12] = 0; // no interlace

  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgb.subarray(y * stride, y * stride + stride), y * (stride + 1) + 1);
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ───────────────────────────────── canvas ─────────────────────────────── */

class Canvas {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.pixels = Buffer.alloc(width * height * 3);
    this.fill(BG);
  }

  fill([r, g, b]) {
    for (let i = 0; i < this.pixels.length; i += 3) {
      this.pixels[i] = r;
      this.pixels[i + 1] = g;
      this.pixels[i + 2] = b;
    }
  }

  blend(x, y, [r, g, b], alpha) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return;
    const a = clamp01(alpha);
    if (a <= 0) return;
    const i = (y * this.width + x) * 3;
    this.pixels[i] = Math.round(this.pixels[i] + (r - this.pixels[i]) * a);
    this.pixels[i + 1] = Math.round(this.pixels[i + 1] + (g - this.pixels[i + 1]) * a);
    this.pixels[i + 2] = Math.round(this.pixels[i + 2] + (b - this.pixels[i + 2]) * a);
  }

  rect(x0, y0, x1, y1, colour, alpha = 1) {
    const xs = Math.max(0, Math.min(x0, x1));
    const xe = Math.min(this.width - 1, Math.max(x0, x1));
    const ys = Math.max(0, Math.min(y0, y1));
    const ye = Math.min(this.height - 1, Math.max(y0, y1));
    for (let y = ys; y <= ye; y++) for (let x = xs; x <= xe; x++) this.blend(x, y, colour, alpha);
  }

  /** A disc with a one-pixel feathered edge, which is what keeps a diagonal from looking stepped. */
  dot(cx, cy, radius, colour, alpha = 1) {
    const r = radius + 0.5;
    for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++) {
      for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
        const d = Math.hypot(x - cx, y - cy);
        this.blend(x, y, colour, clamp01(r - d) * alpha);
      }
    }
  }

  line(x0, y0, x1, y1, radius, colour, alpha = 1) {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2));
    for (let i = 0; i <= steps; i++) {
      const t = i / steps;
      this.dot(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, radius, colour, alpha);
    }
  }

  dashed(x0, y0, x1, y1, dash, gap, colour, alpha = 1) {
    const length = Math.hypot(x1 - x0, y1 - y0);
    if (length === 0) return;
    const step = dash + gap;
    for (let d = 0; d < length; d += step) {
      const t0 = d / length;
      const t1 = Math.min(1, (d + dash) / length);
      this.line(
        x0 + (x1 - x0) * t0,
        y0 + (y1 - y0) * t0,
        x0 + (x1 - x0) * t1,
        y0 + (y1 - y0) * t1,
        0,
        colour,
        alpha,
      );
    }
  }

  toPng() {
    return encodePng(this.width, this.height, this.pixels);
  }
}

/* ──────────────────────────────── the chart ────────────────────────────── */

/** Numeric equity points only, in order. A missing session is not a gap to interpolate — it is absent. */
export function cleanPoints(points) {
  return (points ?? [])
    .map((p) => (typeof p === 'number' ? p : Number(p?.equity)))
    .filter((v) => Number.isFinite(v));
}

/**
 * The vertical span, padded so the line never touches the frame, and expanded to include the
 * starting equity and any benchmark: without that, a week that ended exactly where it started
 * would look like a rise, and a benchmark that ran further than the bot would be clipped — which
 * would hide exactly the thing it was added to show.
 */
export function curveRange(values, base = null, extra = []) {
  const all = cleanPoints(values)
    .concat(cleanPoints(extra))
    .concat(Number.isFinite(base) ? [base] : []);
  if (!all.length) return null;
  let min = Math.min(...all);
  let max = Math.max(...all);
  if (max - min < 1e-9) {
    // A flat series has no inherent scale; give it one so the line lands mid-frame, not on the floor.
    const pad = Math.max(Math.abs(max) * 0.005, 0.5);
    min -= pad;
    max += pad;
  } else {
    const pad = (max - min) * 0.12;
    min -= pad;
    max += pad;
  }
  return { min, max };
}

/**
 * Draw the curve.
 *
 * `weekFrom` is the index of the last point at or before the digest's window started; everything
 * to its right is shaded, so the week the message is about is the visibly newer part of the line.
 *
 * `bench` is the same length as `points` and indexed by session, because a benchmark that does not
 * cover a date the bot traded would compare two different windows. A mismatched series is dropped
 * rather than stretched over the gap: half a comparison is worse than none.
 */
export function renderEquityCurve({
  points = [],
  bench = null,
  base = null,
  weekFrom = null,
  width = CURVE_WIDTH,
  height = CURVE_HEIGHT,
} = {}) {
  const values = cleanPoints(points);
  if (!values.length) return null;

  const benchValues = bench == null ? [] : cleanPoints(bench);
  const hasBench = benchValues.length === values.length && values.length > 1;

  const range = curveRange(values, base, hasBench ? benchValues : []);
  const canvas = new Canvas(width, height);
  const left = PAD;
  const right = width - PAD - 1;
  const top = PAD_TOP;
  const bottom = height - PAD_BOTTOM;

  const xAt = (i) =>
    values.length === 1 ? (left + right) / 2 : left + (i * (right - left)) / (values.length - 1);
  const yAt = (v) => bottom - ((v - range.min) / (range.max - range.min)) * (bottom - top);

  const first = values[0];
  const last = values[values.length - 1];
  const up = last >= (Number.isFinite(base) ? base : first);
  const stroke = up ? UP : DOWN;

  // The window being reported on, shaded before anything is drawn on top of it.
  const marker = Number.isInteger(weekFrom) && weekFrom > 0 && weekFrom < values.length ? weekFrom : null;
  if (marker !== null) {
    const x = Math.round(xAt(marker));
    canvas.rect(x, top - 6, right, bottom + 6, BAND);
    canvas.rect(x, top - 6, x, bottom + 6, BAND_EDGE);
  }

  // Area under the line, faint enough that a dark client still reads it as white. Painted column
  // by column: a segment-at-a-time fill tints the shared columns twice and leaves visible stripes.
  const span = values.length - 1;
  for (let x = left; x <= right; x++) {
    const pos = span === 0 ? 0 : ((x - left) / (right - left)) * span;
    const i = Math.min(span, Math.floor(pos));
    const j = Math.min(span, i + 1);
    const v = values[i] + (values[j] - values[i]) * (pos - i);
    const y = Math.round(yAt(v));
    for (let yy = y + 1; yy <= bottom; yy++) canvas.blend(x, yy, stroke, 0.09);
  }

  // The starting equity: the line that makes "up" mean something. Dotted, so it reads as a grid
  // line rather than as a second series once a benchmark is on the chart.
  if (Number.isFinite(base)) {
    const y = Math.round(yAt(base));
    canvas.dashed(left, y, right, y, 2, 4, REF, 0.95);
  }

  // The benchmark, under the bot's line so the account it belongs to always reads on top.
  if (hasBench) {
    for (let i = 0; i < benchValues.length - 1; i++) {
      canvas.line(xAt(i), yAt(benchValues[i]), xAt(i + 1), yAt(benchValues[i + 1]), 0.95, BENCH, 0.9);
    }
    canvas.dot(xAt(benchValues.length - 1), yAt(benchValues[benchValues.length - 1]), 1.8, BENCH, 0.9);
  }

  for (let i = 0; i < values.length - 1; i++) {
    canvas.line(xAt(i), yAt(values[i]), xAt(i + 1), yAt(values[i + 1]), 1.15, stroke);
  }
  if (values.length === 1) canvas.dot(xAt(0), yAt(values[0]), 1.6, stroke);

  const end = { x: xAt(values.length - 1), y: yAt(last) };
  canvas.dot(end.x, end.y, 3.4, [255, 255, 255]);
  canvas.dot(end.x, end.y, 2.4, stroke);

  // A hairline frame: on a white chat background the image would otherwise float.
  canvas.rect(0, 0, width - 1, 0, FRAME);
  canvas.rect(0, height - 1, width - 1, height - 1, FRAME);
  canvas.rect(0, 0, 0, height - 1, FRAME);
  canvas.rect(width - 1, 0, width - 1, height - 1, FRAME);

  return {
    png: canvas.toPng(),
    width,
    height,
    points: values.length,
    first,
    last,
    base: Number.isFinite(base) ? base : first,
    up,
    bench: hasBench
      ? {
          points: benchValues.length,
          first: benchValues[0],
          last: benchValues[benchValues.length - 1],
          up: benchValues[benchValues.length - 1] >= benchValues[0],
        }
      : null,
    range: { min: range.min, max: range.max },
  };
}

/**
 * A throwaway upward line for the channel probe. Deliberately synthetic and obviously not a live
 * result: its job is to make the service accept a multipart upload, before a real week depends on
 * it doing so.
 */
export function probeImage() {
  const points = Array.from({ length: 24 }, (_, i) => 100 + Math.sin(i / 3) * 2 + i * 0.6);
  const curve = renderEquityCurve({ points, base: points[0], weekFrom: 17, width: 360, height: 120 });
  return {
    filename: 'bot2-channel-test.png',
    contentType: 'image/png',
    bytes: curve.png,
    width: curve.width,
    height: curve.height,
  };
}
