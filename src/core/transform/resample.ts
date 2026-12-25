/**
 * The sampling kernels. See features/resampling.md.
 *
 * Written once, used by both resize and arbitrary-angle rotate: given a source image
 * and a fractional coordinate, what colour goes here. Same maths problem, same code.
 */

import { InvalidOptionError } from '../errors.ts';
import { createImage, DEFAULT_MAX_PIXELS, pixelsOf, type RawImage } from '../image.ts';

/**
 * The kernels, as data. The TYPE is derived from this rather than the other way round, so
 * the runtime check and the compile-time union cannot drift apart -- add a kernel here and
 * both follow. A hand-written validator list beside a hand-written union is two things to
 * keep in step, and one of them always loses.
 */
export const RESAMPLING = ['nearest', 'bilinear', 'lanczos3'] as const;

export type Resampling = (typeof RESAMPLING)[number];

/**
 * features/type-safety.md: "the types are for the developer at 3pm, the validation is for
 * production at 3am."
 *
 * This was missing, and the failure was silent, which is the bad kind. `resampling:
 * 'bicubic'` -- a real kernel, just not one this library has -- was accepted by resize and
 * rotate and quietly fell through to a default. The output was a perfectly good image
 * resampled with something other than what was asked for, and nothing said a word.
 *
 * It matters most at the trust boundary the pipeline is built for: a spec out of a settings
 * file (`{"resize":{"resampling":"bicubic"}}`) has no types in front of it, and "silently
 * ignore the field" is the worst available answer -- the only symptom is that the images
 * are a bit softer than whoever wrote the spec expected, forever.
 */
export function assertResampling(value: unknown, option: string): asserts value is Resampling {
  // The `typeof` half is an EQUIVALENT MUTANT at runtime and load-bearing anyway: deleting
  // it changes no behaviour, because `['nearest'].includes(42)` is already false, so 42,
  // null and {} all throw either way. It is here for the compiler -- `includes` takes a
  // string and `value` is unknown, so without it this does not build. Recorded because a
  // mutation run flags it as a survivor every time, and "survivor nobody explained" and
  // "survivor that is fine" look identical six months later.
  if (typeof value !== 'string' || !(RESAMPLING as readonly string[]).includes(value)) {
    throw new InvalidOptionError(option, value, `must be one of ${RESAMPLING.join(', ')}`);
  }
}

/**
 * A writable RGBA tuple. The public RGBA is readonly, but rotate samples millions of
 * pixels and must not allocate a tuple per pixel: a hundred million short-lived objects
 * would hand the frame budget to the GC (features/rotate.md).
 */
export type MutableRGBA = [r: number, g: number, b: number, a: number];

/** Lanczos lobes. 3 means a 6-tap footprint per axis. */
const LOBES = 3;

/**
 * Resize with a separable two-pass filter: horizontally into a temp, then vertically.
 *
 * Separable is not an optimisation detail, it is what makes Lanczos usable at all --
 * 36 taps per pixel become 6 + 6.
 */
export function resampleTo(
  src: RawImage,
  width: number,
  height: number,
  kernel: Resampling,
): RawImage {
  if (width === src.width && height === src.height) {
    return { width, height, data: src.data.slice() };
  }
  if (kernel === 'nearest') return resampleNearest(src, width, height);

  // Averaging non-premultiplied RGBA is wrong: a transparent pixel still carries an RGB
  // value (usually black), and averaging it in bleeds that into the neighbouring opaque
  // pixel -- a dark fringe around every soft edge. Most photos are fully opaque, so the
  // scan pays for itself by skipping both conversions on the common case.
  const alpha = hasAlpha(src);
  const source = alpha ? premultiply(src) : src;

  // Widening a very tall image builds a huge intermediate for a small output. When it would
  // pass the cap, go vertical first: if source and output both fit, one order always does.
  const widthFirst = width * src.height <= DEFAULT_MAX_PIXELS;
  const half = widthFirst
    ? resample1D(source, width, src.height, kernel, true)
    : resample1D(source, src.width, height, kernel, false);
  const out = resample1D(half, width, height, kernel, !widthFirst);

  return alpha ? unpremultiply(out) : out;
}

/** Round and copy. No arithmetic on channel values at all. */
function resampleNearest(src: RawImage, width: number, height: number): RawImage {
  const out = createImage(width, height);
  const xRatio = src.width / width;
  const yRatio = src.height / height;
  const from = pixelsOf(src.data);
  const to = pixelsOf(out.data);

  for (let y = 0; y < height; y++) {
    const sy = Math.min(src.height - 1, Math.floor(y * yRatio));
    for (let x = 0; x < width; x++) {
      const sx = Math.min(src.width - 1, Math.floor(x * xRatio));
      to[y * width + x] = from[sy * src.width + sx]!;
    }
  }
  return out;
}

/** The contiguous run of source samples behind one output position. */
interface Taps {
  first: number;
  weights: Float64Array;
}

/**
 * Resample along one axis.
 *
 * Weights are precomputed per output column (or row) and reused down the whole image.
 * Computing sinc() per pixel instead of per column is the single biggest performance
 * mistake available here, and the easiest to make.
 */
function resample1D(
  src: RawImage,
  width: number,
  height: number,
  kernel: Resampling,
  horizontal: boolean,
): RawImage {
  const out = createImage(width, height);
  const outLength = horizontal ? width : height;
  const srcLength = horizontal ? src.width : src.height;
  const taps = planTaps(srcLength, outLength, kernel);

  const from = src.data;
  const to = out.data;

  if (horizontal) {
    for (let y = 0; y < height; y++) {
      const row = y * src.width * 4;
      let o = y * width * 4;
      for (let x = 0; x < width; x++, o += 4) {
        const { first, weights } = taps[x]!;
        let red = 0;
        let green = 0;
        let blue = 0;
        let alpha = 0;
        for (let i = 0, at = row + first * 4; i < weights.length; i++, at += 4) {
          const w = weights[i]!;
          red += from[at]! * w;
          green += from[at + 1]! * w;
          blue += from[at + 2]! * w;
          alpha += from[at + 3]! * w;
        }
        // Saturates on write: Lanczos legitimately produces -3 and 280.
        to[o] = red;
        to[o + 1] = green;
        to[o + 2] = blue;
        to[o + 3] = alpha;
      }
    }
    return out;
  }

  // Vertical: accumulate whole rows, so memory is read in order rather than by column.
  const stride = width * 4;
  const sum = new Float64Array(stride);
  for (let y = 0; y < height; y++) {
    const { first, weights } = taps[y]!;
    sum.fill(0);
    for (let i = 0; i < weights.length; i++) {
      const w = weights[i]!;
      const row = (first + i) * stride;
      for (let x = 0; x < stride; x++) sum[x] = sum[x]! + from[row + x]! * w;
    }
    to.set(sum, y * stride);
  }
  return out;
}

/**
 * Precompute the taps for every output position on one axis.
 *
 * The filter footprint widens when minifying (`scale < 1`), which is what stops
 * downscaling from aliasing. Plain bilinear reads its 4 nearest neighbours regardless,
 * so an 8x downscale never looks at 90% of the source: moire on fabric, jagged text,
 * sparkling detail. Widening the support to cover the whole source region being
 * averaged is the fix, and it is why this is not "just bilinear".
 */
function planTaps(srcLength: number, outLength: number, kernel: Resampling): Taps[] {
  const scale = outLength / srcLength;
  const support = kernel === 'lanczos3' ? LOBES : 1;
  // Minifying: stretch the footprint so every source pixel in the region contributes.
  const filterScale = scale < 1 ? 1 / scale : 1;
  const radius = support * filterScale;

  const plan: Taps[] = [];

  for (let o = 0; o < outLength; o++) {
    // Sample from pixel centres, so the mapping stays symmetric and does not drift.
    const centre = (o + 0.5) / scale - 0.5;
    const first = Math.max(0, Math.ceil(centre - radius));
    const last = Math.min(srcLength - 1, Math.floor(centre + radius));

    const weights = new Float64Array(Math.max(0, last - first + 1));
    let total = 0;

    for (let i = first; i <= last; i++) {
      const weight = weigh((i - centre) / filterScale, kernel);
      weights[i - first] = weight;
      total += weight;
    }

    // Normalise, so the taps always sum to 1 even where the footprint hangs off the
    // edge. Without this the border darkens (or lightens) visibly.
    if (total === 0) {
      plan.push({ first: Math.min(srcLength - 1, Math.max(0, Math.round(centre))), weights: Float64Array.of(1) });
    } else {
      plan.push({ first, weights: weights.map((w) => w / total) });
    }
  }

  return plan;
}

function weigh(x: number, kernel: Resampling): number {
  const d = Math.abs(x);
  if (kernel === 'bilinear') return d < 1 ? 1 - d : 0;
  // lanczos3
  if (d === 0) return 1;
  if (d >= LOBES) return 0;
  return (LOBES * Math.sin(Math.PI * d) * Math.sin((Math.PI * d) / LOBES)) / (Math.PI * Math.PI * d * d);
}

/** Cheap scan: most photos are fully opaque and can skip premultiply entirely. */
export function hasAlpha(img: RawImage): boolean {
  for (let i = 3; i < img.data.length; i += 4) {
    if (img.data[i] !== 255) return true;
  }
  return false;
}

export function premultiply(img: RawImage): RawImage {
  const out = createImage(img.width, img.height);
  for (let i = 0; i < img.data.length; i += 4) {
    const a = img.data[i + 3]! / 255;
    out.data[i] = img.data[i]! * a;
    out.data[i + 1] = img.data[i + 1]! * a;
    out.data[i + 2] = img.data[i + 2]! * a;
    out.data[i + 3] = img.data[i + 3]!;
  }
  return out;
}

export function unpremultiply(img: RawImage): RawImage {
  const out = createImage(img.width, img.height);
  for (let i = 0; i < img.data.length; i += 4) {
    const a = img.data[i + 3]!;
    if (a === 0) {
      // Nothing to recover: the colour was multiplied to nothing. Leave it clear.
      continue;
    }
    const scale = 255 / a;
    out.data[i] = img.data[i]! * scale;
    out.data[i + 1] = img.data[i + 1]! * scale;
    out.data[i + 2] = img.data[i + 2]! * scale;
    out.data[i + 3] = a;
  }
  return out;
}

/**
 * Sample one fractional coordinate. Used by arbitrary-angle rotate, whose mapping is
 * not axis-aligned and so cannot use the separable path above.
 *
 * Outside the source is transparent, not a smeared edge pixel: rotate's new corners
 * genuinely have no source (features/rotate.md).
 */
export function sampleAt(
  src: RawImage,
  x: number,
  y: number,
  kernel: Resampling,
  out: MutableRGBA,
): MutableRGBA {
  if (kernel === 'nearest') {
    const sx = Math.round(x);
    const sy = Math.round(y);
    if (sx < 0 || sy < 0 || sx >= src.width || sy >= src.height) return clear(out);
    const at = (sy * src.width + sx) * 4;
    out[0] = src.data[at]!;
    out[1] = src.data[at + 1]!;
    out[2] = src.data[at + 2]!;
    out[3] = src.data[at + 3]!;
    return out;
  }

  const radius = kernel === 'lanczos3' ? LOBES : 1;
  let red = 0;
  let green = 0;
  let blue = 0;
  let alpha = 0;
  let total = 0;

  for (let sy = Math.ceil(y - radius); sy <= Math.floor(y + radius); sy++) {
    if (sy < 0 || sy >= src.height) continue;
    const wy = weigh(sy - y, kernel);
    if (wy === 0) continue;

    for (let sx = Math.ceil(x - radius); sx <= Math.floor(x + radius); sx++) {
      if (sx < 0 || sx >= src.width) continue;
      const weight = wy * weigh(sx - x, kernel);
      if (weight === 0) continue;

      const at = (sy * src.width + sx) * 4;
      // Premultiplied, so the transparent fill outside the image cannot bleed its RGB
      // into the edge. This is where rotate's halo comes from if you skip it.
      const a = src.data[at + 3]! / 255;
      red += src.data[at]! * a * weight;
      green += src.data[at + 1]! * a * weight;
      blue += src.data[at + 2]! * a * weight;
      alpha += src.data[at + 3]! * weight;
      total += weight;
    }
  }

  if (total === 0 || alpha === 0) return clear(out);

  const norm = 1 / total;
  const a = alpha * norm;
  const unmul = 255 / a;

  out[0] = clamp(red * norm * unmul);
  out[1] = clamp(green * norm * unmul);
  out[2] = clamp(blue * norm * unmul);
  out[3] = clamp(a);
  return out;
}

function clamp(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function clear(out: MutableRGBA): MutableRGBA {
  out[0] = 0;
  out[1] = 0;
  out[2] = 0;
  out[3] = 0;
  return out;
}
