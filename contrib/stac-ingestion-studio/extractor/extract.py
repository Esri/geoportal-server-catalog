"""Read a single staged file; never fetch URLs, publish or invent missing metadata."""
import datetime
import base64
import io
import json
import math
import pathlib
import re
import subprocess
import sys
import tempfile

from camera_metadata import oriented_camera

PROJECTION = "https://stac-extensions.github.io/projection/v1.1.0/schema.json"
RASTER = "https://stac-extensions.github.io/raster/v1.1.0/schema.json"
POINTCLOUD = "https://stac-extensions.github.io/pointcloud/v1.0.0/schema.json"
FILE = "https://stac-extensions.github.io/file/v2.1.0/schema.json"
VIDEO = "https://stac-extensions.github.io/video/v1.0.0/schema.json"
MAX_PHOTO_PIXELS = 250_000_000
MONTHS = {name: number for number, name in enumerate(
    ("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"), 1)}
DATE_YEAR = r"(?:19|20)\d{2}"
# ASCII-only so Unicode digits and case-folding look-alikes never reach int() or the rendered timestamp.
FILENAME_FLAGS = re.IGNORECASE | re.ASCII
DATE_MONTH_NAME = (
    r"(?P<name>jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?"
    r"|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])")
DATE_GAP = r"[-_ .,]*"
DATE_ORDINAL = r"(?:st|nd|rd|th)?"
# A zone needs a real offset (so a "-0002" burst counter is not one) and a 12-hour clock marker blocks inference.
TIME_ZONE = (
    r"(?:(?P<z>z)(?![a-z])|[_ -]?(?P<utc>utc|gmt)(?![a-z])"
    r"|(?P<offset>\+(?:0\d|1[0-4]):?(?:00|15|30|45)|-(?:0\d|1[0-2]):?(?:00|15|30|45)))?"
    r"(?![ _.]?[ap]\.?m(?![a-z]))(?!\d)")
TIME_JOIN = r"(?:T|[_ -]{1,2}|[ _]at[ _])"
# Each form yields (year, month, day-or-None) readings; a numeric day/month order that cannot be told apart yields two.
FILENAME_DATE_FORMS = tuple((re.compile(pattern, FILENAME_FLAGS), reader) for pattern, reader in (
    (rf"(?<!\d)(?P<year>{DATE_YEAR})(?P<sep>[-_])(?P<month>\d{{1,2}})(?P=sep)(?P<day>\d{{1,2}})(?!\d)", "ymd"),
    (rf"(?<!\d)(?P<year>{DATE_YEAR})(?P<sep>[.:])(?P<month>\d{{2}})(?P=sep)(?P<day>\d{{2}})(?!\d)", "ymd"),
    (rf"(?<!\d)(?P<year>{DATE_YEAR})(?P<month>\d{{2}})(?P<day>\d{{2}})", "ymd"),
    (rf"(?<!\d)(?P<first>\d{{1,2}})(?P<sep>[-_.])(?P<second>\d{{1,2}})(?P=sep)(?P<year>{DATE_YEAR})(?!\d)", "order"),
    (rf"(?<!\d)(?P<first>\d{{2}})(?P<second>\d{{2}})(?P<year>{DATE_YEAR})(?!\d)", "order"),
    (rf"(?<!\d)(?P<day>\d{{1,2}})(?!\d){DATE_ORDINAL}{DATE_GAP}{DATE_MONTH_NAME}{DATE_GAP}"
     rf"(?P<year>{DATE_YEAR})(?!\d)", "ymd"),
    (rf"(?<![a-z]){DATE_MONTH_NAME}{DATE_GAP}(?P<day>\d{{1,2}})(?!\d){DATE_ORDINAL}{DATE_GAP}"
     rf"(?P<year>{DATE_YEAR})(?!\d)", "ymd"),
    (rf"(?<!\d)(?P<year>{DATE_YEAR}){DATE_GAP}{DATE_MONTH_NAME}{DATE_GAP}(?P<day>\d{{1,2}})(?!\d)", "ymd"),
    (rf"(?<![a-z]){DATE_MONTH_NAME}{DATE_GAP}(?P<year>{DATE_YEAR})(?!\d)", "ymd"),
    (rf"(?<!\d)(?P<year>{DATE_YEAR}){DATE_GAP}{DATE_MONTH_NAME}", "ymd"),
    (rf"(?<!\d)(?P<year>{DATE_YEAR})[-_.](?P<month>\d{{2}})(?!\d|[-_.:]\d)", "ymd"),
))
# Tried in order at the end of a full date; compact HHMM needs T or no separator because "_0002" is a counter.
FILENAME_TIME_FORMS = tuple(re.compile(pattern, FILENAME_FLAGS) for pattern in (
    rf"{TIME_JOIN}(?P<hour>\d{{2}})(?P<ts>[:._-])(?P<minute>\d{{2}})(?P=ts)(?P<second>\d{{2}})"
    rf"(?:[.,](?P<fraction>\d{{1,9}}))?{TIME_ZONE}",
    rf"{TIME_JOIN}?(?P<hour>\d{{2}})(?P<minute>\d{{2}})(?P<second>\d{{2}})"
    rf"(?:[.,](?P<fraction>\d{{1,9}})|(?P<attached>\d{{3}}|\d{{6}}))?{TIME_ZONE}",
    rf"{TIME_JOIN}(?P<hour>\d{{2}})(?P<ts>[:._-])(?P<minute>\d{{2}})(?!(?P=ts)\d){TIME_ZONE}",
    rf"T?(?P<hour>\d{{2}})(?P<minute>\d{{2}}){TIME_ZONE}",
))

def preview(image, result, method):
    output = io.BytesIO()
    # Public previews must not carry unreviewed source EXIF or text chunks.
    image.info.clear()
    image.save(output, format="PNG")
    data = output.getvalue()
    if len(data) > 300 * 1024:
        raise ValueError("Preview exceeds 300 KiB")
    result["thumbnail"] = {"data": base64.b64encode(data).decode("ascii"),
                           "width": image.width, "height": image.height, "method": method}


def raster_preview(image, result):
    import numpy as np
    from PIL import Image
    from rasterio.enums import ColorInterp, Resampling
    colors = list(image.colorinterp)
    rgb = all(color in colors for color in (ColorInterp.red, ColorInterp.green, ColorInterp.blue))
    indexes = [colors.index(color) + 1 for color in (ColorInterp.red, ColorInterp.green, ColorInterp.blue)] if rgb else [1]
    ratio = min(1, 256 / max(image.width, image.height))
    width, height = max(1, round(image.width * ratio)), max(1, round(image.height * ratio))
    values = image.read(indexes, out_shape=(len(indexes), height, width), masked=True, resampling=Resampling.bilinear)
    if np.iscomplexobj(values):
        raise ValueError("Complex-valued rasters require a reviewed display recipe")
    valid = ~np.any(np.ma.getmaskarray(values), axis=0) & np.all(np.isfinite(values.data), axis=0)
    if not valid.any():
        raise ValueError("No valid pixels in the sampled preview")
    channels = []
    stretch = values.dtype != np.uint8
    for band in values.data:
        if stretch:
            low, high = np.percentile(band[valid], [2, 98])
            band = (band - low) * 255 / (high - low) if high > low else np.full(band.shape, 128)
        channels.append(np.clip(np.where(valid, band, 0), 0, 255).astype("uint8"))
    if not rgb:
        channels *= 3
    pixels = np.dstack([*channels, valid.astype("uint8") * 255])
    method = ("Source RGB" if rgb else "Band 1 grayscale") + ("; preview-only 2-98% stretch" if stretch else "; source uint8 values")
    preview(Image.fromarray(pixels), result, method + "; bilinear downsampling, transparent nodata")


def command(args, input=None, json_output=True):
    result = subprocess.run(args, input=input, capture_output=True, timeout=90, check=False)
    if result.returncode:
        raise ValueError(f"{pathlib.Path(args[0]).name} could not read this file (exit {result.returncode})")
    if len(result.stdout) > 8 * 1024 * 1024:
        raise ValueError("Extractor output exceeds 8 MiB")
    return json.loads(result.stdout) if json_output else None


def number(value):
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if math.isfinite(result) else None


def polygon(b):
    w, s, e, n = b
    return {"type": "Polygon", "coordinates": [[[w, s], [e, s], [e, n], [w, n], [w, s]]]}


def bounds(value):
    b = [float(v) for v in value]
    if (len(b) != 4 or not all(math.isfinite(v) for v in b)
            or not -180 <= b[0] <= b[2] <= 180 or not -90 <= b[1] <= b[3] <= 90
            or b[2] - b[0] > 180):
        raise ValueError("Unsupported geographic bounds, including antimeridian coverage")
    return b


def exif(path):
    entries = command(["exiftool", "-json", "-n", "-G1", "-u", str(path)])
    if len(entries) != 1 or entries[0].get("ExifTool:Error"):
        raise ValueError("ExifTool could not extract metadata")
    return entries[0]


def first(tags, *keys):
    for key in keys:
        if tags.get(key) is not None:
            return tags[key]
    return None


def acquisition(tags):
    # EXIF local wall time needs an explicit timezone; filesystem dates are not acquisition dates.
    gps = tags.get("Composite:GPSDateTime")
    raw = gps or first(tags, "Composite:SubSecDateTimeOriginal", "EXIF:DateTimeOriginal",
                       "ExifIFD:DateTimeOriginal", "Keys:CreationDate")
    if not isinstance(raw, str):
        return None
    fraction = re.search(r"\.(\d+)", raw)
    fraction = fraction.group(1) if fraction else None
    if fraction and len(fraction) > 9:
        return None
    if len(raw) >= 10 and raw[4] == ":" and raw[7] == ":":
        raw = raw[:10].replace(":", "-") + raw[10:]
    if gps and not raw.endswith("Z"):
        raw += "Z"
    offset = first(tags, "ExifIFD:OffsetTimeOriginal", "EXIF:OffsetTimeOriginal")
    if offset and not re.search(r"(?:Z|[+-]\d{2}:\d{2})$", raw):
        raw += str(offset)
    try:
        date = datetime.datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        return None
    if date.tzinfo is None:
        return None
    utc = date.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    return f"{utc}.{fraction or '000'}Z"


def valid_date(year, month, day):
    if day is None:
        return 1 <= month <= 12
    try:
        datetime.date(year, month, day)
    except ValueError:
        return False
    return True


def filename_date_readings(match, kind):
    fields = match.groupdict()
    year = int(fields["year"])
    if kind == "order":
        first, second = int(fields["first"]), int(fields["second"])
        options = [(year, second, first), (year, first, second)]
    else:
        month = int(fields["month"]) if fields.get("month") else MONTHS[fields["name"][:3].lower()]
        options = [(year, month, int(fields["day"]) if fields.get("day") else None)]
    readings = []
    for option in options:
        if option not in readings and valid_date(*option):
            readings.append(option)
    return readings


def filename_time(text, position):
    for pattern in FILENAME_TIME_FORMS:
        match = pattern.match(text, position)
        if not match:
            continue
        fields = match.groupdict()
        hour, minute = int(fields["hour"]), int(fields["minute"])
        second = int(fields["second"]) if fields.get("second") is not None else None
        if hour > 23 or minute > 59 or (second is not None and second > 59):
            continue
        offset = fields["offset"]
        if fields["z"] or fields["utc"] or offset in ("+00:00", "+0000"):
            zone = "Z"
        elif offset:
            zone = offset if ":" in offset else offset[:3] + ":" + offset[3:]
        else:
            zone = None
        return {"hour": hour, "minute": minute, "second": second, "zone": zone, "offset": offset,
                "fraction": fields.get("fraction") or fields.get("attached") or ""}, match.end()
    return None, position


def filename_candidate(year, month, day, time, timezone):
    if day is None:
        return {"candidate": f"{year:04d}-{month:02d}", "datetime": None, "configured_timezone": None}
    if time is None:
        return {"candidate": datetime.date(year, month, day).isoformat(),
                "datetime": None, "configured_timezone": None}
    second, digits, zone = time["second"], time["fraction"], time["zone"]
    local = datetime.datetime(year, month, day, time["hour"], time["minute"], second or 0)
    rendered = local.strftime("%Y-%m-%dT%H:%M" if second is None else "%Y-%m-%dT%H:%M:%S")
    rendered += "." + digits if digits else ""
    if zone == "-00:00":
        # RFC 3339 "-00:00" declares the local offset unknown, so no instant is inferred.
        return {"candidate": rendered + time["offset"], "datetime": None, "configured_timezone": None}
    if zone:
        sign = -1 if zone.startswith("-") else 1
        offset = datetime.timezone.utc if zone == "Z" else datetime.timezone(
            sign * datetime.timedelta(hours=int(zone[1:3]), minutes=int(zone[4:6])))
        rendered += zone
    elif timezone == "UTC":
        offset = datetime.timezone.utc
    else:
        return {"candidate": rendered, "datetime": None, "configured_timezone": None}
    utc = local.replace(tzinfo=offset).astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    return {"candidate": rendered, "datetime": f"{utc}.{digits or '000'}Z",
            "configured_timezone": "UTC" if not zone else None}


def filename_timestamp(filename, timezone=None):
    text = str(filename)
    spans = []
    for pattern, kind in FILENAME_DATE_FORMS:
        for match in pattern.finditer(text):
            readings = filename_date_readings(match, kind)
            if not readings:
                continue
            end, time, rank = match.end(), None, 1
            if readings[0][2] is not None:
                time, end = filename_time(text, end)
                if time is None and end < len(text) and text[end].isdigit():
                    continue
                rank = 2 if time is None else 3 if time["second"] is None else 4
            spans.append((rank, match.start(), end,
                          [filename_candidate(*reading, time, timezone) for reading in readings]))
    kept = []
    # A timestamp outranks the bare date and month it contains; equal-rank overlaps stay as separate candidates.
    for span in sorted(spans, key=lambda item: (-item[0], item[1] - item[2], item[1])):
        if not any(span[1] < other[2] and other[1] < span[2] and other[0] > span[0] for other in kept):
            kept.append(span)
    unique = {entry["candidate"]: entry for span in kept for entry in span[3]}
    for value in list(unique):
        if any(other != value and other.startswith(value) for other in unique):
            del unique[value]
    if not unique:
        return None
    if len(unique) == 1:
        return next(iter(unique.values()))
    result = {"ambiguous": sorted(unique)}
    if len(kept) == 1:
        result["order_ambiguous"] = True
    return result


def apply_filename_time(result, filename, timezone):
    props = result["properties"]
    candidate = filename_timestamp(filename, timezone)
    if not candidate:
        return
    if candidate.get("ambiguous"):
        if candidate.get("order_ambiguous"):
            result["warnings"].append(
                "A numeric date in the filename can be read day-first or month-first "
                f"({' or '.join(candidate['ambiguous'])}); none was selected. Verify the acquisition time manually."
            )
        else:
            result["warnings"].append(
                "Multiple distinct date or timestamp candidates occur in the filename; none was selected. Verify the acquisition time manually."
            )
        result["facts"].append(f"Filename date candidates: {', '.join(candidate['ambiguous'])} (from {filename}).")
        return
    value = candidate["candidate"]
    props["studio:filename_datetime_candidate"] = value
    result["facts"].append(f"Filename timestamp candidate: {value} (from {filename}).")
    if props.get("datetime") is None and candidate["datetime"] is not None:
        props["datetime"] = candidate["datetime"]
        if candidate["configured_timezone"] == "UTC":
            result["warnings"].append(
                "Acquisition time was inferred from the source filename as UTC using the explicitly configured filenameTimezone option; verify it against embedded metadata."
            )
        else:
            result["warnings"].append(
                "Acquisition time was inferred from a timezone-bearing filename; verify it against embedded metadata."
            )
    elif props.get("datetime") is None and len(value) == 7:
        result["warnings"].append(
            "Filename contains only a year and month; day and time were not inferred. Verify acquisition time manually."
        )
    elif props.get("datetime") is None and "T" not in value:
        result["warnings"].append(
            "Filename contains a date-only candidate; time was not inferred. Verify acquisition time manually."
        )
    elif props.get("datetime") is None:
        result["warnings"].append(
            "Filename timestamp has no timezone and is retained only as a review candidate; acquisition time remains missing."
        )
    else:
        result["warnings"].append(
            "Filename timestamp is retained as a candidate; embedded acquisition metadata takes precedence."
        )


def camera(tags, result, prefix):
    props = result["properties"]
    for field, keys in {
        "make": ("IFD0:Make", "EXIF:Make", "QuickTime:Make", "Keys:Make"),
        "model": ("IFD0:Model", "EXIF:Model", "QuickTime:Model", "Keys:Model"),
    }.items():
        value = first(tags, *keys)
        if isinstance(value, str) and value:
            props[f"studio:camera_{field}"] = value
    lon = number(first(tags, "Composite:GPSLongitude", "GPS:GPSLongitude", "QuickTime:GPSLongitude"))
    lat = number(first(tags, "Composite:GPSLatitude", "GPS:GPSLatitude", "QuickTime:GPSLatitude"))
    if lon is not None and lat is not None:
        result["bbox"] = bounds([lon, lat, lon, lat])
        result["geometry"] = {"type": "Point", "coordinates": [lon, lat]}
        result["warnings"].append("Geometry is the camera location, not the photographed area or a video track.")
    altitude = number(first(tags, "Composite:GPSAltitude", "GPS:GPSAltitude", "QuickTime:GPSAltitude"))
    if altitude is not None:
        props["studio:camera_altitude"] = altitude
    date = acquisition(tags)
    if date:
        props["datetime"] = date


def image_shape(tags):
    width = number(first(tags, "File:ImageWidth", "EXIF:ImageWidth", "IFD0:ImageWidth"))
    height = number(first(tags, "File:ImageHeight", "EXIF:ImageHeight", "IFD0:ImageHeight"))
    if width is None or height is None or not width.is_integer() or not height.is_integer():
        return None
    if width < 1 or height < 1:
        return None
    return [int(height), int(width)]


def raster(path, result):
    import rasterio
    from rasterio.warp import transform_bounds
    result["category"] = "imagery"
    with rasterio.open(path) as image:
        if image.driver not in {"GTiff", "JP2OpenJPEG", "HFA"}:
            raise ValueError("This raster driver is not approved")
        props = result["properties"]
        props["proj:shape"] = [image.height, image.width]
        props["proj:transform"] = list(image.transform)[:6]
        props["proj:bbox"] = list(image.bounds)
        if image.crs:
            epsg = image.crs.to_epsg()
            props["proj:epsg"] = epsg
            if epsg is None:
                props["proj:wkt2"] = image.crs.to_wkt(version="WKT2_2019")
            b = bounds(transform_bounds(image.crs, "EPSG:4326", *image.bounds, densify_pts=64))
            if b[0] == b[2] or b[1] == b[3]:
                raise ValueError("Raster coverage has zero area")
            result.update(bbox=b, geometry=polygon(b))
        else:
            result["warnings"].append("Source CRS is absent; geographic coverage must be supplied.")
        bands = []
        for index, dtype in enumerate(image.dtypes):
            band = {"data_type": {"complex64": "cfloat32", "complex128": "cfloat64",
                                  "complex_int16": "cint16"}.get(dtype, dtype)}
            nodata = image.nodatavals[index]
            if nodata is not None:
                band["nodata"] = nodata if math.isfinite(nodata) else ("nan" if math.isnan(nodata) else "inf" if nodata > 0 else "-inf")
            if image.scales[index] != 1:
                band["scale"] = image.scales[index]
            if image.offsets[index] != 0:
                band["offset"] = image.offsets[index]
            if image.units[index]:
                band["unit"] = image.units[index]
            if image.crs and image.crs.is_projected and image.crs.linear_units in {"metre", "meter"}:
                band["spatial_resolution"] = sum(image.res) / 2
            sampling = image.tags().get("AREA_OR_POINT")
            if sampling in {"Area", "Point"}:
                band["sampling"] = sampling.lower()
            stored = image.tags(index + 1)
            statistics = {}
            for name, tag in {"minimum": "STATISTICS_MINIMUM", "maximum": "STATISTICS_MAXIMUM",
                              "mean": "STATISTICS_MEAN", "stddev": "STATISTICS_STDDEV",
                              "valid_percent": "STATISTICS_VALID_PERCENT"}.items():
                value = number(stored.get(tag))
                if value is not None:
                    statistics[name] = value
            if statistics:
                band["statistics"] = statistics
                result["warnings"].append(f"Band {index + 1} statistics come from source tags and were not recomputed.")
            bands.append(band)
        cog = image.driver == "GTiff" and image.tags(ns="IMAGE_STRUCTURE").get("LAYOUT") == "COG"
        result["asset"].update({"raster:bands": bands, "type": {
            "GTiff": "image/tiff; application=geotiff" + ("; profile=cloud-optimized" if cog else ""),
            "JP2OpenJPEG": "image/jp2", "HFA": "application/x-erdas-hfa",
        }[image.driver]})
        if cog:
            result["facts"].append("Cloud-optimized GeoTIFF layout confirmed by GDAL")
        elif image.driver == "GTiff":
            result["warnings"].append("GDAL did not confirm a cloud-optimized GeoTIFF layout; Geoportal will not offer it as a map layer.")
        result["extensions"] += [PROJECTION, RASTER]
        result["facts"] += [f"{image.width} x {image.height} pixels", f"{image.count} bands",
                            f"CRS: {image.crs or 'unknown'}"]
        result["warnings"].append("Coverage is a densified bounding envelope, not a valid-data footprint. Pixel statistics were not computed.")
        tags = image.tags()
        for field in ("TIFFTAG_DATETIME", "ACQUISITIONDATETIME", "ACQUISITION_DATE"):
            if field in tags:
                result["facts"].append(f"Source date tag {field}: {tags[field]} (not automatically treated as UTC acquisition time)")
        date = acquisition({"ExifIFD:DateTimeOriginal": tags.get("ACQUISITIONDATETIME")})
        if date:
            props["datetime"] = date
        try:
            raster_preview(image, result)
        except (ValueError, OSError, rasterio.errors.RasterioError) as error:
            result["warnings"].append(f"Imagery thumbnail unavailable: {error}")
    try:
        date = acquisition(exif(path))
        if date:
            result["properties"]["datetime"] = date
    except ValueError as error:
        result["warnings"].append(f"Raster metadata was read, but optional EXIF extraction failed: {error}. Acquisition time remains unverified unless supplied by an explicit source acquisition tag.")


def photo(path, result):
    from PIL import Image, ImageOps
    props = result["properties"]
    tags = exif(path)
    result["category"] = "photo"
    camera(tags, result, "oi")
    result["asset"]["type"] = tags.get("File:MIMEType", "application/octet-stream")
    shape = image_shape(tags)
    if shape:
        props["studio:image_shape"] = shape

    pixel_count = shape[0] * shape[1] if shape else None
    is_jpeg = tags.get("File:FileType") == "JPEG"
    preview_limit = MAX_PHOTO_PIXELS
    if not is_jpeg and Image.MAX_IMAGE_PIXELS is not None:
        preview_limit = min(preview_limit, Image.MAX_IMAGE_PIXELS)
    skip_preview = pixel_count is not None and pixel_count > preview_limit
    if skip_preview:
        result["warnings"].append(
            f"Photograph has {pixel_count:,} pixels, above the {preview_limit:,}-pixel preview limit; source metadata was retained."
        )
        oriented_camera(tags, shape, result)
    else:
        original_pixel_limit = Image.MAX_IMAGE_PIXELS
        if is_jpeg and shape and original_pixel_limit is not None:
            # JPEG draft decoding reduces both axes before pixel data is loaded.
            Image.MAX_IMAGE_PIXELS = max(original_pixel_limit, MAX_PHOTO_PIXELS * 2)
        try:
            try:
                with Image.open(path) as check:
                    decoded_shape = [check.height, check.width]
                    if decoded_shape[0] * decoded_shape[1] > MAX_PHOTO_PIXELS:
                        skip_preview = True
                        shape = decoded_shape
                        props["studio:image_shape"] = shape
                    else:
                        if shape and shape != decoded_shape:
                            result["warnings"].append(
                                "ExifTool and the image decoder reported different dimensions; decoded dimensions were used."
                            )
                        shape = decoded_shape
                        props["studio:image_shape"] = shape
                        check.verify()
                    oriented_camera(tags, shape, result)
                if not skip_preview:
                    image = Image.open(path)
                    with image:
                        image.draft("RGB", (256, 256))
                        image.load()
                        image = ImageOps.exif_transpose(image)
                        image.thumbnail((256, 256))
                        preview(image.convert("RGBA"), result,
                                "Source photograph; EXIF orientation applied; reduced-size display")
            except (Image.DecompressionBombError, OSError, ValueError) as error:
                raise ValueError(
                    "Image bytes could not be decoded; the filename extension does not confirm image content."
                ) from error
        finally:
            Image.MAX_IMAGE_PIXELS = original_pixel_limit
        if skip_preview:
            result["warnings"].append(
                f"Photograph has {shape[0] * shape[1]:,} pixels, above the {preview_limit:,}-pixel preview limit; source metadata was retained."
            )
    focal = number(first(tags, "ExifIFD:FocalLength"))
    if focal is not None:
        props["studio:focal_length_mm"] = focal
    orientation = number(first(tags, "IFD0:Orientation"))
    if orientation is not None:
        props["studio:exif_orientation"] = orientation
    result["warnings"].append("Camera fields use SDM-style oi names, not a registered STAC extension. Height above ground, orientation accuracy and image footprint are not inferred.")


def video(path, result):
    probe = command(["ffprobe", "-v", "error", "-protocol_whitelist", "file",
                     "-show_streams", "-show_format", "-of", "json", str(path)])
    tracks = [stream for stream in probe.get("streams", []) if stream.get("codec_type") == "video"]
    if not tracks:
        raise ValueError("No video track was found")
    track = tracks[0]
    result["category"] = "video"
    props = result["properties"]
    if track.get("height") and track.get("width"):
        props["video:shape"] = [track["height"], track["width"]]
    rate = track.get("avg_frame_rate", "").split("/")
    if len(rate) == 2 and number(rate[0]) is not None and number(rate[1]):
        props["video:frame_rate"] = float(rate[0]) / float(rate[1])
    for key, source in [("frame_count", "nb_frames"), ("duration", "duration")]:
        value = number(track.get(source))
        if value is not None and value >= 0:
            props["video:frame_count" if key == "frame_count" else "studio:video_duration"] = int(value) if key == "frame_count" else value
    if track.get("codec_name"):
        props["video:codec_name"] = track["codec_name"]
    tags = exif(path)
    camera(tags, result, "video")
    result["asset"]["type"] = tags.get("File:MIMEType", "application/octet-stream")
    if "video:shape" in props:
        result["extensions"].append(VIDEO)
    result["warnings"].append("GPS trajectories, frame footprints and a computed frame count are not inferred. Additional camera metadata uses Studio custom fields, not invalid video extension fields.")
    from PIL import Image
    try:
        frame = subprocess.run(["ffmpeg", "-v", "error", "-protocol_whitelist", "file",
                                "-i", str(path), "-frames:v", "1", "-vf",
                                "scale='min(256,iw)':'min(256,ih)':force_original_aspect_ratio=decrease",
                                "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
                               capture_output=True, timeout=30, check=False)
        if frame.returncode or not frame.stdout or len(frame.stdout) > 300 * 1024:
            raise ValueError("A bounded first-frame PNG could not be decoded")
        with Image.open(io.BytesIO(frame.stdout)) as image:
            preview(image.convert("RGBA"), result, "First decoded video frame; reduced-size display, not a footprint")
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        result["warnings"].append(f"Video thumbnail unavailable: {error}")


def lidar(path, result):
    from pyproj import CRS, Transformer
    summary = command(["pdal", "info", "--summary", str(path)])["summary"]
    metadata = command(["pdal", "info", "--metadata", str(path)])["metadata"]
    schema = command(["pdal", "info", "--schema", str(path)])["schema"]["dimensions"]
    result["category"] = "lidar"
    props = result["properties"]
    count = summary.get("num_points")
    if not isinstance(count, int) or count <= 0:
        raise ValueError("Point cloud has no confirmed points")
    props.update({"pc:count": count, "pc:type": "unknown", "pc:encoding": path.suffix[1:].lower(),
                  "pc:schemas": [{"name": d["name"], "size": d["size"], "type": d["type"]} for d in schema]})
    srs = summary.get("srs", {}).get("wkt")
    b = summary.get("bounds", {})
    crs = None
    if srs:
        crs = CRS.from_wkt(srs)
        props["proj:epsg"] = crs.to_epsg()
        props["proj:bbox"] = [b["minx"], b["miny"], b["minz"], b["maxx"], b["maxy"], b["maxz"]]
        if props["proj:epsg"] is None:
            props["proj:wkt2"] = crs.to_wkt()
        transformed = Transformer.from_crs(crs, 4326, always_xy=True).transform_bounds(
            b["minx"], b["miny"], b["maxx"], b["maxy"], densify_pts=64)
        box = bounds(transformed)
        if box[0] == box[2] or box[1] == box[3]:
            raise ValueError("Point-cloud horizontal extent has zero area")
        result.update(bbox=box, geometry=polygon(box))
        result["extensions"].append(PROJECTION)
    else:
        result["warnings"].append("Point-cloud CRS is absent; supply verified geographic coverage.")
    for key in ("major_version", "minor_version", "dataformat_id", "software_id"):
        if key in metadata:
            result["facts"].append(f"{key}: {metadata[key]}")
    result["extensions"].append(POINTCLOUD)
    result["asset"]["type"] = "application/vnd.laszip" if path.suffix.lower() == ".laz" else "application/vnd.las" if path.suffix.lower() == ".las" else "application/octet-stream"
    result["facts"].append(f"{count} points")
    point_statistics(path, schema, count, crs, result)
    result["warnings"].append("Point-cloud sensing method is unknown; file format alone does not establish lidar acquisition. File creation day is not acquisition time.")


def point_statistics(path, schema, count, crs, result):
    names = [dimension["name"] for dimension in schema]
    dimensions = [name for name in ("X", "Y", "Z", "Intensity", "ReturnNumber", "NumberOfReturns",
                                   "Classification", "Red", "Green", "Blue") if name in names]
    if not all(name in dimensions for name in ("X", "Y", "Z")):
        raise ValueError("Point-cloud schema lacks coordinate dimensions")
    stage = {"type": "filters.stats", "dimensions": ",".join(dimensions)}
    if "Classification" in dimensions:
        stage["count"] = "Classification"
    pipeline = [{"type": "readers.e57" if path.suffix.lower() == ".e57" else "readers.las",
                 "filename": str(path)}, stage]
    try:
        with tempfile.TemporaryDirectory(prefix="studio-point-stats-") as folder:
            output = pathlib.Path(folder) / "metadata.json"
            command(["pdal", "pipeline", "--stdin", "--stream", "--metadata", str(output)],
                    json.dumps(pipeline).encode("utf-8"), json_output=False)
            if output.stat().st_size > 8 * 1024 * 1024:
                raise ValueError("Point statistics output exceeds 8 MiB")
            metadata = json.loads(output.read_text())["stages"]["filters.stats"]
        props, statistics = result["properties"], []
        for entry in metadata["statistic"]:
            if entry["name"] not in dimensions or entry["count"] != count:
                raise ValueError("Point statistics do not cover the confirmed point count")
            statistic = {"name": entry["name"], "count": count}
            for field in ("average", "minimum", "maximum", "stddev", "variance"):
                value = number(entry.get(field))
                if value is None:
                    # PDAL may omit sample variance for a single point.
                    if count == 1 and field in ("stddev", "variance"):
                        continue
                    raise ValueError(f"Invalid {entry['name']} statistic: {field}")
                statistic[field] = value
            if statistic["minimum"] > statistic["maximum"]:
                raise ValueError("Invalid point statistics range")
            if any(statistic.get(field, 0) < 0 for field in ("stddev", "variance")):
                raise ValueError("Invalid point statistics spread")
            statistics.append(statistic)
        if len(statistics) != len(dimensions) or len({s["name"] for s in statistics}) != len(dimensions):
            raise ValueError("Point statistics contain missing or duplicate dimensions")
        classification = next((entry for entry in metadata["statistic"] if entry["name"] == "Classification"), None)
        classes = []
        if classification is not None:
            for key, value in classification["bins"].items():
                code = number(key)
                if code is None or not code.is_integer() or not 0 <= code <= 255 \
                        or type(value) is not int or value < 0:
                    raise ValueError("Invalid classification counts")
                classes.append({"classification": int(code), "count": value})
            if len({entry["classification"] for entry in classes}) != len(classes) \
                    or sum(entry["count"] for entry in classes) != count:
                raise ValueError("Classification counts do not cover all points")
        props["pc:statistics"] = statistics
        props["studio:point_statistics_method"] = "PDAL streaming full-point scan; sample variance/stddev"
        if classes:
            props["studio:point_classification_counts"] = sorted(classes, key=lambda entry: entry["classification"])
            result["facts"].append("Classification counts: " + ", ".join(
                f"{entry['classification']}: {entry['count']}" for entry in props["studio:point_classification_counts"]) + ".")
        result["facts"].append(f"Recomputed statistics for {len(statistics)} dimensions across all {count} points.")
        height = next(entry for entry in statistics if entry["name"] == "Z")
        result["facts"].append(f"Z in source CRS units: min {height['minimum']:.6g}, max {height['maximum']:.6g}, mean {height['average']:.6g}.")
        if crs is not None and crs.is_projected and len(crs.axis_info) >= 2:
            axes = crs.axis_info[:2]
            factors = [number(axis.unit_conversion_factor) for axis in axes]
            if all(factor is not None and factor > 0 for factor in factors):
                by_name = {entry["name"]: entry for entry in statistics}
                area = math.prod((by_name[name]["maximum"] - by_name[name]["minimum"]) * factor
                                 for name, factor in zip(("X", "Y"), factors))
                density = count / area if math.isfinite(area) and area > 0 else None
                if density is not None and math.isfinite(density):
                    props["pc:density"] = density
                    props["studio:point_density_area_m2"] = area
                    props["studio:point_density_method"] = "All points / native horizontal bounding rectangle in square metres"
                    result["facts"].append(f"Bounding-rectangle density: {density:.6g} points/m^2 over {area:.6g} m^2.")
                    result["warnings"].append("Point density is a bounding-rectangle average, not occupied-area, local density or pulse density; includes empty space and multiple returns.")
                    return
        result["warnings"].append("Point density unavailable: requires a verified projected CRS with linear units and a nonzero horizontal rectangle; degrees are not treated as metres.")
    except (ValueError, KeyError, TypeError, OSError, subprocess.SubprocessError) as error:
        result["warnings"].append(f"Point statistics and density unavailable: {error}. Header metadata is retained; no statistics were fabricated.")


def extract(path, filename=None, filename_timezone=None):
    if filename_timezone not in (None, "UTC"):
        raise ValueError("Filename timezone must be UTC when configured.")
    filename = filename or path.name
    filename = filename.replace("\\", "/").rsplit("/", 1)[-1]
    if not filename or len(filename) > 255 or "\0" in filename:
        raise ValueError("Expected a valid original source filename.")
    result = {"version": 1, "category": "", "geometry": None, "bbox": None,
              "properties": {}, "asset": {"roles": ["data"], "file:size": path.stat().st_size},
              "extensions": [FILE], "facts": [], "warnings": []}
    ext = path.suffix.lower()
    if ext in {".tif", ".tiff", ".jp2", ".img"}:
        raster(path, result)
    elif ext in {".jpg", ".jpeg", ".png"}:
        photo(path, result)
    elif ext in {".mp4", ".mov", ".m4v", ".avi"}:
        video(path, result)
    elif ext in {".las", ".laz", ".e57"}:
        lidar(path, result)
    else:
        raise ValueError("Unsupported file format")
    apply_filename_time(result, filename, filename_timezone)
    result["missing"] = [field for field, value in {
        "acquisition time with timezone": result["properties"].get("datetime"),
        "geographic geometry": result["geometry"],
        "license and providers": None,
    }.items() if value is None]
    expected = {
        "imagery": ["proj:epsg"],
        "photo": ["oi:camera_heading", "oi:camera_pitch", "oi:camera_roll", "oi:horizontal_field_of_view"],
        "video": ["video:shape", "video:frame_rate", "video:frame_count", "video:codec_name"],
        "lidar": ["proj:epsg"],
    }[result["category"]]
    result["missing"] += [field for field in expected if result["properties"].get(field) is None
                         and not (field == "proj:epsg" and "proj:wkt2" in result["properties"])]
    return result


if __name__ == "__main__":
    try:
        if len(sys.argv) not in (2, 3, 4):
            raise ValueError("Expected one staged file, an optional original filename and an optional filename timezone.")
        path = pathlib.Path(sys.argv[1])
        if not path.is_file() or path.is_symlink() or path.parent != pathlib.Path("/input"):
            raise ValueError("Expected one staged regular file under /input")
        filename = sys.argv[2] if len(sys.argv) >= 3 else None
        timezone = sys.argv[3] if len(sys.argv) == 4 else None
        print(json.dumps(extract(path, filename, timezone), allow_nan=False))
    except (ValueError, KeyError, OSError, subprocess.SubprocessError) as error:
        print(json.dumps({"error": str(error)}))
        sys.exit(1)
