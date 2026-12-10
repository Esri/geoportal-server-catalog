"""Conservative native DIMAP readers; metadata ingestion, not orthorectification.

Supported: DIMAP 1.1 SPOTSCENE_1A, SPOT 4 HRVIR / SPOT 5 HRG; DIMAP 2.0
PHR_SENSOR (1A/1B), S6_SENSOR and S7_SENSOR PRODUCT documents. Only composite
TIFF/JP2 imagery, single images or complete regular nonoverlapping DIMAP2 tiles.
DMC, SPOT 1-3, Neo/VHR2020, mosaics, bundles as one item, projected/ortho,
other profiles/versions and band-separated products are deliberately excluded.

Evidence (accessed 2026-11-02; synthetic tests are NOT vendor validation):
* https://gdal.org/en/stable/drivers/raster/dimap.html
* https://github.com/OSGeo/gdal/blob/master/autotest/gdrivers/data/dimap/METADATA.DIM
* https://github.com/OSGeo/gdal/tree/master/autotest/gdrivers/data/dimap2/single_component
  GDAL explicitly calls its DIMAP2 fixture "fake and stripped"; schema evidence only.
* https://github.com/OSGeo/gdal/blob/master/gcore/mdreader/reader_spot.cpp
* https://github.com/NeoGeographyToolkit/StereoPipeline/blob/master/src/asp/Camera/PleiadesXML.cc
  Independently implements the PHR_SENSOR, S6_SENSOR and S7_SENSOR profiles.
* https://github.com/sertit/eoreader/blob/main/eoreader/products/optical/spot45_product.py
* https://github.com/sertit/eoreader/blob/main/eoreader/products/optical/dimap_v2_product.py
* https://earth.esa.int/eogateway/documents/20142/37627/SPOT-6-7-imagery-user-guide.pdf

Group a directory at METADATA.DIM or DIM_*.XML (case insensitive), then validate
its content here. RPC/STRIP/VOL XML are NOT product markers. One marker per item;
do not silently merge bundle children. Preserve .dim/.xml/.tif/.tiff/.jp2/.gml/
.jpg/.jpeg and other declared local components during staging. References are
resolved relative to each declaring XML, never searched by filename/basename.
"""

import hashlib
import json
from pathlib import Path
import re


PROFILES = ("SPOTSCENE_1A", "PHR_SENSOR", "S6_SENSOR", "S7_SENSOR")
RECOGNITION_NAMES = ("METADATA.DIM", "DIM_*.XML")


def is_dimap_metadata(path):
    """Filename candidate only; read_dimap must validate the native document."""
    name = Path(path).name.upper()
    return name == "METADATA.DIM" or bool(re.fullmatch(r"DIM_.+\.XML", name))


def _nodes(root, path):
    current = [root]
    for part in path.split("/"):
        current = [child for parent in current for child in parent
                   if child.tag.rsplit("}", 1)[-1] == part]
    return current


def _node(root, path, required=True):
    from products import _require
    nodes = _nodes(root, path)
    _require(len(nodes) <= 1, f"Ambiguous DIMAP {path}")
    _require(nodes or not required, f"Missing DIMAP {path}")
    return nodes[0] if nodes else None


def _value(root, path, required=True):
    from products import _require
    node = _node(root, path, required)
    text = (node.text or "").strip() if node is not None else None
    _require(text or not required, f"Empty DIMAP {path}")
    return text or None


def _integer(value):
    from products import _require
    _require(isinstance(value, str) and re.fullmatch(r"[0-9]+", value),
             "Invalid DIMAP integer")
    result = int(value)
    _require(0 < result <= 1000000000, "Invalid DIMAP dimension/count")
    return result


def _envelope(root, version):
    from products import _bbox, _number, _require
    path = "Dataset_Frame" if version == "1.1" else "Dataset_Content/Dataset_Extent"
    extent = _node(root, path, required=False)
    if extent is None:
        return None
    vertices = _nodes(extent, "Vertex")
    _require(len(vertices) == 4, "DIMAP extent requires four declared vertices")
    lon_key, lat_key = ("FRAME_LON", "FRAME_LAT") if version == "1.1" else ("LON", "LAT")
    points = [(_number(_value(v, lon_key)), _number(_value(v, lat_key))) for v in vertices]
    _require(len(set(points)) == 4, "Degenerate DIMAP vertices")
    _require(all(-180 <= x <= 180 and -90 <= y <= 90 for x, y in points),
             "Invalid DIMAP longitude/latitude")
    crs_path = ("Coordinate_Reference_System/Horizontal_CS/HORIZONTAL_CS_CODE"
                if version == "1.1" else
                "Coordinate_Reference_System/Geodetic_CRS/GEODETIC_CRS_CODE")
    code = _value(root, crs_path)
    _require(code in ("EPSG:4326", "urn:ogc:def:crs:EPSG::4326"),
             "DIMAP metadata extent requires an explicit WGS84 geographic CRS")
    return _bbox([min(p[0] for p in points), min(p[1] for p in points),
                  max(p[0] for p in points), max(p[1] for p in points)])


def _native_identity(root, version, profile):
    from products import _require, _timestamp
    source_path = ("Dataset_Sources/Source_Information" if version == "1.1"
                   else "Dataset_Sources/Source_Identification")
    source = _node(root, source_path)
    scene = _node(source, "Scene_Source" if version == "1.1" else "Strip_Source")
    mission = _value(scene, "MISSION")
    index = _value(scene, "MISSION_INDEX")
    instrument = _value(scene, "INSTRUMENT")
    if version == "1.1":
        _require(mission == "SPOT" and index in ("4", "5"),
                 "Unsupported DIMAP1 mission (only SPOT 4/5)")
        _require(instrument == {"4": "HRVIR", "5": "HRG"}[index],
                 "Conflicting DIMAP1 instrument and mission")
        level = _value(root, "Data_Processing/PROCESSING_LEVEL")
        _require(level == "1A" and _value(scene, "SCENE_PROCESSING_LEVEL") == level,
                 "Unsupported/conflicting DIMAP1 processing level")
        spectral = _value(scene, "SENSOR_CODE")
        modes = ({"M": 1, "X": 3, "I": 4} if index == "4"
                 else {"HM": 1, "T": 1, "X": 3, "J": 4})
        _require(spectral in modes, "Unsupported DIMAP1 spectral mode")
        native_name = _value(root, "Dataset_Id/DATASET_NAME")
        job = _value(root, "Production/JOB_ID")
        platform, sensor = f"spot-{index}", f"SPOT {index}"
    else:
        _require(_value(root, "Metadata_Identification/METADATA_SUBPROFILE") == "PRODUCT",
                 "DIMAP2 document is not a PRODUCT")
        if profile == "PHR_SENSOR":
            _require(mission == "PHR" and index in ("1A", "1B") and instrument == "PHR",
                     "Conflicting/unsupported Pleiades identity")
            platform, sensor = f"pleiades-{index.lower()}", "Pleiades"
        else:
            expected = "6" if profile == "S6_SENSOR" else "7"
            _require(mission == "SPOT" and index == expected and instrument == "NAOMI",
                     "Conflicting/unsupported SPOT 6/7 identity")
            platform, sensor = f"spot-{index}", f"SPOT {index}"
        settings = _node(root, "Processing_Information/Product_Settings")
        level = _value(settings, "PROCESSING_LEVEL")
        _require(level == "SENSOR", "Only DIMAP2 primary SENSOR processing is supported")
        spectral = _value(settings, "SPECTRAL_PROCESSING")
        modes = {"P": 1, "MS": 4, "PMS": 4, "MS-N": 3, "MS-X": 3,
                 "PMS-N": 3, "PMS-X": 3}
        _require(spectral in modes, "Unsupported DIMAP2 spectral mode")
        delivery = _node(root, "Product_Information/Delivery_Identification")
        native_name, job = _value(delivery, "PRODUCT_CODE"), _value(delivery, "JOB_ID")
    source_id = _value(source, "SOURCE_ID")
    date, time = _value(scene, "IMAGING_DATE"), _value(scene, "IMAGING_TIME")
    _require(re.fullmatch(r"\d{4}-\d{2}-\d{2}", date), "Invalid DIMAP imaging date")
    _require(re.fullmatch(r"\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?", time),
             "Invalid DIMAP imaging time")
    naive = not re.search(r"(Z|[+-]\d{2}:\d{2})$", time)
    if version == "2.0":
        temporal = _value(root, "Coordinate_Reference_System/Temporal_CRS/TEMPORAL_CRS_NAME",
                          required=False)
        _require(temporal in (None, "UTC"), "Unsupported DIMAP temporal CRS")
        _require(not naive or temporal == "UTC", "DIMAP acquisition time lacks a UTC declaration")
    # SPOT DIMAP1 Scene_Source uses UTC, as in GDAL's native SPOT metadata reader.
    acquired = _timestamp(date + "T" + time + ("Z" if naive else ""))
    identity_fields = [native_name, job, source_id, profile, spectral, acquired, platform]
    _require(all(len(v) <= 1024 for v in identity_fields), "Oversized DIMAP identity")
    identity = "dimap-" + hashlib.sha256(
        json.dumps(identity_fields, ensure_ascii=True).encode("utf-8")).hexdigest()
    properties = {"datetime": acquired, "platform": platform,
                  "instruments": [instrument.lower()], "title": native_name,
                  "product:source_id": source_id, "product:job_id": job,
                  "product:metadata_profile": profile, "product:dimap_version": version,
                  "product:processing_level": level, "product:spectral_processing": spectral}
    return identity, properties, sensor, modes[spectral]


def _imagery(package, root, path, version, expected_bands):
    from products import _require
    raster_root = root if version == "1.1" else _node(root, "Raster_Data")
    dims = _node(raster_root, "Raster_Dimensions")
    rows, cols, bands = [_integer(_value(dims, name)) for name in ("NROWS", "NCOLS", "NBANDS")]
    _require(bands == expected_bands, "DIMAP spectral mode and NBANDS disagree")
    access = _node(raster_root, "Data_Access")
    _require(_value(access, "DATA_FILE_ORGANISATION") == "BAND_COMPOSITE",
             "Only DIMAP BAND_COMPOSITE imagery is supported")
    fmt = _value(access, "DATA_FILE_FORMAT")
    allowed = {"GEOTIFF": (".tif", ".tiff"), "image/tiff": (".tif", ".tiff"),
               "image/jp2": (".jp2",)}
    _require(fmt in allowed, "Unsupported DIMAP imagery encoding")
    entries = _nodes(access, "Data_File" if version == "1.1" else "Data_Files/Data_File")
    _require(0 < len(entries) <= 1024, "Missing/excessive DIMAP imagery declarations")
    tiled = _value(access, "DATA_FILE_TILES", required=False)
    _require(tiled in (None, "true", "false"), "Invalid DIMAP tile flag")
    if version == "2.0":
        _require(tiled is not None, "Missing DIMAP2 tile flag")
    tile_set = _node(dims, "Tile_Set", required=False)
    if tiled == "true":
        _require(tile_set is not None, "Missing DIMAP tile layout")
        total = _integer(_value(tile_set, "NTILES"))
        regular = _node(tile_set, "Regular_Tiling")
        size = _node(regular, "NTILES_SIZE")
        count = _node(regular, "NTILES_COUNT")
        tile_rows, tile_cols = _integer(size.get("nrows")), _integer(size.get("ncols"))
        nr, nc = _integer(count.get("ntiles_R")), _integer(count.get("ntiles_C"))
        _require(total == len(entries) == nr * nc, "Incomplete DIMAP tile grid")
        _require(nr == (rows + tile_rows - 1) // tile_rows and
                 nc == (cols + tile_cols - 1) // tile_cols, "Inconsistent DIMAP tile dimensions")
        _require(all(_value(regular, n) == "0" for n in ("OVERLAP_ROW", "OVERLAP_COL")),
                 "Overlapping DIMAP tiles are unsupported")
    else:
        _require(len(entries) == 1 and tile_set is None, "Unsupported/ambiguous DIMAP tile layout")
        tile_rows, tile_cols, nr, nc = rows, cols, 1, 1
    seen_paths, positions = set(), set()
    for entry in entries:
        declaration = _node(entry, "DATA_FILE_PATH")
        image = package.reference(path.parent, declaration.get("href"))
        _require(image.suffix.lower() in allowed[fmt], "DIMAP file extension/encoding disagreement")
        _require(image not in seen_paths, "Duplicate DIMAP image declaration")
        seen_paths.add(image)
        r = _integer(entry.get("tile_R", "1"))
        c = _integer(entry.get("tile_C", "1"))
        _require(1 <= r <= nr and 1 <= c <= nc and (r, c) not in positions,
                 "Invalid/duplicate DIMAP tile position")
        positions.add((r, c))
        package.asset(image, ["data"])
        asset = next(package.assets[k] for k, v in package.paths.items()
                     if v == image.relative_to(package.root).as_posix())
        shape = [min(tile_rows, rows - (r - 1) * tile_rows),
                 min(tile_cols, cols - (c - 1) * tile_cols), bands]
        _require(asset["product:raster_size"] == shape, "DIMAP dimensions disagree with raster header")
    return seen_paths


def _components(package, root, path, imagery, profile, version):
    from products import _require, _tag
    visited, pending, rpc_paths = set(), [(root, path)], set()
    while pending:
        document, document_path = pending.pop()
        if document_path in visited:
            continue
        visited.add(document_path)
        _require(len(visited) <= 128, "DIMAP component graph exceeds limit")
        for node in document.iter():
            tag = _tag(node)
            if not tag.endswith("_PATH"):
                continue
            target = package.reference(document_path.parent, node.get("href"))
            if target in imagery:
                continue
            _require(target != path, "DIMAP component cycle to product document")
            roles = ["metadata"]
            if tag in ("DATASET_QL_PATH", "DATASET_TN_PATH", "QUICKLOOK_PATH", "THUMBNAIL_PATH"):
                roles = ["thumbnail"]
            elif tag == "DATA_FILE_PATH":
                _require(False, "Additional imagery in DIMAP auxiliary document is unsupported")
            if target.suffix.lower() in (".xml", ".dim", ".gml"):
                child = package.xml(target)
                sub = _value(child, "Metadata_Identification/METADATA_SUBPROFILE", required=False)
                if sub == "PRODUCT":
                    _require(False, "DIMAP bundles/multiple products require separate items")
                if sub == "RPC":
                    _require(_value(child, "Metadata_Identification/METADATA_PROFILE") == profile,
                             "RPC profile disagrees with product")
                    _validate_rpc(child)
                    roles = ["metadata", "rpc"]
                    rpc_paths.add(target)
                pending.append((child, target))
            # Auxiliary masks/quicklooks must not enlarge the scene envelope or
            # make otherwise located imagery depend on an unrelated mask's CRS.
            box_count, unlocated_count = len(package.boxes), len(package.unlocated)
            package.asset(target, roles)
            del package.boxes[box_count:]
            del package.unlocated[unlocated_count:]
            key = next(k for k, v in package.paths.items()
                       if v == target.relative_to(package.root).as_posix())
            if target.suffix.lower() in (".jpg", ".jpeg"):
                package.assets[key]["type"] = "image/jpeg"
            if target.suffix.lower() == ".dim":
                package.assets[key]["type"] = "application/xml"
    if version == "2.0":
        models = _nodes(root, "Geoposition/Geoposition_Models/Rational_Function_Model/Component/COMPONENT_PATH")
        _require(len(models) == 1, "Primary DIMAP2 requires one declared RPC model")
        rpc = package.reference(path.parent, models[0].get("href"))
        _require(rpc in rpc_paths, "Declared RPC component is not a DIMAP RPC document")


def _validate_rpc(root):
    from products import _number, _require, _tag
    _require(_tag(root) in ("Dimap_Document", "PHR_DIMAP_Document"), "Invalid DIMAP RPC root")
    fmt = _node(root, "Metadata_Identification/METADATA_FORMAT")
    _require((fmt.text or "").strip() == "DIMAP" and fmt.get("version") == "2.0",
             "Unsupported DIMAP RPC format/version")
    model = _node(root, "Rational_Function_Model/Global_RFM")
    inverse = _node(model, "Inverse_Model")
    for kind in ("SAMP_NUM", "SAMP_DEN", "LINE_NUM", "LINE_DEN"):
        coefficients = [_number(_value(inverse, f"{kind}_COEFF_{i}")) for i in range(1, 21)]
        if kind.endswith("DEN"):
            _require(any(coefficients), "DIMAP RPC denominator is identically zero")
    validity = _node(model, "RFM_Validity")
    for dimension in ("LONG", "LAT", "HEIGHT", "SAMP", "LINE"):
        scale = _number(_value(validity, f"{dimension}_SCALE"))
        _require(scale > 0, "DIMAP RPC normalization scale must be positive")
        offset = _number(_value(validity, f"{dimension}_OFF"))
        if dimension in ("LONG", "LAT"):
            bound = 180 if dimension == "LONG" else 90
            _require(abs(offset) <= bound, "Invalid DIMAP RPC geographic offset")


def read_dimap(package, metadata_path):
    """Read a single native product using the existing products.Package contract."""
    from products import _require, _tag
    path = Path(metadata_path).absolute()
    markers = [p for p in package.files.values() if is_dimap_metadata(p)]
    _require(not markers or markers == [path],
             "Ambiguous DIMAP package: select one product directory, not a bundle")
    root = package.xml(path)
    _require(_tag(root) in ("Dimap_Document", "PHR_DIMAP_Document"), "Not a native DIMAP document")
    old, new = _node(root, "Metadata_Id", False), _node(root, "Metadata_Identification", False)
    _require((old is None) != (new is None), "Missing/ambiguous DIMAP identification")
    identification = old if old is not None else new
    fmt = _node(identification, "METADATA_FORMAT")
    _require((fmt.text or "").strip() == "DIMAP", "Unsupported metadata format")
    version = fmt.get("version")
    profile = _value(identification, "METADATA_PROFILE")
    _require((version == "1.1" and old is not None and profile == "SPOTSCENE_1A") or
             (version == "2.0" and new is not None and profile in PROFILES[1:]),
             f"Unsupported DIMAP version/profile: {version}/{profile}")
    identity, properties, sensor, bands = _native_identity(root, version, profile)
    envelope = _envelope(root, version)
    imagery = _imagery(package, root, path, version, bands)
    _components(package, root, path, imagery, profile, version)
    package.asset(path, ["metadata"])
    key = next(k for k, v in package.paths.items()
               if v == path.relative_to(package.root).as_posix())
    package.assets[key]["type"] = "application/xml"
    package.warnings.append(
        "Native DIMAP metadata ingestion only: no orthorectification, RPC evaluation, "
        "calibration, pansharpening or pixel validation was performed.")
    product_type = f"DIMAP{version[0]}-{profile}-{properties['product:spectral_processing']}"
    result = package.result(identity, properties, product_type, sensor,
                            fallback_boxes=[envelope] if envelope else None)
    result["facts"].update({
        "reader": "native-dimap", "metadataProfile": profile,
        "identityMethod": "sha256-native-product-source-job-profile-time",
        "completeness": "declared imagery, tile grid and local metadata components present",
        "validation": "native metadata constraints and raster headers; RPC math and pixels not validated",
        "vendorValidated": False,
        "stageSuffixes": sorted(set(result["facts"]["stageSuffixes"]) |
                                {".dim", ".jpg", ".jpeg"}),
    })
    return result
