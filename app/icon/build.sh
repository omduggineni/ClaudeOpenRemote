#!/bin/sh
# Rebuild every Pinwheel icon asset from gen.py. Needs rsvg-convert, magick, iconutil.
set -e
cd "$(dirname "$0")"
python3 gen.py
rsvg-convert -w 512 pinwheel.svg -o icon-512.png
rsvg-convert -w 192 pinwheel.svg -o icon-192.png
rsvg-convert -w 32 pinwheel-favicon.svg -o favicon-32.png
# macOS .icns
rm -rf Pinwheel.iconset && mkdir Pinwheel.iconset
for s in 16 32 128 256 512; do
  d=$((s*2))
  rsvg-convert -w $s pinwheel-macos.svg -o Pinwheel.iconset/icon_${s}x${s}.png
  rsvg-convert -w $d pinwheel-macos.svg -o Pinwheel.iconset/icon_${s}x${s}@2x.png
done
iconutil -c icns Pinwheel.iconset -o Pinwheel.icns
rm -rf Pinwheel.iconset
# contact sheet: 512/192/64/32 on dark and light rows, plus mark + macOS tile
T=.preview-tmp; rm -rf $T; mkdir $T
rsvg-convert -w 64 pinwheel.svg -o $T/64.png
rsvg-convert -w 32 pinwheel.svg -o $T/32.png
rsvg-convert -w 160 pinwheel-mark.svg -o $T/mark.png
rsvg-convert -w 32 pinwheel-mark.svg -o $T/mark32.png
rsvg-convert -w 192 pinwheel-macos.svg -o $T/mac.png
row() { # $1 bg
  magick -size 1400x560 xc:"$1" \
    icon-512.png -geometry +24+24 -composite \
    icon-192.png -geometry +560+184 -composite \
    $T/64.png -geometry +780+248 -composite \
    $T/32.png -geometry +870+264 -composite \
    favicon-32.png -geometry +930+264 -composite \
    $T/mark.png -geometry +990+200 -composite \
    $T/mark32.png -geometry +1170+264 -composite \
    $T/mac.png -geometry +1200+184 -composite "$2"
}
row "#181819" $T/dark.png
row "#F2F2F0" $T/light.png
magick $T/dark.png $T/light.png -append preview.png
rm -rf "$T"
