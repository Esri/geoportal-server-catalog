"""Reader-driven vector layer and oriented-image metadata discovery."""

from datetime import date, datetime, time, timezone
import hashlib
import json
import math
from pathlib import Path, PurePosixPath
import re
from urllib.parse import quote


IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".tif", ".tiff", ".jp2"}
DATE_NAME = re.compile(r"(?:date|time|datetime|acq|acquisition|capture)", re.I)
IMAGE_NAME = re.compile(r"(?:image|photo|picture|filename|file|uri|url)", re.I)
LONGITUDE_NAME = re.compile(r"(?:longitude|long|lon|camera_x|xcoord)", re.I)
LATITUDE_NAME = re.compile(r"(?:latitude|lat|camera_y|ycoord)", re.I)
MAX_IMAGE_ROWS = 5000
MAX_DATE_SCAN = 100000
MAX_JSON_BYTES = 6 * 1024 * 1024
MAX_FIELDS = 512
WGS84 = "EPSG:4326"


def _value(feature, index):
    value = feature.GetField(index)
    if value is None:
        return None
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    if isinstance(value, (str, int, float, bool)):
        if isinstance(value, float) and not math.isfinite(value):
            return None
        return value[:4000] if isinstance(value, str) else value
    return str(value)[:1000]


def _parse_time(value, field_type):
    if value is None:
        return None
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, date):
        parsed = datetime.combine(value, time.min, timezone.utc)
    elif isinstance(value, str):
        text = value.strip()
        if re.fullmatch(r"\d{4}[-/]\d{2}[-/]\d{2}", text):
            try:
                day = date.fromisoformat(text.replace("/", "-"))
                start = datetime.combine(day, time.min, timezone.utc)
                end = datetime.combine(day, time.max.replace(microsecond=0), timezone.utc)
                return ("interval", start.isoformat().replace("+00:00", "Z"),
                        end.isoformat().replace("+00:00", "Z"))
            except ValueError:
                return None
        if re.match(r"^\d{4}/\d{2}/\d{2}\b", text):
            text = text[:10].replace("/", "-") + text[10:]
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    if parsed.tzinfo is None:
        if field_type != "Date":
            return None
        parsed = parsed.replace(tzinfo=timezone.utc)
    stamp = parsed.astimezone(timezone.utc).isoformat(timespec="microseconds").replace("+00:00", "Z")
    if stamp.endswith(".000000Z"):
        stamp = stamp[:-8] + "Z"
    return ("instant", stamp)


def _properties(layer, feature):
    definition = layer.GetLayerDefn()
    return {
        definition.GetFieldDefn(index).GetNameRef(): _value(feature, index)
        for index in range(definition.GetFieldCount())
    }


def _fields(layer):
    definition = layer.GetLayerDefn()
    if definition.GetFieldCount() > MAX_FIELDS:
        raise ValueError(f"Layer {layer.GetName()} exceeds the {MAX_FIELDS}-field metadata limit.")
    return [{
        "name": definition.GetFieldDefn(index).GetNameRef(),
        "type": definition.GetFieldDefn(index).GetTypeName(),
        "subtype": definition.GetFieldDefn(index).GetSubType(),
        "width": definition.GetFieldDefn(index).GetWidth(),
        "precision": definition.GetFieldDefn(index).GetPrecision(),
    } for index in range(definition.GetFieldCount())]


def _transform_geometry(geometry, source_srs):
    if geometry is None:
        return None
    clone = geometry.Clone()
    if source_srs is None:
        return None
    try:
        from osgeo import osr
        source = source_srs.Clone()
        target = osr.SpatialReference()
        target.ImportFromEPSG(4326)
        if hasattr(osr, "OAMS_TRADITIONAL_GIS_ORDER"):
            source.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
            target.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        if not source.IsSame(target):
            if clone.Transform(osr.CoordinateTransformation(source, target)) != 0:
                return None
        return clone
    except Exception:
        return None


def _point(geometry, source_srs):
    transformed = _transform_geometry(geometry, source_srs)
    if transformed is None or transformed.GetGeometryType() not in (1, 0x80000001):
        return None
    x, y = transformed.GetX(), transformed.GetY()
    if not math.isfinite(x) or not math.isfinite(y) or not (-180 <= x <= 180 and -90 <= y <= 90):
        return None
    return {"type": "Point", "coordinates": [x, y]}, [x, y, x, y]


def _extent(layer, source_srs):
    if source_srs is None:
        return None
    try:
        from osgeo import ogr
        extent = layer.GetExtent(force=1)
        if not extent or not all(math.isfinite(value) for value in extent):
            return None
        min_x, max_x, min_y, max_y = extent
        ring = ogr.Geometry(ogr.wkbLinearRing)
        corners = ((min_x, min_y), (max_x, min_y), (max_x, max_y), (min_x, max_y), (min_x, min_y))
        for (start_x, start_y), (end_x, end_y) in zip(corners, corners[1:]):
            for step in range(21):
                ratio = step / 20
                ring.AddPoint_2D(start_x + (end_x - start_x) * ratio,
                                 start_y + (end_y - start_y) * ratio)
        polygon = ogr.Geometry(ogr.wkbPolygon)
        polygon.AddGeometry(ring)
        transformed = _transform_geometry(polygon, source_srs)
        if transformed is None:
            return None
        west, east, south, north = transformed.GetEnvelope()
        if not (-180 <= west < east <= 180 and -90 <= south < north <= 90) or east - west >= 180:
            return None
        return ({"type": "Polygon", "coordinates": [[
            [west, south], [east, south], [east, north], [west, north], [west, south]
        ]]}, [west, south, east, north])
    except Exception:
        return None


def _safe_relative(value):
    if not isinstance(value, str) or not value.strip() or "\\" in value or "\x00" in value:
        return None
    path = PurePosixPath(value.strip())
    if path.is_absolute() or ".." in path.parts or ":" in value or "?" in value or "#" in value:
        return None
    return path.as_posix()


def _image_field(layer, package):
    definition = layer.GetLayerDefn()
    candidates = []
    for index in range(definition.GetFieldCount()):
        field = definition.GetFieldDefn(index)
        if field.GetTypeName().lower() not in ("string", "wide string"):
            continue
        name = field.GetNameRef()
        if not IMAGE_NAME.search(name):
            continue
        layer.ResetReading()
        matches = 0
        for _ in range(100):
            feature = layer.GetNextFeature()
            if feature is None:
                break
            value = feature.GetField(index)
            if isinstance(value, str) and Path(value.replace("\\", "/")).suffix.lower() in IMAGE_SUFFIXES:
                matches += 1
        if matches:
            candidates.append((matches, index))
    layer.ResetReading()
    return max(candidates)[1] if candidates else None


def _time_fields(layer):
    definition = layer.GetLayerDefn()
    return [(index, definition.GetFieldDefn(index).GetTypeName(), definition.GetFieldDefn(index).GetNameRef())
            for index in range(definition.GetFieldCount())
            if DATE_NAME.search(definition.GetFieldDefn(index).GetNameRef())
            or definition.GetFieldDefn(index).GetTypeName().lower() in ("date", "datetime")][:32]


def _time_range(layer, fields, row=None):
    ranges = {}
    def consume(feature):
        for index, kind, name in fields:
            result = _parse_time(feature.GetField(index), kind)
            if not result:
                continue
            start = result[1]
            end = result[2] if result[0] == "interval" else result[1]
            if index not in ranges:
                ranges[index] = [name.lower(), start, end, result[0]]
            else:
                ranges[index][1] = min(ranges[index][1], start)
                ranges[index][2] = max(ranges[index][2], end)
                if result[0] == "interval":
                    ranges[index][3] = "interval"
    if row is not None:
        consume(row)
    else:
        layer.ResetReading()
        truncated = False
        for count, feature in enumerate(layer):
            if count >= MAX_DATE_SCAN:
                truncated = True
                break
            consume(feature)
        layer.ResetReading()
        if truncated:
            return None
    parsed = list(ranges.values())
    if not parsed:
        return None
    parsed.sort(key=lambda entry: (0 if "acq" in entry[0] or "capture" in entry[0] else 1, entry[0]))
    _, start, end, kind = parsed[0]
    if kind == "instant" and start == end:
        return {"datetime": start}
    return {"datetime": None, "start_datetime": start, "end_datetime": end}


def _dataset_sources(package):
    files = list(package.files)
    sources = []
    gdb_prefixes = sorted({match.group(1) + "/" for path in files
                           if (match := re.match(r"^(.*?\.gdb)/", path, re.I))})
    for prefix in gdb_prefixes:
        sources.append((prefix[:-1], [path for path in files if path.startswith(prefix)]))
    for path in files:
        lower = path.lower()
        if lower.endswith(".gpkg") and not any(path.startswith(prefix) for prefix in gdb_prefixes):
            sources.append((path, [path]))
    for path in files:
        if not path.lower().endswith(".shp") or any(path.startswith(prefix) for prefix in gdb_prefixes):
            continue
        stem = path[:-4]
        members = [candidate for candidate in files if candidate == path or candidate.startswith(stem + ".")
                   and candidate[len(stem) + 1:].lower() in {
                       "dbf", "shx", "prj", "cpg", "qix", "sbn", "sbx", "shp.xml"
                   }]
        sources.append((path, members))
    return sources


def _vector_item(package, dataset_name, layer, fields, component_paths):
    name = layer.GetName()
    source_srs = layer.GetSpatialRef()
    extent = _extent(layer, source_srs)
    geometry, bbox = extent if extent else (None, None)
    layer_fields = _fields(layer)
    feature_count = layer.GetFeatureCount(force=0)
    time_values = _time_range(layer, _time_fields(layer))
    common = {
        "title": f"{Path(dataset_name).name} - {name}",
        "studio:source_dataset": dataset_name,
        "studio:source_layer": name,
        "studio:feature_count": feature_count if feature_count >= 0 else None,
        "studio:source_fields": layer_fields,
        "studio:geometry_type": layer.GetGeomType(),
        "studio:geometry_method": "layer extent envelope" if extent else "unavailable",
        "studio:source_crs": source_srs.GetAuthorityCode(None) if source_srs else None,
        "studio:source_crs_wkt": source_srs.ExportToWkt()[:4000] if source_srs and not source_srs.GetAuthorityCode(None) else None,
        "datetime": time_values.get("datetime") if time_values else None,
        **({key: value for key, value in time_values.items() if key != "datetime"} if time_values else {}),
    }
    warnings = ["Feature properties and field definitions are preserved; semantic mapping is not inferred."]
    if extent:
        warnings.append("Geometry is the full layer extent envelope, not a feature-by-feature footprint.")
    else:
        warnings.append("Layer extent is unavailable or has no verifiable geographic CRS.")
    if not time_values:
        warnings.append("No acquisition timestamp or temporal interval was identified in layer metadata.")

    layer_assets, layer_paths = _dataset_assets(package, component_paths, ["data"])
    item = {
        "type": "Feature", "stac_version": "1.0.0", "stac_extensions": [],
        "id": re.sub(r"[^A-Za-z0-9._-]+", "-", f"{dataset_name}-{name}").strip("-")[:160] or "vector-layer",
        "properties": common, "geometry": geometry, "assets": layer_assets, "links": [],
    }
    if bbox is not None:
        item["bbox"] = bbox
    return {"item": item, "assetPaths": layer_paths, "warnings": warnings}


def _dataset_assets(package, component_paths, roles):
    relative_paths = set(component_paths)
    for path in component_paths:
        asset_roles = ["metadata"] if Path(path).suffix.lower() in {".prj", ".cpg", ".xml"} else roles
        package.asset(package.root / path, asset_roles)
    assets = {key: value for key, value in package.assets.items()
              if package.paths.get(key) in relative_paths}
    paths = {key: package.paths[key] for key in assets}
    return assets, paths


def _oriented_items(package, dataset_name, layer, fields, component_paths):
    image_index = _image_field(layer, package)
    if image_index is None:
        return None
    definition = layer.GetLayerDefn()
    image_field = definition.GetFieldDefn(image_index).GetNameRef()
    time_fields = _time_fields(layer)
    source_srs = layer.GetSpatialRef()
    metadata_assets, metadata_paths = _dataset_assets(package, component_paths, ["metadata"])
    coordinate_fields = {
        "x": next((index for index in range(definition.GetFieldCount())
                   if definition.GetFieldDefn(index).GetNameRef().lower() in {"x", "xcoord"}
                   or LONGITUDE_NAME.search(definition.GetFieldDefn(index).GetNameRef())), None),
        "y": next((index for index in range(definition.GetFieldCount())
                   if definition.GetFieldDefn(index).GetNameRef().lower() in {"y", "ycoord"}
                   or LATITUDE_NAME.search(definition.GetFieldDefn(index).GetNameRef())), None),
    }
    rows, seen_images = [], set()
    layer.ResetReading()
    for feature in layer:
        image_ref = feature.GetField(image_index)
        if not isinstance(image_ref, str) or Path(image_ref.replace("\\", "/")).suffix.lower() not in IMAGE_SUFFIXES:
            continue
        if len(rows) >= MAX_IMAGE_ROWS:
            raise ValueError(f"Oriented imagery layer {layer.GetName()} exceeds {MAX_IMAGE_ROWS} image rows.")
        values = _properties(layer, feature)
        point = _point(feature.GetGeometryRef(), source_srs)
        if point is None and coordinate_fields["x"] is not None and coordinate_fields["y"] is not None:
            try:
                x, y = float(feature.GetField(coordinate_fields["x"])), float(feature.GetField(coordinate_fields["y"]))
                if math.isfinite(x) and math.isfinite(y):
                    if source_srs is not None:
                        from osgeo import ogr
                        geom = ogr.Geometry(ogr.wkbPoint)
                        geom.AddPoint_2D(x, y)
                        point = _point(geom, source_srs)
                    elif LONGITUDE_NAME.search(definition.GetFieldDefn(coordinate_fields["x"]).GetNameRef()) \
                            and LATITUDE_NAME.search(definition.GetFieldDefn(coordinate_fields["y"]).GetNameRef()) \
                            and -180 <= x <= 180 and -90 <= y <= 90:
                        point = ({"type": "Point", "coordinates": [x, y]}, [x, y, x, y])
            except (TypeError, ValueError):
                point = None
        temporal = _time_range(layer, time_fields, feature)
        relative = _safe_relative(image_ref.replace("\\", "/"))
        image_identity = relative or image_ref
        if image_identity in seen_images:
            raise ValueError(f"Oriented imagery layer {layer.GetName()} contains duplicate image references.")
        seen_images.add(image_identity)
        if relative in package.files:
            package.asset(package.root / relative, ["data"])
            image_key = next(key for key, path in package.paths.items() if path == relative)
            href = quote(relative, safe="/-._~")
            asset_path = relative
        else:
            href = "source-reference"
            asset_path = "source:" + relative if relative else None
        digest_source = json.dumps([relative or image_ref, values], sort_keys=True, default=str)
        item_id = hashlib.sha256(digest_source.encode()).hexdigest()[:32]
        properties = {
            "title": Path(image_ref.replace("\\", "/")).name or item_id,
            "datetime": temporal.get("datetime") if temporal else None,
            "studio:source_dataset": dataset_name,
            "studio:source_layer": layer.GetName(),
            "studio:source_fields": values,
            "studio:geometry_method": "oriented image camera point" if point else "unavailable",
        }
        if temporal:
            properties.update({key: value for key, value in temporal.items() if key != "datetime"})
        item = {
            "type": "Feature", "stac_version": "1.0.0", "stac_extensions": [],
            "id": item_id, "properties": properties,
            "geometry": point[0] if point else None, "assets": dict(metadata_assets), "links": [],
        }
        if point:
            item["bbox"] = point[1]
        paths = dict(metadata_paths)
        if relative in package.files:
            item["assets"]["data"] = package.assets[image_key]
            paths["data"] = relative
        elif asset_path and asset_path.startswith("source:"):
            item["assets"]["data"] = {
                "href": href, "title": Path(image_ref.replace("\\", "/")).name,
                "roles": ["data"], "type": "application/octet-stream",
            }
            paths["data"] = asset_path
        elif not asset_path:
            properties["studio:source_image_reference"] = str(image_ref)[:1000]
        warnings = []
        if not point:
            warnings.append("No verifiable camera-location point was found for this image row.")
        if not temporal:
            warnings.append("No acquisition timestamp or temporal interval was identified for this image row.")
        if not asset_path:
            warnings.append("Image reference is not a safe relative asset path.")
        elif asset_path.startswith("source:"):
            warnings.append("Image asset must resolve within the approved source inventory.")
        rows.append({"item": item, "assetPaths": paths, "warnings": warnings})
    layer.ResetReading()
    if not rows:
        return None
    return rows


def read_vector_package(package):
    sources = _dataset_sources(package)
    if not sources:
        return None
    try:
        from osgeo import ogr
    except ImportError as error:
        raise ValueError("GDAL/OGR vector readers are unavailable in this worker.") from error
    items, warnings = [], []
    for dataset_name, component_paths in sources:
        if not component_paths:
            continue
        dataset_path = package.root / dataset_name
        if not dataset_path.exists():
            dataset_path = package.root / component_paths[0]
        dataset = ogr.Open(str(dataset_path), 0)
        if dataset is None:
            raise ValueError(f"GDAL/OGR could not open vector dataset: {dataset_name}")
        if dataset.GetLayerCount() > 1000:
            raise ValueError(f"Vector dataset {dataset_name} exceeds the 1,000-layer limit.")
        for layer_index in range(dataset.GetLayerCount()):
            layer = dataset.GetLayerByIndex(layer_index)
            if layer is None:
                raise ValueError(f"Could not read layer {layer_index} in {dataset_name}.")
            fields = _fields(layer)
            oriented = _oriented_items(package, dataset_name, layer, fields, component_paths)
            if oriented:
                for entry in oriented:
                    items.append(entry)
            else:
                items.append(_vector_item(package, dataset_name, layer, fields, component_paths))
        dataset = None
    if not items:
        raise ValueError("Vector datasets contain no readable layers.")
    if len(items) > MAX_IMAGE_ROWS:
        raise ValueError(f"Vector discovery exceeds the {MAX_IMAGE_ROWS}-item limit.")
    result = {
        "items": items,
        "facts": {"datasetCount": len(sources), "itemCount": len(items),
                  "reader": "GDAL/OGR layer schema, extent and feature metadata"},
        "warnings": warnings,
    }
    if len(json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8")) > MAX_JSON_BYTES:
        raise ValueError("Vector metadata exceeds the 6 MiB output limit.")
    return result
