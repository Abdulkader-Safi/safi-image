# Colour profiles

**Depends on: decode. Issue #29.**

## What it does

`decode()` returns sRGB. If a file carries an RGB colour profile that is not sRGB, the pixels
are converted before the profile is dropped. There is no option for it.

Without this, a Display P3 photo kept its numbers and lost the profile that explained them.
Every later step read them as sRGB, and reds came out duller with no error.

## How

An RGB matrix profile is a tone curve per channel and a 3x3 matrix. Each pixel goes through
the curve to linear light, through the matrix to linear sRGB, and through the sRGB curve back
to 8 bits. Display P3, Adobe RGB and ProPhoto are all this kind.

The codec reads the profile and `decode()` applies it, the same split as EXIF orientation. It
runs last, so a preview only converts the pixels it kept.

| Format | Where the profile is |
|---|---|
| JPEG | `APP2` segments, possibly several, numbered |
| PNG | `iCCP`, compressed |
| WebP | `ICCP`, right after `VP8X` |
| TIFF | tag 34675 |

## Rules

- Colours outside sRGB are clipped per channel, as Little CMS does for these profiles.
- An image already tagged sRGB is left byte for byte alone. sRGB profiles round the standard
  slightly differently, so "is sRGB" means within one level.
- A damaged profile is ignored. The pixels are fine, and metadata never fails a decode.
- `decodePng`, `decodeJpeg` and the other codec functions return the stored numbers, as they
  do for orientation.

## Not covered

- CMYK, grey and lookup-table profiles. They need a full colour engine, and are ignored.
- PNG `gAMA`, `cHRM` and `cICP`, and profiles inside BMP or GIF.
- Writing a profile. Output is sRGB and untagged.

## Acceptance

- P3 fixtures in all four formats match Little CMS to within one level.
- A profile cut at any point leaves the pixels as they were.
