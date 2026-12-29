import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';

import {
  CURVE_HEIGHT,
  CURVE_WIDTH,
  curveRange,
  encodePng,
  probeImage,
  renderEquityCurve,
} from '../src/curve.js';

/**
 * A chart is easy to get subtly wrong in a way nothing else notices: a colour profile written with
 * the wrong chunk type, a row offset one byte out, a curve that quietly plots the wrong point. None
 * of that throws — the file just opens as garbage or as a plausible picture of the wrong thing. So
 * these tests decode the PNG rather than trusting that it was produced, and then assert on pixels.
 */

/* An independent CRC implementation, deliberately not the one under test. */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};

/** Parse an 8-bit RGB PNG into pixels, checking every chunk's CRC and every filter byte on the way. */
function decodePng(buf) {
  assert.equal(
    buf.subarray(0, 8).toString('hex'),
    '89504e470d0a1a0a',
    'the file starts with the PNG signature',
  );

  let offset = 8;
  const chunks = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    const crc = buf.readUInt32BE(offset + 8 + length);
    assert.equal(crc, crc32(buf.subarray(offset + 4, offset + 8 + length)), `${type} chunk CRC`);
    chunks.push({ type, data });
    offset += 12 + length;
  }
  assert.equal(offset, buf.length, 'no trailing bytes after IEND');
  assert.deepEqual(chunks.map((c) => c.type), ['IHDR', 'IDAT', 'IEND']);

  const ihdr = chunks[0].data;
  const width = ihdr.readUInt32BE(0);
  const height = ihdr.readUInt32BE(4);
  assert.equal(ihdr[8], 8, 'bit depth');
  assert.equal(ihdr[9], 2, 'truecolour RGB');

  const raw = zlib.inflateSync(chunks[1].data);
  const stride = width * 3;
  assert.equal(raw.length, (stride + 1) * height, 'one filter byte plus three channels per row');
  for (let y = 0; y < height; y++) assert.equal(raw[y * (stride + 1)], 0, `row ${y} filter type`);

  const at = (x, y) => {
    const i = y * (stride + 1) + 1 + x * 3;
    return [raw[i], raw[i + 1], raw[i + 2]];
  };
  return { width, height, at };
}

const near = (a, b, tolerance = 10) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);

/** How many pixels in a column are close to a colour — enough to find a line without guessing its y. */
function columnHits(image, x, colour, tolerance) {
  const ys = [];
  for (let y = 0; y < image.height; y++) if (near(image.at(x, y), colour, tolerance)) ys.push(y);
  return ys;
}

const WHITE = [255, 255, 255];
const FRAME = [229, 231, 235];
const BAND = [238, 242, 255];
const UP = [16, 122, 72];
const DOWN = [185, 28, 28];
const BENCH = [100, 116, 139];

test('the encoder writes a real PNG, byte for byte', () => {
  const pixels = Buffer.from([
    255, 0, 0, 0, 255, 0,
    0, 0, 255, 9, 9, 9,
  ]);
  const image = decodePng(encodePng(2, 2, pixels));

  assert.equal(image.width, 2);
  assert.equal(image.height, 2);
  assert.deepEqual(image.at(0, 0), [255, 0, 0]);
  assert.deepEqual(image.at(1, 0), [0, 255, 0]);
  assert.deepEqual(image.at(0, 1), [0, 0, 255]);
  assert.deepEqual(image.at(1, 1), [9, 9, 9]);
});

test('the encoder refuses sizes and buffers that do not agree', () => {
  assert.throws(() => encodePng(0, 10, Buffer.alloc(0)), /bad image size/);
  assert.throws(() => encodePng(4.5, 10, Buffer.alloc(0)), /bad image size/);
  assert.throws(() => encodePng(2, 2, Buffer.alloc(11)), /expected 12 bytes/);
});

test('no points means no image, rather than an empty frame that reads as a flat week', () => {
  assert.equal(renderEquityCurve({ points: [] }), null);
  assert.equal(renderEquityCurve({}), null);
  assert.equal(renderEquityCurve({ points: [null, 'x', NaN, Infinity] }), null);
});

test('junk points are dropped and the rest are plotted in order', () => {
  const curve = renderEquityCurve({ points: [100, NaN, 102, undefined, 105, 104], base: 100 });
  assert.equal(curve.points, 4);
  assert.equal(curve.first, 100);
  assert.equal(curve.last, 104);
});

test('the default chart is small enough to post and correct in its dimensions', () => {
  const curve = renderEquityCurve({ points: [100, 101, 99, 103], base: 100 });
  const image = decodePng(curve.png);

  assert.equal(image.width, CURVE_WIDTH);
  assert.equal(image.height, CURVE_HEIGHT);
  assert.ok(curve.png.length < 40_000, `a few thousand bytes, got ${curve.png.length}`);
  assert.deepEqual(image.at(0, 0), FRAME, 'framed, so it does not float on a white client');
});

test('a gain is drawn green and a loss red, from the same numbers', () => {
  const rising = renderEquityCurve({ points: [500, 520, 540], base: 500 });
  const falling = renderEquityCurve({ points: [500, 480, 460], base: 500 });
  assert.equal(rising.up, true);
  assert.equal(falling.up, false);

  const up = decodePng(rising.png);
  const down = decodePng(falling.png);
  const x = CURVE_WIDTH - 40;
  assert.ok(columnHits(up, x, UP, 24).length > 0, 'the rising line is green');
  assert.equal(columnHits(up, x, DOWN, 24).length, 0, 'and not red');
  assert.ok(columnHits(down, x, DOWN, 24).length > 0, 'the falling line is red');
  assert.equal(columnHits(down, x, UP, 24).length, 0, 'and not green');
});

test('the log is drawn left to right, first point at the left edge', () => {
  const curve = renderEquityCurve({ points: [100, 110, 120], base: 100 });
  const image = decodePng(curve.png);
  const left = columnHits(image, 15, UP, 24);
  const middle = columnHits(image, Math.floor(CURVE_WIDTH / 2), UP, 24);
  const right = columnHits(image, CURVE_WIDTH - 16, UP, 24);

  assert.ok(left.length && middle.length && right.length, 'a pixel of line at each third');
  // y grows downward: a rising series must descend on the page.
  assert.ok(Math.min(...left) > Math.min(...middle), 'the earlier point is lower');
  assert.ok(Math.min(...middle) > Math.min(...right), 'the later point is higher');
});

test('one point is a dot in the middle, not a division by zero', () => {
  const curve = renderEquityCurve({ points: [575], base: 575 });
  const image = decodePng(curve.png);
  assert.equal(curve.points, 1);
  assert.ok(columnHits(image, Math.floor(CURVE_WIDTH / 2), UP, 30).length > 0);
});

test('the reported week is shaded, so "this week" is visible rather than inferred', () => {
  const points = [100, 101, 102, 103, 104, 105, 106];
  const image = decodePng(renderEquityCurve({ points, base: 100, weekFrom: 5 }).png);

  // Above the curve: nothing but background on the left, the band on the right.
  assert.deepEqual(image.at(20, 11), WHITE, 'left of the marker is plain background');
  assert.ok(near(image.at(CURVE_WIDTH - 40, 11), BAND), 'right of the marker is shaded');
});

test('no week marker means an unshaded chart', () => {
  const image = decodePng(renderEquityCurve({ points: [100, 101, 102], base: 100 }).png);
  assert.deepEqual(image.at(CURVE_WIDTH - 40, 11), WHITE);
});

test('a flat week is drawn mid-frame, not on the floor', () => {
  const curve = renderEquityCurve({ points: [575, 575, 575], base: 575 });
  const image = decodePng(curve.png);
  const ys = columnHits(image, Math.floor(CURVE_WIDTH / 2), UP, 40);
  assert.equal(curve.up, true);
  assert.ok(ys.length > 0);
  const middle = CURVE_HEIGHT / 2;
  assert.ok(Math.abs(ys[0] - middle) < 12, `the line sits near the middle, found y=${ys[0]}`);
});

test('the range is padded and always contains the starting equity', () => {
  const range = curveRange([200, 202, 201], 500);
  assert.ok(range.min < 200, 'padded below the lowest point');
  assert.ok(range.max > 500, 'and stretched to include the base it is measured against');

  const flat = curveRange([100, 100, 100]);
  assert.ok(flat.max > flat.min, 'a flat series still has a scale');
  assert.equal(curveRange([]), null);
});

test('a benchmark is drawn from the same origin, in slate rather than a verdict colour', () => {
  const bot = [500, 505, 510, 520];
  const bench = [500, 502, 504, 508];
  const curve = renderEquityCurve({ points: bot, bench, base: 500 });
  const image = decodePng(curve.png);
  const x = CURVE_WIDTH - 40;

  const grey = columnHits(image, x, BENCH, 24);
  const green = columnHits(image, x, UP, 24);
  assert.ok(grey.length > 0, 'the index is on the chart');
  assert.ok(green.length > 0, 'and so is the account');
  // y grows downward, so a smaller y is a higher line: the bot ended above the index here.
  assert.ok(Math.min(...grey) > Math.min(...green), 'the index sits below the bot at the right edge');

  assert.equal(curve.bench.points, 4, 'the index is a full series, not a single marker');
  assert.equal(curve.bench.first, 500, 'both lines start at the same dollar');
  assert.equal(curve.bench.up, true);
});

test('an index that ran further than the bot expands the frame instead of being clipped', () => {
  const curve = renderEquityCurve({ points: [500, 500, 500], bench: [500, 700, 900], base: 500 });
  const image = decodePng(curve.png);
  const grey = columnHits(image, CURVE_WIDTH - 40, BENCH, 24);

  assert.ok(grey.length > 0);
  assert.ok(grey[0] > 14, `the index line stays inside the padding, found y=${grey[0]}`);
  assert.ok(curve.range.max >= 900, 'the span was stretched to contain it');
  assert.equal(curve.up, true, 'a flat account is still not a loss');
});

test('a benchmark that does not cover the log is dropped, not stretched across it', () => {
  const curve = renderEquityCurve({ points: [100, 101, 102], bench: [100, 101], base: 100 });
  assert.equal(curve.bench, null, 'lengths disagree, so there is no comparison');
  const image = decodePng(curve.png);
  assert.equal(columnHits(image, CURVE_WIDTH - 40, BENCH, 24).length, 0, 'and nothing grey was drawn');
});

test('without a benchmark the chart is exactly what it was', () => {
  const curve = renderEquityCurve({ points: [100, 102, 104], base: 100 });
  assert.equal(curve.bench, null);
  const image = decodePng(curve.png);
  for (let x = 20; x < CURVE_WIDTH - 20; x += 7) {
    assert.equal(columnHits(image, x, BENCH, 12).length, 0, `no grey at x=${x}`);
  }
});

test('the probe image is a real PNG with a synthetic line', () => {
  const probe = probeImage();
  assert.equal(probe.contentType, 'image/png');
  assert.match(probe.filename, /\.png$/);
  const image = decodePng(probe.bytes);
  assert.equal(image.width, probe.width);
  assert.equal(image.height, probe.height);
});
