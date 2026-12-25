#!/usr/bin/env bash
# Regenerates the colour profile fixtures. ImageMagick converts with Little CMS, so the .rgba
# files are a second opinion on the colour maths.
#
# p3.icc and srgb.icc are the compact profiles sharp ships, from
# github.com/saucecontrol/Compact-ICC-Profiles (CC0).
set -euo pipefail
cd "$(dirname "$0")"

# -profile on an untagged image only attaches the profile. So these are raw noise read as P3,
# and many of the colours are outside sRGB and have to be clipped.
for c in 1 2 3; do magick -size 32x24 -seed $c xc:gray50 +noise Random -colorspace Gray "c$c.png"; done
magick c1.png c2.png c3.png -set colorspace sRGB -combine -depth 8 -strip PNG24:source.png
for ext in png tiff webp jpg; do
  magick source.png -profile p3.icc -quality 95 -define webp:lossless=true -compress LZW "p3.${ext}"
  magick "p3.${ext}" -profile srgb.icc -alpha set -depth 8 "RGBA:p3-${ext}.rgba"
done
magick source.png -profile srgb.icc srgb.png
rm source.png c1.png c2.png c3.png
