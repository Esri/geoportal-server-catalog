"""Bounded, offline scene-package metadata readers (no pixel processing).

read_package(directory) -> {item, facts, warnings, productType, sensor}.
Asset hrefs are URL-escaped, directory-relative paths; facts.assetPaths maps
asset keys to unescaped relative filesystem paths for the caller's remapping.
The directory must be an immutable, symlink-free staging snapshot. Stage all
files with STAGE_SUFFIXES, retaining directories; recognize RECOGNITION_NAMES
or *_MTL.json. A package is never an individual band or an archive.

Compact Sentinel-2 SAFE L1C/L2A and Landsat Collection 2 MTL JSON/XML/text
are supported as described in product-compatibility.json. Unsupported products
and historic SAFE layouts fail explicitly. Existing STAC belongs to the caller's STAC
reader, not this raw reader. No pansharpening, orthorectification, calibration,
footprint extraction, or inferred cloud cover is performed.
"""

import datetime as dt
from decimal import Decimal
import json
import math
import os
from pathlib import Path, PurePosixPath
import re
import stat
import sys
from urllib.parse import quote
import xml.etree.ElementTree as ET

import rasterio
from rasterio.warp import transform_bounds


STAGE_SUFFIXES = (".xml", ".json", ".safe", ".jp2", ".tif", ".tiff", ".img",
                  ".gml", ".xsd", ".txt", ".dim", ".imd", ".rpb", ".til",
                  ".jpg", ".jpeg", ".png", ".gpkg", ".shp", ".dbf", ".shx",
                  ".prj", ".cpg", ".qix", ".sbn", ".sbx", ".las", ".laz",
                  ".e57", ".mp4", ".mov", ".m4v", ".avi", ".hdf", ".h5",
                  ".nc", ".ntf", ".nitf", ".gdbtable", ".gdbtablx",
                  ".gdbindexes", ".gdbindex", ".freelist", ".spx", ".atx")
RECOGNITION_NAMES = ("MTD_MSIL1C.xml", "MTD_MSIL2A.xml", "*_MTL.json", "*_MTL.xml", "*_MTL.txt")
MAX_FILES = 10000
MAX_DEPTH = 16
MAX_METADATA_BYTES = 16 * 1024 * 1024
MAX_TOTAL_METADATA_BYTES = 64 * 1024 * 1024
MAX_XML_NODES = 200000
MAX_ASSETS = 1024
PROJECTION = "https://stac-extensions.github.io/projection/v1.1.0/schema.json"
EO = "https://stac-extensions.github.io/eo/v1.1.0/schema.json"


class PackageError(ValueError):
    """Unsupported, unsafe, ambiguous, or incomplete package."""


def _require(condition, message):
    if not condition:
        raise PackageError(message)


def _tag(node):
    return node.tag.rsplit("}", 1)[-1]


def _texts(root, name):
    return [(n.text or "").strip() for n in root.iter() if _tag(n) == name]


def _one(root, name, required=True):
    values = set(filter(None, _texts(root, name)))
    _require(len(values) <= 1, f"Conflicting {name} values")
    if required:
        _require(values, f"Missing required {name}")
    return next(iter(values), None)


def _timestamp(value):
    _require(isinstance(value, str), "Missing acquisition timestamp")
    match = re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})", value)
    _require(match, "Acquisition timestamp lacks timezone or has invalid RFC3339 syntax")
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
        _require(parsed.tzinfo is not None, "Acquisition timestamp lacks timezone")
        utc = parsed.astimezone(dt.timezone.utc).isoformat(timespec="seconds")
        return utc[:-6] + (match.group(1) or "") + "Z"
    except (ValueError, OverflowError) as error:
        raise PackageError(f"Invalid acquisition timestamp: {value}") from error


def _number(value):
    try:
        result = float(value)
    except (TypeError, ValueError) as error:
        raise PackageError("Invalid numeric metadata") from error
    _require(math.isfinite(result), "Nonfinite numeric metadata")
    return result


def _bbox(values):
    west, south, east, north = [_number(v) for v in values]
    _require(-180 <= west < east <= 180 and -90 <= south < north <= 90,
             "Missing/invalid geographic extent or unsupported antimeridian extent")
    _require(east - west < 180, "Antimeridian-spanning packages are not supported")
    return [west, south, east, north]


def _union(boxes):
    _require(boxes, "Missing required georeferencing")
    return _bbox([min(b[0] for b in boxes), min(b[1] for b in boxes),
                  max(b[2] for b in boxes), max(b[3] for b in boxes)])


class Package:
    def __init__(self, directory):
        source = Path(directory).absolute()
        _require(not any(p.is_symlink() for p in (source, *source.parents)),
                 "Package directory cannot contain symlink components")
        self.root = source.resolve()
        _require(self.root.is_dir(), "Package input must be a directory")
        self.files = {}
        self.metadata_bytes = 0
        self.xml_cache = {}
        self.assets = {}
        self.paths = {}
        self.boxes = []
        self.unlocated = []
        self.extensions = set()
        self.warnings = []
        count = 0
        for directory_name, dirs, names in os.walk(self.root, followlinks=False):
            folder = Path(directory_name)
            _require(len(folder.relative_to(self.root).parts) <= MAX_DEPTH,
                     "Package exceeds directory depth limit")
            for name in dirs + names:
                count += 1
                _require(count <= MAX_FILES, "Package exceeds file/entry limit")
                path = folder / name
                mode = path.lstat().st_mode
                _require(not stat.S_ISLNK(mode), "Package contains a symlink")
                _require(stat.S_ISDIR(mode) or stat.S_ISREG(mode),
                         "Package contains a nonregular file")
                if stat.S_ISREG(mode):
                    self.files[path.relative_to(self.root).as_posix()] = path

    def reference(self, base, value):
        _require(isinstance(value, str) and value.strip(), "Empty package reference")
        value = value.strip()
        _require(not any(c in value for c in ("\\", ":", "?", "#", "%", "\x00")),
                 "Unsafe package reference")
        relative = PurePosixPath(value)
        _require(not relative.is_absolute() and ".." not in relative.parts,
                 "Package reference escapes input directory")
        target = (base / Path(*relative.parts)).absolute()
        _require(target.is_relative_to(self.root), "Reference escapes package")
        key = target.relative_to(self.root).as_posix()
        _require(key in self.files, f"Missing required component: {key}")
        _require(not target.is_symlink() and target.is_file(),
                 "Package component changed after inventory")
        _require(target.stat().st_size > 0, f"Empty required component: {key}")
        return target

    def read(self, path):
        path = self.reference(path.parent, path.name)
        size = path.stat().st_size
        _require(size <= MAX_METADATA_BYTES, "Metadata exceeds per-file size limit")
        self.metadata_bytes += size
        _require(self.metadata_bytes <= MAX_TOTAL_METADATA_BYTES,
                 "Metadata exceeds total size limit")
        with path.open("rb") as stream:
            data = stream.read(MAX_METADATA_BYTES + 1)
        _require(len(data) <= MAX_METADATA_BYTES, "Metadata grew beyond size limit")
        return data

    def xml(self, path):
        if path in self.xml_cache:
            return self.xml_cache[path]
        data = self.read(path)
        _require(b"\x00" not in data, "Only UTF-8 XML is supported")
        _require(not re.search(br"<!\s*(DOCTYPE|ENTITY)\b", data, re.I),
                 "DOCTYPE/ENTITY declarations are forbidden")
        try:
            text = data.decode("utf-8-sig")
            root = ET.fromstring(text)
        except (UnicodeError, ET.ParseError) as error:
            raise PackageError("Invalid UTF-8 XML metadata") from error
        pending = [(root, 1)]
        nodes = 0
        while pending:
            node, depth = pending.pop()
            nodes += 1
            _require(nodes <= MAX_XML_NODES and depth <= 64,
                     "XML node/depth limit exceeded")
            pending.extend((child, depth + 1) for child in node)
        self.xml_cache[path] = root
        return root

    def asset(self, path, roles, band=None):
        relative = path.relative_to(self.root).as_posix()
        if relative in self.paths.values():
            return
        _require(len(self.assets) < MAX_ASSETS, "Package exceeds asset limit")
        path = self.reference(path.parent, path.name)
        key = f"asset-{len(self.assets) + 1:04d}"
        asset = {"href": quote(relative, safe="/-._~"), "title": path.name, "roles": roles}
        suffix = path.suffix.lower()
        asset["type"] = {".jp2": "image/jp2", ".tif": "image/tiff; application=geotiff",
                         ".tiff": "image/tiff; application=geotiff",
                         ".xml": "application/xml", ".safe": "application/xml",
                         ".dim": "application/xml", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
                         ".png": "image/png", ".gpkg": "application/geopackage+sqlite3",
                         ".shp": "application/x-esri-shapefile",
                         ".dbf": "application/vnd.dbf", ".gml": "application/gml+xml", ".json": "application/json",
                         ".txt": "text/plain", ".xsd": "application/xml"}.get(
                             suffix, "application/octet-stream")
        if band:
            asset["eo:bands"] = [{"name": band}]
            self.extensions.add(EO)
        if suffix in (".tif", ".tiff", ".jp2"):
            self.raster(path, asset)
        self.assets[key] = asset
        self.paths[key] = relative

    def raster(self, path, asset):
        # Restrict drivers: local VRT/network references are not package rasters.
        try:
            with rasterio.Env(GDAL_PAM_ENABLED="NO", GDAL_DISABLE_READDIR_ON_OPEN="EMPTY_DIR",
                              PROJ_NETWORK="OFF"):
                driver = "JP2OpenJPEG" if path.suffix.lower() == ".jp2" else "GTiff"
                with rasterio.open(path, driver=driver) as image:
                    _require(image.count > 0 and image.width > 0 and image.height > 0,
                             f"Invalid raster: {path.name}")
                    asset["product:raster_size"] = [image.height, image.width, image.count]
                    asset["product:data_types"] = list(image.dtypes)
                    if image.crs is None or image.transform.is_identity:
                        self.unlocated.append(path.name)
                        return
                    transform = list(image.transform)[:6]
                    _require(all(math.isfinite(v) for v in transform),
                             "Nonfinite raster transform")
                    _require(image.transform.determinant != 0, "Degenerate raster transform")
                    box = _bbox(transform_bounds(image.crs, "EPSG:4326",
                                                 *image.bounds, densify_pts=21))
                    self.boxes.append(box)
                    asset["proj:shape"] = [image.height, image.width]
                    asset["proj:transform"] = transform
                    epsg = image.crs.to_epsg()
                    if epsg:
                        asset["proj:epsg"] = epsg
                    else:
                        asset["proj:wkt2"] = image.crs.to_wkt(version="WKT2_2019")
                    self.extensions.add(PROJECTION)
                    asset["product:resolution"] = list(image.res)
                    asset["product:resolution_unit"] = (
                        image.crs.linear_units if image.crs.is_projected else "degree")
                    if image.crs.is_projected and image.crs.linear_units == "metre":
                        if math.isclose(*image.res):
                            asset["gsd"] = image.res[0]
        except PackageError:
            raise
        except Exception as error:
            raise PackageError(f"Unreadable/unsupported raster: {path.name}") from error

    def result(self, identity, properties, product_type, sensor, fallback_boxes=None):
        _require(isinstance(identity, str) and 0 < len(identity) <= 250,
                 "Missing/invalid product identity")
        _require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", identity),
                 "Unsafe product identity")
        if self.unlocated:
            _require(fallback_boxes, "Rasters lack georeferencing and no authoritative scene extent exists")
            extent = _union(fallback_boxes)
            method = "authoritative-metadata-envelope"
            self.warnings.append("Some raster assets lack georeferencing; scene metadata supplies the envelope.")
        elif self.boxes:
            extent = _union(self.boxes)
            method = "raster-bounds-envelope"
        else:
            extent = _union(fallback_boxes or [])
            method = "authoritative-metadata-envelope"
        west, south, east, north = extent
        properties["product:type"] = product_type
        properties["product:geometry_method"] = method
        self.warnings.append("Geometry is a derived bounding envelope, not a measured valid-data footprint.")
        return {
            "item": {
                "type": "Feature", "stac_version": "1.0.0",
                "stac_extensions": sorted(self.extensions), "id": identity,
                "properties": properties, "geometry": {"type": "Polygon", "coordinates": [[
                    [west, south], [east, south], [east, north], [west, north], [west, south]]]},
                "bbox": extent, "assets": self.assets, "links": [],
            },
            "facts": {"assetPaths": self.paths, "geometryMethod": method,
                      "assetCount": len(self.assets), "packageFileCount": len(self.files),
                      "processingPerformed": False, "completeness": "required bands and declared local components present",
                      "validation": "metadata and raster headers; pixel integrity/checksums not validated",
                      "stageSuffixes": list(STAGE_SUFFIXES)},
            "warnings": self.warnings, "productType": product_type, "sensor": sensor,
        }


def _cloud(package, properties, value):
    if value is None:
        return
    try:
        cloud = _number(value)
        _require(0 <= cloud <= 100, "Cloud percentage out of range")
        properties["eo:cloud_cover"] = cloud
        package.extensions.add(EO)
    except PackageError:
        package.warnings.append("Invalid/unknown cloud cover omitted; original metadata retained.")


def _tile_extent(root):
    code = _one(root, "HORIZONTAL_CS_CODE", required=False)
    if not code:
        return None
    positions = {n.get("resolution"): n for n in root.iter() if _tag(n) == "Geoposition"}
    for size in (n for n in root.iter() if _tag(n) == "Size"):
        position = positions.get(size.get("resolution"))
        if position is None:
            continue
        x, y = _number(_one(position, "ULX")), _number(_one(position, "ULY"))
        dx, dy = _number(_one(position, "XDIM")), _number(_one(position, "YDIM"))
        cols, rows = _number(_one(size, "NCOLS")), _number(_one(size, "NROWS"))
        _require(cols > 0 and rows > 0 and dx > 0 and dy < 0, "Invalid tile georeferencing")
        try:
            return _bbox(transform_bounds(code, "EPSG:4326", x, y + rows * dy,
                                          x + cols * dx, y, densify_pts=21))
        except Exception as error:
            raise PackageError("Invalid tile CRS/extent") from error
    return None


def _sentinel(package, metadata):
    root = package.xml(metadata)
    level = _one(root, "PROCESSING_LEVEL")
    _require(level in ("Level-1C", "Level-2A"), "Unsupported Sentinel-2 processing level")
    product_type = f"Sentinel-2 SAFE {level}"
    expected_name = "mtd_msil1c.xml" if level == "Level-1C" else "mtd_msil2a.xml"
    _require(metadata.name.lower() == expected_name, "Sentinel metadata level/name mismatch")
    identity = _one(root, "PRODUCT_URI", False) or _one(root, "PRODUCT_URI_2A")
    suffix = "1C" if level == "Level-1C" else "2A"
    _require(re.match(r"^S2[ABC]_MSIL" + suffix + "_", identity),
             "Unsupported/conflicting Sentinel product identity/layout")
    spacecraft = _one(root, "SPACECRAFT_NAME")
    _require(spacecraft in ("Sentinel-2A", "Sentinel-2B", "Sentinel-2C"),
             "Unsupported Sentinel spacecraft")
    _require(identity.startswith("S2" + spacecraft[-1] + "_"),
             "Conflicting Sentinel spacecraft identity")
    start = _timestamp(_one(root, "PRODUCT_START_TIME"))
    end = _timestamp(_one(root, "PRODUCT_STOP_TIME"))
    _require(dt.datetime.fromisoformat(start.replace("Z", "+00:00")) <=
             dt.datetime.fromisoformat(end.replace("Z", "+00:00")), "Reversed acquisition interval")
    properties = {"datetime": start, "platform": spacecraft.lower(), "instruments": ["msi"]}
    if start != end:
        properties.update(datetime=None, start_datetime=start, end_datetime=end)
    for source, target in (("PROCESSING_BASELINE", "s2:processing_baseline"),
                           ("DATATAKE_TYPE", "s2:datatake_type"),
                           ("SENSING_ORBIT_NUMBER", "s2:relative_orbit")):
        value = _one(root, source, False)
        if value is not None:
            properties[target] = value
    _cloud(package, properties, _one(root, "Cloud_Coverage_Assessment", False))
    manifest_path = package.reference(metadata.parent, "manifest.safe")
    manifest = package.xml(manifest_path)
    package.asset(metadata, ["metadata"])
    package.asset(manifest_path, ["metadata"])
    references = [n.get("href") for n in manifest.iter() if _tag(n) == "fileLocation"]
    _require(references, "SAFE manifest has no component references")
    manifest_files = {package.reference(metadata.parent, ref) for ref in references}
    granules = [n for n in root.iter() if _tag(n) == "Granule"]
    _require(granules, "SAFE product has no compact granule image references")
    fallback = []
    required = {f"B{i:02d}" for i in range(1, 13)} | {"B8A"}
    if level == "Level-2A":
        required.remove("B10")
    for granule in granules:
        images = _texts(granule, "IMAGE_FILE") + _texts(granule, "IMAGE_FILE_2A")
        _require(images, "Granule has no image references")
        bands = set()
        tile_dirs = set()
        for ref in images:
            path = package.reference(metadata.parent, ref if ref.lower().endswith(".jp2") else ref + ".jp2")
            _require(path in manifest_files, "Declared image is absent from SAFE manifest")
            relative = path.relative_to(metadata.parent).parts
            _require(len(relative) >= 4 and relative[0] == "GRANULE" and relative[2] == "IMG_DATA",
                     "Unsupported SAFE image layout")
            tile_dirs.add(metadata.parent / "GRANULE" / relative[1])
            match = re.search(r"_(B(?:0[1-9]|1[0-2]|8A))(?:_|\.jp2$)", path.name, re.I)
            band = match.group(1).upper() if match else None
            if band:
                bands.add(band)
            roles = ["data"]
            if re.search(r"_(SCL|AOT|WVP|CLD|SNW)(?:_|\.jp2$)", path.name, re.I):
                roles = ["data", "quality"]
            elif "_TCI" in path.name.upper():
                roles = ["visual"]
            package.asset(path, roles, band)
        _require(required <= bands, f"Incomplete {level} granule: missing bands {sorted(required - bands)}")
        _require(len(tile_dirs) == 1, "One granule references multiple tile directories")
        tile_path = package.reference(next(iter(tile_dirs)), "MTD_TL.xml")
        _require(tile_path in manifest_files, "Granule metadata is absent from SAFE manifest")
        tile = package.xml(tile_path)
        box = _tile_extent(tile)
        if box:
            fallback.append(box)
        package.asset(tile_path, ["metadata"])
        for name in _texts(tile, "MASK_FILENAME"):
            path = package.reference(metadata.parent, name)
            package.asset(path, ["data", "quality"])
    # The manifest is authoritative for ancillary components too, including QA.
    for path in sorted(manifest_files):
        if path.suffix.lower() in (".xml", ".safe", ".gml", ".xsd"):
            package.xml(path)
        roles = ["data", "quality"] if "QI_DATA" in path.parts else ["metadata"]
        if path.suffix.lower() == ".jp2" and "QI_DATA" not in path.parts:
            roles = ["visual"] if "_TCI" in path.name.upper() else ["data"]
        package.asset(path, roles)
    return package.result(identity.removesuffix(".SAFE"), properties, product_type,
                          "Sentinel-2 MSI", fallback if len(fallback) == len(granules) else None)


def _unique_pairs(pairs):
    result = {}
    for key, value in pairs:
        _require(key not in result, f"Duplicate metadata key: {key}")
        result[key] = value
    return result


def _mtl_data(package, metadata):
    """Collection 2 JSON, XML and scalar ODL groups; never execute ODL content.

    USGS examples: stactools-packages/landsat tests/data-files/assets/*_MTL.*
    and opendatacube/eo-datasets tests/integration/data/LE07_L1TP_*/.
    """
    if metadata.suffix.lower() == ".xml":
        def convert(node):
            _require(not node.attrib, "Unsupported MTL XML attributes")
            return _unique_pairs((_tag(child), convert(child)) for child in node) if len(node) else (node.text or "").strip()
        root = package.xml(metadata)
        _require(_tag(root) == "LANDSAT_METADATA_FILE", "Missing LANDSAT_METADATA_FILE")
        return {_tag(root): convert(root)}
    source = package.read(metadata)
    if metadata.suffix.lower() == ".txt":
        try:
            lines = source.decode("utf-8-sig").splitlines()
        except UnicodeError as error:
            raise PackageError("Invalid UTF-8 MTL text") from error
        result = {}
        stack = [("", result)]
        ended = False
        for line in lines:
            line = line.strip()
            if not line:
                continue
            _require(not ended, "Content after MTL END")
            if line == "END":
                _require(len(stack) == 1, "Unclosed MTL group")
                ended = True
                continue
            match = re.fullmatch(r"([A-Z][A-Z0-9_]*)\s*=\s*(.+)", line)
            _require(match, "Unsupported MTL text syntax")
            key, value = match.groups()
            value = value.strip()
            if key == "END_GROUP":
                _require(len(stack) > 1 and value == stack[-1][0], "Mismatched MTL group")
                stack.pop()
                continue
            if key == "GROUP":
                _require(len(stack) < 16 and re.fullmatch(r"[A-Z][A-Z0-9_]*", value),
                         "Invalid or excessively nested MTL group")
                _require(value not in stack[-1][1], "Duplicate MTL group")
                group = {}
                stack[-1][1][value] = group
                stack.append((value, group))
                continue
            if value.startswith('"'):
                _require(re.fullmatch(r'"[^"\r\n]*"', value), "Invalid MTL quoted scalar")
                value = value[1:-1]
            else:
                _require(re.fullmatch(r"[A-Za-z0-9_.:+-]+", value), "Invalid MTL scalar")
            _require(key not in stack[-1][1], "Duplicate MTL field")
            stack[-1][1][key] = value
        _require(ended and len(stack) == 1, "Missing MTL END")
        return result
    try:
        raw = json.loads(source, parse_constant=lambda value: (_ for _ in ()).throw(
            PackageError("Nonfinite JSON metadata")), object_pairs_hook=_unique_pairs)
    except (ValueError, UnicodeError, RecursionError) as error:
        raise PackageError("Invalid Landsat MTL JSON") from error
    _require(isinstance(raw, dict), "MTL must be a JSON object")
    return raw


def _mtl_equivalent(value):
    if isinstance(value, dict):
        return {key: _mtl_equivalent(child) for key, child in value.items()}
    if isinstance(value, (str, int, float)) and not isinstance(value, bool):
        scalar = str(value)
        if re.fullmatch(r"[+-]?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?", scalar):
            return Decimal(scalar)
        return scalar
    raise PackageError("Unsupported MTL field type")


def _landsat(package, metadata, alternatives=()):
    raw = _mtl_data(package, metadata)
    for alternative in alternatives:
        _require(_mtl_equivalent(raw) == _mtl_equivalent(_mtl_data(package, alternative)),
                 "Conflicting alternative Landsat metadata serializations")
        package.asset(alternative, ["metadata"])
    data = raw.get("LANDSAT_METADATA_FILE")
    _require(isinstance(data, dict), "Missing LANDSAT_METADATA_FILE")
    contents = data.get("PRODUCT_CONTENTS")
    image = data.get("IMAGE_ATTRIBUTES")
    _require(isinstance(contents, dict) and isinstance(image, dict), "Incomplete Landsat metadata groups")
    level = contents.get("PROCESSING_LEVEL")
    _require(level in ("L1TP", "L1GT", "L1GS", "L2SP", "L2SR"), "Unsupported Landsat level")
    _require(str(contents.get("COLLECTION_NUMBER")) in ("2", "02"), "Only Landsat Collection 2 is supported")
    spacecraft = image.get("SPACECRAFT_ID")
    sensor = image.get("SENSOR_ID")
    families = {("LANDSAT_4", "TM"): ("LT04", ["tm"]),
                ("LANDSAT_5", "TM"): ("LT05", ["tm"]),
                ("LANDSAT_7", "ETM"): ("LE07", ["etm+"]),
                ("LANDSAT_8", "OLI_TIRS"): ("LC08", ["oli", "tirs"]),
                ("LANDSAT_9", "OLI_TIRS"): ("LC09", ["oli", "tirs"])}
    _require((spacecraft, sensor) in families, "Unsupported Landsat spacecraft/sensor pair")
    prefix, instruments = families[(spacecraft, sensor)]
    identity = contents.get("LANDSAT_PRODUCT_ID")
    _require(isinstance(identity, str) and re.fullmatch(
        re.escape(prefix) + r"_L[12][A-Z]{2}_\d{6}_\d{8}_\d{8}_02_(?:T1|T2|RT)", identity),
             "Invalid Landsat product identity")
    _require(identity.split("_")[1] == level,
             "Conflicting Landsat product identity")
    date, time = image.get("DATE_ACQUIRED"), image.get("SCENE_CENTER_TIME")
    _require(isinstance(date, str) and isinstance(time, str), "Missing acquisition date/time")
    properties = {"datetime": _timestamp(f"{date}T{time}"),
                  "platform": spacecraft.lower().replace("_", "-"),
                  "instruments": instruments, "landsat:collection_number": "02",
                  "processing:level": level}
    for key in ("WRS_PATH", "WRS_ROW", "SUN_AZIMUTH", "SUN_ELEVATION", "LANDSAT_SCENE_ID"):
        if key in image:
            properties["landsat:" + key.lower()] = image[key]
    _cloud(package, properties, image.get("CLOUD_COVER"))
    package.asset(metadata, ["metadata"])
    declarations = {key: value for key, value in contents.items() if key.startswith("FILE_NAME_")}
    if sensor == "OLI_TIRS":
        bands = [str(i) for i in range(1, 12 if level.startswith("L1") else 8)]
    else:
        bands = ["1", "2", "3", "4", "5", "7"]
        if level.startswith("L1"):
            bands += ["6_VCID_1", "6_VCID_2", "8"] if sensor == "ETM" else ["6"]
    required = {f"FILE_NAME_BAND_{band}" for band in bands}
    required |= {"FILE_NAME_QUALITY_L1_PIXEL", "FILE_NAME_QUALITY_L1_RADIOMETRIC_SATURATION"}
    if level.startswith("L2"):
        required |= ({"FILE_NAME_QUALITY_L2_AEROSOL"} if sensor == "OLI_TIRS" else
                     {"FILE_NAME_ATMOSPHERIC_OPACITY", "FILE_NAME_QUALITY_L2_SURFACE_REFLECTANCE_CLOUD"})
    if level == "L2SP":
        required.add("FILE_NAME_BAND_ST_B10" if sensor == "OLI_TIRS" else "FILE_NAME_BAND_ST_B6")
        required |= {"FILE_NAME_" + field for field in (
            "THERMAL_RADIANCE", "UPWELL_RADIANCE", "DOWNWELL_RADIANCE",
            "ATMOSPHERIC_TRANSMITTANCE", "EMISSIVITY", "EMISSIVITY_STDEV",
            "CLOUD_DISTANCE", "QUALITY_L2_SURFACE_TEMPERATURE")}
    _require(required <= declarations.keys(),
             f"Incomplete Landsat product declarations: {sorted(required - declarations.keys())}")
    for key, value in sorted(declarations.items()):
        # MTL XML/TXT are alternative metadata serializations, not required input.
        optional = key in ("FILE_NAME_METADATA_ODL", "FILE_NAME_METADATA_XML")
        _require(isinstance(value, str) and not any(
            c in value for c in ("\\", ":", "?", "#", "%", "\x00")) and
            not PurePosixPath(value).is_absolute() and ".." not in PurePosixPath(value).parts,
            "Unsafe package reference")
        candidate = (metadata.parent / value).relative_to(package.root).as_posix()
        if optional and candidate not in package.files:
            package.warnings.append(f"Optional metadata serialization not supplied: {value}")
            continue
        path = package.reference(metadata.parent, value)
        if path.suffix.lower() in (".xml", ".gml", ".xsd"):
            package.xml(path)
        band = re.fullmatch(r"FILE_NAME_BAND_(\d+(?:_VCID_[12])?|ST_B\d+)", key)
        roles = ["data", "quality"] if "QUALITY" in key else (
            ["data"] if path.suffix.lower() in (".tif", ".tiff") else ["metadata"])
        package.asset(path, roles, band.group(1) if band else None)
    projection = data.get("PROJECTION_ATTRIBUTES", {})
    fallback = []
    if isinstance(projection, dict):
        latkeys = [f"CORNER_{c}_LAT_PRODUCT" for c in ("UL", "UR", "LL", "LR")]
        lonkeys = [f"CORNER_{c}_LON_PRODUCT" for c in ("UL", "UR", "LL", "LR")]
        if all(k in projection for k in latkeys + lonkeys):
            lats = [_number(projection[k]) for k in latkeys]
            lons = [_number(projection[k]) for k in lonkeys]
            fallback.append(_bbox([min(lons), min(lats), max(lons), max(lats)]))
    return package.result(identity, properties, f"Landsat Collection 2 {level}", sensor, fallback)


def read_package(directory):
    """Read exactly one recognized, complete product; never fallback to a band."""
    package = Package(directory)
    from products_vector import read_vector_package
    vector = read_vector_package(package)
    if vector:
        return vector
    if len(package.files) == 1:
        path = next(iter(package.files.values()))
        if path.suffix.lower() in (
            ".tif", ".tiff", ".jp2", ".img", ".jpg", ".jpeg", ".png",
            ".mp4", ".mov", ".m4v", ".avi", ".las", ".laz", ".e57",
        ):
            from extract import extract as extract_file
            metadata = extract_file(path, path.name)
            relative = path.relative_to(package.root).as_posix()
            properties = dict(metadata["properties"])
            properties.update({
                "title": path.stem,
                "datetime": properties.get("datetime"),
                "studio:extraction_facts": metadata["facts"],
                "studio:extraction_warnings": metadata["warnings"],
                "studio:missing_metadata": metadata["missing"],
            })
            asset = dict(metadata["asset"])
            asset.update({"href": quote(relative, safe="/-._~"),
                          "type": {".tif": "image/tiff; application=geotiff",
                                   ".tiff": "image/tiff; application=geotiff",
                                   ".jp2": "image/jp2", ".jpg": "image/jpeg",
                                   ".jpeg": "image/jpeg", ".png": "image/png",
                                   ".las": "application/vnd.las",
                                   ".laz": "application/vnd.laszip",
                                   ".e57": "application/vnd.e57"}.get(
                                       path.suffix.lower(), "application/octet-stream")})
            item = {
                "type": "Feature", "stac_version": "1.0.0",
                "stac_extensions": metadata["extensions"],
                "id": re.sub(r"[^A-Za-z0-9._-]+", "-", path.stem)[:160] or "source-item",
                "properties": properties, "geometry": metadata["geometry"],
                "assets": {"data": asset}, "links": [],
            }
            if metadata["bbox"] is not None:
                item["bbox"] = metadata["bbox"]
            return {"items": [{"item": item, "assetPaths": {"data": relative},
                               "facts": {"category": metadata["category"]},
                               "warnings": metadata["warnings"]}],
                    "facts": {"reader": "native single-file metadata extractor"},
                    "warnings": []}
    sentinel = [p for p in package.files.values()
                if p.name.lower() in ("mtd_msil1c.xml", "mtd_msil2a.xml")]
    landsat = [p for p in package.files.values() if re.search(r"_MTL\.(json|xml|txt)$", p.name, re.I)]
    landsat_groups = {p.with_suffix("") for p in landsat}
    from products_dimap import is_dimap_metadata
    maxar, dimap = [], []
    for path in package.files.values():
        if path.suffix.lower() not in (".xml", ".dim") or path in landsat or path in sentinel:
            continue
        root = package.xml(path)
        if _tag(root) == "isd":
            maxar.append(path)
        elif is_dimap_metadata(path):
            dimap.append(path)
    _require(len(sentinel) + len(landsat_groups) + len(maxar) + len(dimap) == 1,
             "Expected exactly one supported product metadata file; unsupported or ambiguous package")
    if sentinel:
        return _sentinel(package, sentinel[0])
    if maxar:
        from products_maxar import read_maxar
        return read_maxar(package, maxar[0])
    if dimap:
        from products_dimap import read_dimap
        return read_dimap(package, dimap[0])
    landsat.sort(key=lambda p: {".json": 0, ".xml": 1, ".txt": 2}[p.suffix.lower()])
    return _landsat(package, landsat[0], landsat[1:])


def main(argv=None):
    args = sys.argv[1:] if argv is None else argv
    if len(args) != 1:
        print(json.dumps({"error": "Usage: python /app/products.py /input"}), file=sys.stderr)
        return 2
    try:
        result = read_package(args[0])
        if "items" not in result:
            result = {
                "items": [{"item": result["item"], "assetPaths": result["facts"]["assetPaths"],
                           "facts": result["facts"], "warnings": result["warnings"]}],
                "facts": {"reader": "native product adapter"},
                "warnings": result["warnings"],
            }
        print(json.dumps(result, allow_nan=False))
        return 0
    except (PackageError, OSError, ValueError, RecursionError) as error:
        print(json.dumps({"error": str(error), "kind": "unsupported-or-incomplete-package"}))
        return 1


if __name__ == "__main__":
    sys.modules["products"] = sys.modules[__name__]
    sys.exit(main())
