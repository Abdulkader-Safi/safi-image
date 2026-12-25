import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { decodeJpeg, encodeJpeg, readJpegIcc } from '../../src/core/codecs/jpeg.ts';
import { decodePng } from '../../src/core/codecs/png.ts';
import { decode, encode } from '../../src/core/dispatch.ts';
import { convertToSrgb } from '../../src/core/icc.ts';
import { createImage } from '../../src/core/image.ts';

// features/colour-profiles.md. The references come from Little CMS. It rounds in different
// places, so one level of difference is allowed here, unlike in the codec tests.

const DIR = new URL('../fixtures/icc/', import.meta.url).pathname;
const file = (name: string): Uint8Array => new Uint8Array(readFileSync(`${DIR}${name}`));

function within(actual: ArrayLike<number>, expected: ArrayLike<number>, limit: number, what: string): void {
  assert.equal(actual.length, expected.length, `${what}: size`);
  for (let i = 0; i < expected.length; i++) {
    const off = Math.abs(actual[i]! - expected[i]!);
    assert.ok(off <= limit, `${what}: byte ${i} is ${actual[i]}, expected ${expected[i]}`);
  }
}

for (const ext of ['png', 'jpg', 'webp', 'tiff']) {
  test(`a Display P3 ${ext} decodes to the sRGB colours Little CMS gives`, async () => {
    const img = await decode(file(`p3.${ext}`));
    within(img.data, file(`p3-${ext}.rgba`), 1, ext);
  });
}

test('the colours survive a round trip through a format with no profile', async () => {
  const out = await encode(await decode(file('p3.png')), 'webp', { lossless: true });
  within((await decode(out)).data, file('p3-png.rgba'), 1, 'webp');
});

test('a preview is converted too', async () => {
  const bytes = file('p3.jpg');
  const plain = decodeJpeg(bytes, { hintMaxLongEdge: 16 });
  convertToSrgb(plain, file('p3.icc'));
  assert.deepEqual(await decode(bytes, { hintMaxLongEdge: 16 }), plain);
});

test('an image tagged sRGB comes through byte for byte', async () => {
  const bytes = file('srgb.png');
  assert.deepEqual((await decode(bytes)).data, decodePng(bytes).data);
});

test('conversion leaves alpha alone', () => {
  const img = createImage(1, 1);
  img.data.set([200, 50, 50, 77]);
  convertToSrgb(img, file('p3.icc'));
  assert.equal(img.data[3], 77);
  assert.notEqual(img.data[0], 200);
});

// --- hand-made profiles --------------------------------------------------------------

const sRgbCurve = (x: number): number => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4);
const toByte = (v: number): number => Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));

/** A profile with sRGB's own primaries, so that only the tone curve does anything. */
function profileWith(curve: number[]): Uint8Array {
  const out = new Uint8Array(132 + 6 * 12 + 3 * 20 + curve.length);
  const view = new DataView(out.buffer);
  const text = (at: number, s: string): void => out.set([...s].map((c) => c.charCodeAt(0)), at);
  text(16, 'RGB XYZ ');
  text(36, 'acsp');
  view.setUint32(128, 6);
  const primaries = [
    [0.4360747, 0.2225045, 0.0139322],
    [0.3850649, 0.7168786, 0.0971045],
    [0.1430804, 0.0606169, 0.7141733],
  ];
  const curveAt = 204 + 60;
  ['r', 'g', 'b'].forEach((c, i) => {
    text(132 + i * 24, `${c}XYZ`);
    view.setUint32(136 + i * 24, 204 + i * 20);
    view.setUint32(140 + i * 24, 20);
    text(144 + i * 24, `${c}TRC`);
    view.setUint32(148 + i * 24, curveAt);
    view.setUint32(152 + i * 24, curve.length);
    primaries[i]!.forEach((v, k) => view.setInt32(204 + i * 20 + 8 + k * 4, Math.round(v * 65536)));
  });
  out.set(curve, curveAt);
  return out;
}

const u16 = (v: number): number[] => [(v >> 8) & 255, v & 255];
const s15 = (v: number): number[] => [...u16(Math.round(v * 65536) >> 16), ...u16(Math.round(v * 65536) & 65535)];
const curv = (...v: number[]): number[] => [0x63, 0x75, 0x72, 0x76, 0, 0, 0, 0, 0, 0, ...u16(v.length), ...v.flatMap(u16)];
const para = (kind: number, ...v: number[]): number[] => [0x70, 0x61, 0x72, 0x61, 0, 0, 0, 0, ...u16(kind), 0, 0, ...v.flatMap(s15)];

/** Every grey level through a profile. Neutral stays neutral, so one channel is enough. */
function greys(profile: Uint8Array): number[] {
  const img = createImage(256, 1);
  for (let i = 0; i < 256; i++) img.data.set([i, i, i, 255], i * 4);
  convertToSrgb(img, profile);
  return Array.from({ length: 256 }, (_, i) => img.data[i * 4]!);
}

const CURVES: [why: string, curve: number[], linear: (x: number) => number][] = [
  ['no entries: linear', curv(), (x) => x],
  ['one entry: a gamma', curv(Math.round(1.8 * 256)), (x) => x ** 1.8],
  ['a table', curv(0, 10000, 65535), (x) => (x < 0.5 ? x * 2 * 10000 : 10000 + (x * 2 - 1) * 55535) / 65535],
  ['parametric 0', para(0, 1.8), (x) => x ** 1.8],
  ['parametric 1', para(1, 2, 1.25, -0.25), (x) => Math.max(0, 1.25 * x - 0.25) ** 2],
  ['parametric 2', para(2, 2, 1, -0.1, 0.1), (x) => Math.max(0, x - 0.1) ** 2 + 0.1],
  ['parametric 3', para(3, 1.8, 0.9, 0.1, 0.2, 0.3), (x) => (x >= 0.3 ? (0.9 * x + 0.1) ** 1.8 : 0.2 * x)],
  ['parametric 4', para(4, 1.8, 0.8, 0.1, 0.2, 0.3, 0.1, 0.05), (x) => (x >= 0.3 ? (0.8 * x + 0.1) ** 1.8 + 0.1 : 0.2 * x + 0.05)],
];

for (const [why, curve, linear] of CURVES) {
  test(`reads a tone curve (${why})`, () => {
    within(greys(profileWith(curve)), Array.from({ length: 256 }, (_, i) => toByte(linear(i / 255))), 1, why);
  });
}

test("sRGB's own curve is recognised and changes nothing", () => {
  const identity = Array.from({ length: 256 }, (_, i) => i);
  const table = curv(...Array.from({ length: 1024 }, (_, i) => Math.round(65535 * sRgbCurve(i / 1023))));
  assert.deepEqual(greys(profileWith(table)), identity);
});

test('a profile that rounds sRGB a little differently also changes nothing', () => {
  const img = createImage(256, 1);
  for (let i = 0; i < 256; i++) img.data.set([i, 255 - i, 128, 255], i * 4);
  const before = img.data.slice();
  convertToSrgb(img, profileWith(para(3, 2.42, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045)));
  assert.deepEqual(img.data, before);
});

// --- profiles to ignore --------------------------------------------------------------

test('a profile we cannot use leaves the pixels alone', () => {
  const identity = Array.from({ length: 256 }, (_, i) => i);
  const good = profileWith(curv(256));
  assert.notDeepEqual(greys(good), identity, 'the control does convert');

  const patched = (at: number, s: string): Uint8Array => {
    const copy = good.slice();
    copy.set([...s].map((c) => c.charCodeAt(0)), at);
    return copy;
  };
  assert.deepEqual(greys(patched(16, 'CMYK')), identity, 'CMYK');
  assert.deepEqual(greys(patched(20, 'Lab ')), identity, 'lookup tables');
  assert.deepEqual(greys(patched(36, 'nope')), identity, 'not a profile');
  assert.deepEqual(greys(patched(144, 'xTRC')), identity, 'a missing curve');
  assert.deepEqual(greys(profileWith(para(9, 1))), identity, 'an unknown curve kind');
  for (let end = 0; end < good.length - 1; end += 3) {
    assert.deepEqual(greys(good.subarray(0, end)), identity, `cut at ${end}`);
  }
});

/** A JPEG carrying `parts` as numbered ICC segments, in the order given. */
function withSegments(parts: [seq: number, total: number, data: Uint8Array][]): Uint8Array {
  const jpeg = encodeJpeg(createImage(8, 8));
  const name = [...'ICC_PROFILE\0'].map((c) => c.charCodeAt(0));
  const app2 = parts.flatMap(([seq, total, data]) => [0xff, 0xe2, ...u16(data.length + 16), ...name, seq, total, ...data]);
  return new Uint8Array([...jpeg.subarray(0, 2), ...app2, ...jpeg.subarray(2)]);
}

test('a JPEG profile split over segments is joined by number, and needs all of them', () => {
  const a = new Uint8Array([1, 2, 3]);
  const b = new Uint8Array([4, 5]);
  assert.deepEqual(readJpegIcc(withSegments([[2, 2, b], [1, 2, a]])), new Uint8Array([1, 2, 3, 4, 5]));
  assert.equal(readJpegIcc(withSegments([[1, 2, a]])), undefined);
  assert.equal(readJpegIcc(withSegments([[1, 2, a], [1, 2, b]])), undefined);
  assert.equal(readJpegIcc(withSegments([])), undefined);
});

test('a PNG with a broken iCCP stream still decodes', async () => {
  const bytes = file('p3.png');
  const plain = decodePng(bytes).data;
  const at = Buffer.from(bytes).indexOf('iCCP');
  const view = new DataView(bytes.buffer, bytes.byteOffset);
  const length = view.getUint32(at - 4);
  bytes.fill(0xff, at + 4 + 20, at + 4 + length);
  const { crc32 } = await import('node:zlib');
  view.setUint32(at + 4 + length, crc32(bytes.subarray(at, at + 4 + length)));
  assert.deepEqual((await decode(bytes)).data, plain);
});
