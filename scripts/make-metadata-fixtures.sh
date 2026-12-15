#!/usr/bin/env bash
# Regenerates the metadata test fixtures in
# crates/pixelpareto-core/tests/fixtures/metadata/.
#
# 1. Writes small metadata-free 16-bit RGB base TIFFs (24x16, little- and
#    big-endian) with a Rust test helper (tests/metadata_fixture_base.rs).
# 2. Uses exiftool to add Lightroom-like metadata: EXIF (camera, lens,
#    exposure, capture time with sub-seconds and offsets, serial numbers),
#    GPS, XMP (dc, xmp, photoshop, Iptc4xmpCore, aux, crs develop settings,
#    xmpMM history), IPTC-IIM and an ICC profile.
#
# All values are fictional. Requires cargo and exiftool (tested with 13.x).
# The committed fixtures are the reference; rerun only when changing them.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/crates/pixelpareto-core/tests/fixtures/metadata"
EXIFTOOL="${EXIFTOOL:-exiftool}"
command -v "$EXIFTOOL" >/dev/null || { echo "exiftool not found" >&2; exit 1; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

(cd "$ROOT" && PIXELPARETO_FIXTURE_OUT="$TMP" cargo test -q -p pixelpareto-core \
  --test metadata_fixture_base -- --ignored --exact write_base_tiffs >/dev/null)

mkdir -p "$OUT"

# Metadata shared by all decorated fixtures.
COMMON=(
  -q -m -overwrite_original
  # EXIF IFD0
  -IFD0:Make="Fictional Optics"
  -IFD0:Model="Fictional Optics FX-1"
  -IFD0:Software="Fictional Raw Developer 1.0"
  -IFD0:ModifyDate="2024:06:02 09:00:00"
  -IFD0:Artist="Erika Example"
  -IFD0:Copyright="(c) 2024 Erika Example"
  -IFD0:ImageDescription="Lighthouse at dusk"
  # Exif IFD
  -ExifIFD:ExposureTime=1/250
  -ExifIFD:FNumber=5.6
  -ExifIFD:ISO=400
  -ExifIFD:FocalLength=35
  -ExifIFD:ExposureProgram#=1
  -ExifIFD:ExposureCompensation=-1/3
  -ExifIFD:DateTimeOriginal="2024:06:01 18:22:05"
  -ExifIFD:SubSecTimeOriginal=31
  -ExifIFD:OffsetTimeOriginal=+02:00
  -ExifIFD:CreateDate="2024:06:01 18:22:05"
  -ExifIFD:SubSecTimeDigitized=31
  -ExifIFD:OffsetTimeDigitized=+02:00
  -ExifIFD:OffsetTime=+02:00
  -ExifIFD:LensMake="Fictional Optics"
  -ExifIFD:LensModel="Fictional 35mm F1.8"
  "-ExifIFD:LensInfo=35 35 1.8 1.8"
  -ExifIFD:SerialNumber=FX1-000042
  -ExifIFD:LensSerialNumber=L35-000007
  -ExifIFD:UserComment="Fictional test image"
  # GPS (a point in the open Pacific Ocean)
  -GPS:GPSVersionID=2.3.0.0
  -GPS:GPSLatitude=12.3456 -GPS:GPSLatitudeRef=N
  -GPS:GPSLongitude=123.4567 -GPS:GPSLongitudeRef=W
  -GPS:GPSAltitude=34 -GPS:GPSAltitudeRef=0
  # XMP
  -XMP-dc:Title="Lighthouse at dusk"
  -XMP-dc:Subject=lighthouse -XMP-dc:Subject=coast
  -XMP-dc:Rights="(c) 2024 Erika Example"
  -XMP-dc:Creator="Erika Example"
  -XMP-xmp:Rating=4
  -XMP-xmp:CreateDate="2024:06:01 18:22:05.31+02:00"
  -XMP-photoshop:City=Exampletown
  -XMP-photoshop:State=Northshire
  -XMP-photoshop:Country=Examplestan
  -XMP-iptcCore:Location=Harbour
  -XMP-iptcCore:CountryCode=XXA
  -XMP-aux:SerialNumber=FX1-000042
  -XMP-aux:LensSerialNumber=L35-000007
  -XMP-aux:Lens="Fictional 35mm F1.8"
  -XMP-exif:GPSLatitude=12.3456 -XMP-exif:GPSLongitude=-123.4567
  -XMP-exif:DateTimeOriginal="2024:06:01 18:22:05.31+02:00"
  -XMP-exif:ExifImageWidth=24 -XMP-exif:ExifImageHeight=16
  -XMP-tiff:ImageWidth=24 -XMP-tiff:ImageHeight=16
  -XMP-tiff:Make="Fictional Optics" -XMP-tiff:Model="Fictional Optics FX-1"
  -XMP-crs:ProcessVersion=15.4
  -XMP-crs:Exposure2012=+0.35
  -XMP-crs:Contrast2012=+10
  -XMP-crs:Highlights2012=-40
  -XMP-crs:HasSettings=True
  -XMP-xmpMM:DocumentID=xmp.did:00000000-0000-4000-8000-000000000001
  -XMP-xmpMM:DerivedFromDocumentID=xmp.did:00000000-0000-4000-8000-000000000000
  -XMP-xmpMM:HistoryAction=saved
  -XMP-xmpMM:HistoryWhen="2024:06:02 09:00:00+02:00"
  -XMP-xmpMM:HistorySoftwareAgent="Fictional Raw Developer 1.0"
  -XMP-xmpMM:HistoryChanged=/metadata
  # IPTC-IIM
  -IPTC:CodedCharacterSet=UTF8
  -IPTC:Keywords=lighthouse -IPTC:Keywords=coast
  -IPTC:By-line="Erika Example"
  -IPTC:CopyrightNotice="(c) 2024 Erika Example"
  -IPTC:City=Exampletown
  -IPTC:Sub-location=Harbour
  -IPTC:Province-State=Northshire
  -IPTC:Country-PrimaryLocationCode=XXA
  -IPTC:Country-PrimaryLocationName=Examplestan
)

# Little-endian, upright, ProPhoto profile, sRGB-ish EXIF color space.
cp "$TMP/base-le.tif" "$TMP/lr-le.tif"
"$EXIFTOOL" "${COMMON[@]}" \
  -IFD0:Orientation#=1 -ExifIFD:ColorSpace#=1 -InteropIndex=R98 \
  -XMP-tiff:Orientation#=1 \
  "-ICC_Profile<=$ROOT/assets/icc/ProPhoto-v2-magic.icc" \
  "$TMP/lr-le.tif"

# Big-endian, rotated (Orientation 6), uncalibrated color space, Adobe RGB profile.
cp "$TMP/base-be.tif" "$TMP/lr-be-rot6.tif"
"$EXIFTOOL" "${COMMON[@]}" \
  -IFD0:Orientation#=6 -ExifIFD:ColorSpace#=65535 -InteropIndex=R03 \
  -XMP-tiff:Orientation#=6 \
  "-ICC_Profile<=$ROOT/assets/icc/AdobeCompat-v2.icc" \
  "$TMP/lr-be-rot6.tif"

# No metadata besides the 300 dpi resolution of the base file.
cp "$TMP/base-le.tif" "$TMP/bare-le.tif"

for f in lr-le.tif lr-be-rot6.tif bare-le.tif; do
  cp "$TMP/$f" "$OUT/$f"
done
ls -l "$OUT"
