"""Native DigitalGlobe ISD XML scene reader, without ArcPy or pixel processing.

Evidence: DigitalGlobe/dgsamples, commit
eb8867ab6054f828c32fc074ded7d399ad7ec146, wv2_longmont_1k and
wv3_longmont_1k (vendor-maintained public image chips, NOT complete deliveries):
https://github.com/DigitalGlobe/dgsamples/tree/eb8867ab6054f828c32fc074ded7d399ad7ec146/dgsamples
Product context:
https://csda-maxar-pdfs.s3.amazonaws.com/digitalglobe-core-imagery-products-guide.pdf

Only single-tile WV02/WV03 Standard2A/LV2A/Standard GeoTIFF, P or eight-band
Multi, non-pansharpened XML deliveries are accepted. QuickBird, GeoEye,
WorldView-1/4/Legion, SWIR, Basic/Ortho, NITF, tiled mosaics, and IMD-only
deliveries remain unsupported. The XML must explicitly declare imagery via
TIL/TILE/FILENAME. No identity or imagery reference is inferred from filenames.
Embedded RPC and radiometry remain in the original XML; neither is applied.

Integration: dispatch XML with root local-name 'isd' to read_maxar, after
rejecting multiple scene roots across the whole package. Retain .imd/.rpb/.til
sidecars during staging, in addition to XML/TIFF. Imports are deliberately lazy.
"""

import datetime as dt
from pathlib import Path
import re


def _children(node, name):
    from products import _tag
    return [child for child in node if _tag(child) == name]


def _child(node, name, required=True):
    from products import _require
    nodes = _children(node, name)
    _require(len(nodes) <= 1, f"Ambiguous Maxar {name} declarations")
    _require(not required or nodes, f"Missing required Maxar {name}")
    return nodes[0] if nodes else None


def _value(node, name, required=True):
    from products import _require
    child = _child(node, name, required)
    if child is None:
        return None
    text = (child.text or "").strip()
    _require(not len(child) and text, f"Invalid Maxar {name} declaration")
    return text


def _time(value):
    from products import _require, _timestamp
    _require(bool(re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})",
        value)), "Invalid Maxar acquisition timestamp")
    return _timestamp(value)


def _integer(node, name, minimum=1):
    from products import _require
    value = _value(node, name)
    _require(bool(re.fullmatch(r"\d+", value)) and int(value) >= minimum,
             f"Invalid Maxar {name}")
    return int(value)


def _extent(node):
    from products import _number, _bbox, _require
    lons = [_number(_value(node, corner + "LON")) for corner in ("UL", "UR", "LR", "LL")]
    lats = [_number(_value(node, corner + "LAT")) for corner in ("UL", "UR", "LR", "LL")]
    _require(all(-180 <= n <= 180 for n in lons) and all(-90 <= n <= 90 for n in lats),
             "Invalid Maxar geographic corner")
    return _bbox([min(lons), min(lats), max(lons), max(lats)])


def read_maxar(package, metadata_path):
    """Return the Package result contract for one explicitly declared ISD scene."""
    from products import EO, _require, _tag, _number, _cloud

    metadata = Path(metadata_path)
    root = package.xml(metadata)
    _require(_tag(root) == "isd", "Unsupported Maxar XML root (expected isd)")
    _require(sum(_tag(node) == "isd" for node in root.iter()) == 1,
             "Ambiguous nested Maxar scene roots")
    imd = _child(root, "IMD")
    til = _child(root, "TIL")
    image = _child(imd, "IMAGE")
    sat = _value(image, "SATID")
    _require(sat in ("WV02", "WV03"), "Unsupported Maxar SATID")
    level = _value(imd, "PRODUCTLEVEL")
    kind = _value(imd, "PRODUCTTYPE")
    descriptor = _value(imd, "IMAGEDESCRIPTOR")
    _require((level, kind, descriptor) == ("LV2A", "Standard", "Standard2A"),
             "Unsupported Maxar product variant")
    _require(_value(imd, "PANSHARPENALGORITHM") == "None",
             "Pansharpened Maxar products are not supported")
    _require(_value(imd, "OUTPUTFORMAT") == "GeoTIFF",
             "Only declared Maxar GeoTIFF imagery is supported")
    band_id = _value(imd, "BANDID")
    _require(band_id in ("P", "Multi"), "Unsupported Maxar band product")
    _require(_value(til, "BANDID") == band_id, "Conflicting Maxar TIL BANDID")
    expected = ("P",) if band_id == "P" else ("C", "B", "G", "Y", "R", "RE", "N", "N2")
    band_nodes = [node for node in imd if _tag(node).startswith("BAND_")]
    band_names = [_tag(node)[5:] for node in band_nodes]
    _require(len(band_names) == len(expected) and set(band_names) == set(expected),
             "Incomplete or unsupported Maxar band declarations")
    boxes = [_extent(node) for node in band_nodes]
    rows, cols = _integer(imd, "NUMROWS"), _integer(imd, "NUMCOLUMNS")
    order_id = _value(imd, "PRODUCTORDERID")
    catalog_id = _value(imd, "PRODUCTCATALOGID")
    source_id = _value(image, "CATID")
    for identity in (order_id, catalog_id, source_id):
        _require(bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,100}", identity)),
                 "Unsafe Maxar declared identity")
    start = end = _time(_value(image, "FIRSTLINETIME"))
    mapped = _child(imd, "MAP_PROJECTED_PRODUCT")
    _require(_value(mapped, "DATUMNAME") == "WE",
             "Unsupported Maxar geographic datum")
    start = _time(_value(mapped, "EARLIESTACQTIME"))
    end = _time(_value(mapped, "LATESTACQTIME"))
    _require(dt.datetime.fromisoformat(start.replace("Z", "+00:00")) <=
             dt.datetime.fromisoformat(end.replace("Z", "+00:00")),
             "Reversed Maxar acquisition interval")
    properties = {
        "datetime": start, "platform": "worldview-" + sat[-1],
        "maxar:sat_id": sat, "maxar:product_order_id": order_id,
        "maxar:product_catalog_id": catalog_id, "maxar:catalog_id": source_id,
        "maxar:product_level": level, "maxar:image_descriptor": descriptor,
        "maxar:band_id": band_id, "maxar:first_line_time": _time(_value(image, "FIRSTLINETIME")),
    }
    if start != end:
        properties.update(datetime=None, start_datetime=start, end_datetime=end)
    cloud = _value(image, "CLOUDCOVER", False)
    if cloud is not None:
        fraction = _number(cloud)
        if 0 <= fraction <= 1:
            _cloud(package, properties, 100 * fraction)
        else:
            package.warnings.append("Unknown/out-of-range Maxar cloud fraction omitted.")

    tiles = _children(til, "TILE")
    _require(_integer(til, "NUMTILES") == 1 and len(tiles) == 1,
             "Only single-tile Maxar deliveries are supported")
    tile = tiles[0]
    _require(_value(til, "TILEUNITS") == "Pixels", "Unsupported Maxar tile units")
    _require(_integer(til, "TILESIZEX") == cols and _integer(til, "TILESIZEY") == rows,
             "Conflicting Maxar tile dimensions")
    _require(_integer(til, "TILEOVERLAP", 0) == 0, "Unsupported Maxar tile overlap")
    for corner, (col, row) in {
        "UL": (0, 0), "UR": (cols - 1, 0),
        "LR": (cols - 1, rows - 1), "LL": (0, rows - 1),
    }.items():
        _require(_integer(tile, corner + "COLOFFSET", 0) == col and
                 _integer(tile, corner + "ROWOFFSET", 0) == row,
                 "Conflicting Maxar tile offsets")
    boxes.append(_extent(tile))
    raster = package.reference(metadata.parent, _value(tile, "FILENAME"))
    _require(raster.suffix.lower() in (".tif", ".tiff"), "Unsupported Maxar image filename")
    package.asset(raster, ["data"])
    key = next(key for key, path in package.paths.items()
               if path == raster.relative_to(package.root).as_posix())
    asset = package.assets[key]
    _require(asset.get("product:raster_size") == [rows, cols, len(expected)],
             "Maxar image header disagrees with declared size/bands")
    # Names come from explicit BAND_* declarations; no wavelengths are inferred.
    asset["eo:bands"] = [{"name": name} for name in expected]
    package.extensions.add(EO)
    rpc = _child(root, "RPB", False)
    if rpc is not None:
        _require(_value(rpc, "SATID") == sat and _value(rpc, "BANDID") == band_id,
                 "Conflicting embedded Maxar RPC identity")
        _require(_value(rpc, "SPECID") == "RPC00B", "Unsupported embedded Maxar RPC type")
    package.asset(metadata, ["metadata", "rpc"] if rpc is not None else ["metadata"])

    # Additional explicitly named local components must never disappear silently.
    for node in root.iter():
        tag = _tag(node).upper()
        if "FILENAME" not in tag and "FILE_NAME" not in tag:
            continue
        _require(not len(node), "Unsupported Maxar component reference structure")
        component = package.reference(metadata.parent, (node.text or "").strip())
        if component == raster:
            continue
        if component.suffix.lower() == ".xml":
            other = package.xml(component)
            _require(_tag(other) != "isd", "Ambiguous referenced Maxar scene root")
        quality = any(word in tag for word in ("QUALITY", "MASK", "QA"))
        roles = ["data", "quality"] if quality else (
            ["data"] if component.suffix.lower() in (".tif", ".tiff") else ["metadata"])
        if component.suffix.lower() == ".rpb":
            roles = ["metadata", "rpc"]
        package.asset(component, roles)

    # Same-stem ISD serializations are documented companions, not inferred imagery.
    for component in package.files.values():
        if (component.parent == metadata.parent and component.stem == metadata.stem and
                component.suffix.lower() in (".imd", ".rpb", ".til")):
            package.asset(component, ["metadata", "rpc"] if component.suffix.lower() == ".rpb"
                          else ["metadata"])
    package.warnings.append(
        "Native Maxar metadata/header ingestion only; RPC, calibration and rectification "
        "are not applied. Companion IMD/TIL/RPB serializations are retained, not interpreted.")
    result = package.result(
        f"{order_id}-{catalog_id}-{band_id}", properties,
        f"Maxar ISD XML {sat} {descriptor} {band_id}", "WorldView-" + sat[-1], boxes)
    result["facts"]["nativeReader"] = "digitalglobe-isd-xml"
    result["facts"]["completeness"] = "declared single-tile imagery, bands and local references present"
    result["facts"]["validation"] = (
        "native XML declarations and raster headers; RPC coefficients, sidecar equivalence, "
        "pixels and checksums not validated")
    return result
