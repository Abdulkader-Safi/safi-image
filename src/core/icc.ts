/**
 * Convert pixels from an embedded RGB colour profile to sRGB. See features/colour-profiles.md.
 *
 * RawImage carries no profile, so everything after decode() reads its numbers as sRGB. A
 * Display P3 photo has to be converted before the profile is dropped, or its colours shift.
 *
 * Matrix profiles only: a curve per channel, then a 3x3 matrix. That is Display P3, Adobe
 * RGB, ProPhoto and practically every camera and monitor profile. A profile built on lookup
 * tables (CMYK, most printers) needs a full colour engine and is ignored, as before.
 */

import type { RawImage } from './image.ts';

interface Conversion {
  /** Per channel, 8-bit value to linear light. */
  curves: Float64Array[];
  /** Row-major, linear source RGB to linear sRGB. */
  matrix: number[];
}

/** XYZ (D50, the ICC connection space) to linear sRGB. */
const XYZ_TO_SRGB = [
  [3.1338561, -1.6168667, -0.4906146],
  [-0.9787684, 1.9161415, 0.033454],
  [0.0719453, -0.2289914, 1.4052427],
] as const;

/** Linear light to an sRGB byte. Fine enough that a step is a quarter of a level at worst. */
const STEPS = 16383;
let encodeTable: Uint8Array | undefined;

function srgbTable(): Uint8Array {
  return (encodeTable ??= Uint8Array.from({ length: STEPS + 1 }, (_, i) => {
    const v = i / STEPS;
    return Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055));
  }));
}

/**
 * Convert `image` to sRGB IN PLACE. Colours sRGB cannot show are clipped, alpha is untouched.
 *
 * A profile that is damaged, already sRGB, or not a matrix RGB profile changes nothing: the
 * pixels are fine, and a bad metadata block is not worth failing a decode over.
 */
export function convertToSrgb(image: RawImage, profile: Uint8Array): void {
  const conversion = readProfile(profile);
  if (conversion === undefined || isSrgb(conversion)) return;

  const { data } = image;
  const [red, green, blue] = conversion.curves as [Float64Array, Float64Array, Float64Array];
  const [a, b, c, d, e, f, g, h, i] = conversion.matrix as [
    number, number, number, number, number, number, number, number, number,
  ];
  const table = srgbTable();

  for (let p = 0; p < data.length; p += 4) {
    const r = red[data[p]!]!;
    const n = green[data[p + 1]!]!;
    const u = blue[data[p + 2]!]!;
    data[p] = table[index(a * r + b * n + c * u)]!;
    data[p + 1] = table[index(d * r + e * n + f * u)]!;
    data[p + 2] = table[index(g * r + h * n + i * u)]!;
  }
}

function index(linear: number): number {
  return linear <= 0 ? 0 : linear >= 1 ? STEPS : (linear * STEPS + 0.5) | 0;
}

/**
 * Whether converting would change nothing worth changing. Most tagged files are sRGB, from
 * profiles that round it slightly differently, and those must come through byte for byte.
 */
function isSrgb({ curves, matrix }: Conversion): boolean {
  const table = srgbTable();
  return (
    matrix.every((v, i) => Math.abs(v - (i % 4 === 0 ? 1 : 0)) < 0.005) &&
    curves.every((curve) => curve.every((v, i) => Math.abs(table[index(v)]! - i) <= 1))
  );
}

function readProfile(bytes: Uint8Array): Conversion | undefined {
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // An RGB profile that connects through XYZ. Lab means lookup tables.
    if (text(view, 36) !== 'acsp' || text(view, 16) !== 'RGB ' || text(view, 20) !== 'XYZ ') return undefined;

    const tags = new Map<string, { at: number; size: number }>();
    const count = Math.min(view.getUint32(128), 100);
    for (let i = 0; i < count; i++) {
      const entry = 132 + i * 12;
      tags.set(text(view, entry), { at: view.getUint32(entry + 4), size: view.getUint32(entry + 8) });
    }

    const curves: Float64Array[] = [];
    const columns: number[][] = [];
    for (const channel of ['r', 'g', 'b']) {
      const colorant = tags.get(`${channel}XYZ`);
      const trc = tags.get(`${channel}TRC`);
      if (colorant === undefined || trc === undefined) return undefined;
      const curve = readCurve(view, trc.at);
      if (curve === undefined) return undefined;
      curves.push(curve);
      columns.push([8, 12, 16].map((o) => fixed(view, colorant.at + o)));
    }

    const matrix = XYZ_TO_SRGB.flatMap((row) =>
      columns.map((xyz) => row[0] * xyz[0]! + row[1] * xyz[1]! + row[2] * xyz[2]!),
    );
    return { curves, matrix };
  } catch {
    return undefined; // an offset past the end: a damaged profile
  }
}

/** A tone curve, sampled at the 256 values a channel can have. */
function readCurve(view: DataView, at: number): Float64Array | undefined {
  const type = text(view, at);
  let curve: (x: number) => number;

  if (type === 'curv') {
    const count = view.getUint32(at + 8);
    if (count === 0) curve = (x) => x;
    else if (count === 1) {
      const gamma = view.getUint16(at + 12) / 256;
      curve = (x) => x ** gamma;
    } else {
      curve = (x) => {
        const place = x * (count - 1);
        const low = Math.min(Math.floor(place), count - 2);
        const from = view.getUint16(at + 12 + low * 2);
        const to = view.getUint16(at + 14 + low * 2);
        return (from + (to - from) * (place - low)) / 65535;
      };
    }
  } else if (type === 'para') {
    const kind = view.getUint16(at + 8);
    const count = [1, 3, 4, 5, 7][kind];
    if (count === undefined) return undefined;
    const params = Array.from({ length: count }, (_, i) => fixed(view, at + 12 + i * 4));
    const [g = 1, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = params;
    // Kinds 1 and 2 break where aX + b reaches zero, and are flat below it. 3 and 4 give the
    // break as d and are linear below it.
    if (kind === 0) curve = (x) => x ** g;
    else if (kind <= 2) curve = (x) => (a * x + b >= 0 ? (a * x + b) ** g : 0) + c;
    else curve = (x) => (x >= d ? (a * x + b) ** g + e : c * x + f);
  } else {
    return undefined;
  }

  return Float64Array.from({ length: 256 }, (_, i) => {
    const v = curve(i / 255);
    return v > 0 ? Math.min(v, 1) : 0; // NaN from a nonsense curve lands on 0 too
  });
}

function text(view: DataView, at: number): string {
  return String.fromCharCode(view.getUint8(at), view.getUint8(at + 1), view.getUint8(at + 2), view.getUint8(at + 3));
}

/** s15Fixed16: ICC's signed fixed-point number. */
function fixed(view: DataView, at: number): number {
  return view.getInt32(at) / 65536;
}
