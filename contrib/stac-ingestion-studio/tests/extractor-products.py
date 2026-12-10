"""Offline native tests; synthetic packages are NOT real vendor validation.

Run inside the existing extractor image, with /app/products.py and /samples
mounted read-only, and a disposable container working directory (not /tmp).
Public sample tests skip explicitly when /samples artifacts are unavailable.
"""

import importlib.util
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET

import numpy as np
import rasterio
from rasterio.transform import from_origin


MODULE = Path(os.environ.get("PRODUCT_MODULE", "/app/products.py"))
sys.path.insert(0, str(MODULE.parent))
spec = importlib.util.spec_from_file_location("products", MODULE)
products = importlib.util.module_from_spec(spec)
sys.modules["products"] = products
spec.loader.exec_module(products)
SAMPLES = Path(os.environ.get("PRODUCT_SAMPLES", "/samples"))
WORK = Path.cwd() / "product-test-work"


def raster(path, resolution=10, georeferenced=True):
    path.parent.mkdir(parents=True, exist_ok=True)
    options = dict(driver="JP2OpenJPEG" if path.suffix == ".jp2" else "GTiff",
                   width=16, height=16, count=1, dtype="uint16")
    if path.suffix == ".jp2":
        options["RESOLUTIONS"] = 1
    if georeferenced:
        options.update(crs="EPSG:32631", transform=from_origin(500000, 5800000,
                                                            resolution, resolution))
    with rasterio.open(path, "w", **options) as output:
        output.write(np.ones((1, 16, 16), dtype="uint16"))


def tile_xml():
    return """<Tile><HORIZONTAL_CS_CODE>EPSG:32631</HORIZONTAL_CS_CODE>
    <Size resolution="10"><NROWS>16</NROWS><NCOLS>16</NCOLS></Size>
    <Geoposition resolution="10"><ULX>500000</ULX><ULY>5800000</ULY>
    <XDIM>10</XDIM><YDIM>-10</YDIM></Geoposition></Tile>"""


def sentinel(folder, level="Level-1C", georeferenced=True):
    folder.mkdir(parents=True)
    suffix = "1C" if level == "Level-1C" else "2A"
    bands = [f"B{i:02d}" for i in range(1, 13)] + ["B8A"]
    if suffix == "2A":
        bands.remove("B10")
    refs = []
    for band in bands + (["SCL", "AOT", "WVP", "TCI"] if suffix == "2A" else []):
        resolution = 60 if band == "B01" else 20 if band in ("B05", "SCL") else 10
        ref = f"GRANULE/L{suffix}_T31UFS/IMG_DATA/T31UFS_{band}"
        if suffix == "2A":
            ref = f"GRANULE/L{suffix}_T31UFS/IMG_DATA/R{resolution}m/T31UFS_{band}_{resolution}m"
        raster(folder / (ref + ".jp2"), resolution, georeferenced)
        refs.append(ref)
    tile = folder / f"GRANULE/L{suffix}_T31UFS/MTD_TL.xml"
    tile.write_text(tile_xml())
    metadata = folder / f"MTD_MSIL{suffix}.xml"
    metadata.write_text(f"""<Product>
    <PRODUCT_URI>S2A_MSIL{suffix}_20240101T000000_N0500_R001_T31UFS_20240101T010000.SAFE</PRODUCT_URI>
    <PROCESSING_LEVEL>{level}</PROCESSING_LEVEL><SPACECRAFT_NAME>Sentinel-2A</SPACECRAFT_NAME>
    <PRODUCT_START_TIME>2024-01-01T00:00:00Z</PRODUCT_START_TIME>
    <PRODUCT_STOP_TIME>2024-01-01T00:00:00Z</PRODUCT_STOP_TIME>
    <Cloud_Coverage_Assessment>0</Cloud_Coverage_Assessment>
    <Granule>{''.join('<IMAGE_FILE>'+v+'</IMAGE_FILE>' for v in refs)}</Granule></Product>""")
    files = [p.relative_to(folder).as_posix() for p in folder.rglob("*") if p.is_file()]
    (folder / "manifest.safe").write_text("<Manifest>" + "".join(
        f'<fileLocation href="./{f}"/>' for f in files) + "</Manifest>")
    return metadata


def landsat(folder, level="L1TP", georeferenced=True, platform="LANDSAT_8"):
    folder.mkdir(parents=True)
    instrument = "OLI_TIRS" if platform in ("LANDSAT_8", "LANDSAT_9") else "ETM" if platform == "LANDSAT_7" else "TM"
    prefix = "LC" if instrument == "OLI_TIRS" else "LE" if instrument == "ETM" else "LT"
    identity = f"{prefix}0{platform[-1]}_{level}_005009_20240101_20240102_02_T1"
    contents = dict(PROCESSING_LEVEL=level, COLLECTION_NUMBER="02", LANDSAT_PRODUCT_ID=identity)
    if instrument == "OLI_TIRS":
        bands = [str(i) for i in range(1, 12 if level.startswith("L1") else 8)]
    else:
        bands = ["1", "2", "3", "4", "5", "7"]
        if level.startswith("L1"):
            bands += ["6_VCID_1", "6_VCID_2", "8"] if instrument == "ETM" else ["6"]
    for i in bands:
        contents[f"FILE_NAME_BAND_{i}"] = f"{identity}_B{i}.TIF"
    for key in ("L1_PIXEL", "L1_RADIOMETRIC_SATURATION"):
        contents[f"FILE_NAME_QUALITY_{key}"] = f"{identity}_{key}.TIF"
    if level.startswith("L2"):
        if instrument == "OLI_TIRS":
            contents["FILE_NAME_QUALITY_L2_AEROSOL"] = identity + "_QA_AEROSOL.TIF"
        else:
            contents["FILE_NAME_ATMOSPHERIC_OPACITY"] = identity + "_SR_ATMOS_OPACITY.TIF"
            contents["FILE_NAME_QUALITY_L2_SURFACE_REFLECTANCE_CLOUD"] = identity + "_SR_CLOUD_QA.TIF"
    if level == "L2SP":
        band = "10" if instrument == "OLI_TIRS" else "6"
        contents["FILE_NAME_BAND_ST_B" + band] = identity + "_ST_B" + band + ".TIF"
        for field in ("THERMAL_RADIANCE", "UPWELL_RADIANCE", "DOWNWELL_RADIANCE",
                      "ATMOSPHERIC_TRANSMITTANCE", "EMISSIVITY", "EMISSIVITY_STDEV",
                      "CLOUD_DISTANCE", "QUALITY_L2_SURFACE_TEMPERATURE"):
            contents["FILE_NAME_" + field] = identity + "_" + field + ".TIF"
    for value in list(contents.values()):
        if value.endswith(".TIF"):
            raster(folder / value, 15 if value.endswith("_B8.TIF") else 30, georeferenced)
    image = dict(SPACECRAFT_ID=platform, SENSOR_ID=instrument, DATE_ACQUIRED="2024-01-01",
                 SCENE_CENTER_TIME="00:00:00.1234567Z", CLOUD_COVER="0")
    projection = {}
    for corner, (lon, lat) in {"UL": (3, 53), "UR": (4, 53), "LL": (3, 52), "LR": (4, 52)}.items():
        projection[f"CORNER_{corner}_LAT_PRODUCT"] = lat
        projection[f"CORNER_{corner}_LON_PRODUCT"] = lon
    data = {"LANDSAT_METADATA_FILE": dict(PRODUCT_CONTENTS=contents, IMAGE_ATTRIBUTES=image,
                                         PROJECTION_ATTRIBUTES=projection)}
    metadata = folder / (identity + "_MTL.json")
    metadata.write_text(json.dumps(data))
    return metadata


def mtl_serialization(metadata, suffix):
    raw = json.loads(metadata.read_text())
    if suffix == ".xml":
        def append(parent, values):
            for key, value in values.items():
                child = ET.SubElement(parent, key)
                if isinstance(value, dict):
                    append(child, value)
                else:
                    child.text = str(value)
        root = ET.Element("LANDSAT_METADATA_FILE")
        append(root, raw["LANDSAT_METADATA_FILE"])
        content = ET.tostring(root, encoding="unicode")
    else:
        def group(values):
            lines = []
            for key, value in values.items():
                if isinstance(value, dict):
                    lines += ["GROUP = " + key, *group(value), "END_GROUP = " + key]
                else:
                    lines.append(key + ' = "' + str(value) + '"')
            return lines
        content = "\n".join([*group(raw), "END"])
    destination = metadata.with_suffix(suffix)
    destination.write_text(content)
    return destination


class PackageTests(unittest.TestCase):
    def setUp(self):
        self.folder = WORK / self._testMethodName
        if self.folder.exists():
            shutil.rmtree(self.folder)

    def tearDown(self):
        if self.folder.exists():
            shutil.rmtree(self.folder)

    def mutate_mtl(self, function, **kwargs):
        path = landsat(self.folder, **kwargs)
        data = json.loads(path.read_text())
        function(data["LANDSAT_METADATA_FILE"])
        path.write_text(json.dumps(data))
        return path

    def assert_item(self, result):
        item = result["item"]
        self.assertEqual(item["type"], "Feature")
        self.assertEqual(item["stac_version"], "1.0.0")
        self.assertEqual(len(item["bbox"]), 4)
        self.assertTrue(item["properties"]["datetime"] or item["properties"]["start_datetime"])
        self.assertEqual(item["geometry"]["coordinates"][0][0], item["bbox"][:2])
        self.assertFalse(result["facts"]["processingPerformed"])
        for key, asset in item["assets"].items():
            self.assertFalse(asset["href"].startswith("/"))
            self.assertNotIn("..", asset["href"])
            self.assertTrue((self.folder / result["facts"]["assetPaths"][key]).is_file())
        json.dumps(result, allow_nan=False)

    def test_sentinel_l1c_groups_13_bands(self):
        sentinel(self.folder)
        result = products.read_package(self.folder)
        self.assert_item(result)
        bands = [a for a in result["item"]["assets"].values() if "eo:bands" in a]
        self.assertEqual(len(bands), 13)
        self.assertEqual({a["gsd"] for a in bands}, {10, 20, 60})
        self.assertEqual(result["item"]["properties"]["eo:cloud_cover"], 0)
        self.assertIn("not a measured", result["warnings"][-1])

    def test_sentinel_l2a_qa_and_multiresolution(self):
        sentinel(self.folder, "Level-2A")
        result = products.read_package(self.folder)
        self.assert_item(result)
        assets = result["item"]["assets"].values()
        self.assertEqual(sum("eo:bands" in a for a in assets), 12)
        self.assertEqual(sum("quality" in a["roles"] for a in assets), 3)
        self.assertEqual(sum("visual" in a["roles"] for a in assets), 1)

    def test_all_supported_landsat_levels(self):
        for level in ("L1TP", "L1GT", "L1GS", "L2SP", "L2SR"):
            with self.subTest(level=level):
                if self.folder.exists():
                    shutil.rmtree(self.folder)
                landsat(self.folder, level)
                result = products.read_package(self.folder)
                self.assert_item(result)
                self.assertIn(level, result["productType"])

    def test_landsat9(self):
        landsat(self.folder, "L2SP", platform="LANDSAT_9")
        self.assertEqual(products.read_package(self.folder)["item"]["properties"]["platform"], "landsat-9")

    def test_native_time_precision_and_offsets_are_preserved(self):
        self.assertEqual(products._timestamp("2024-01-01T00:00:00.123456789Z"),
                         "2024-01-01T00:00:00.123456789Z")
        self.assertEqual(products._timestamp("2024-01-01T00:00:00.1234567+01:00"),
                         "2023-12-31T23:00:00.1234567Z")
        for value in ("2024-01-01T01:00:00", "2024-02-31T00:00:00Z", "2024-01-01T00:00:00.1234567890Z"):
            with self.assertRaises(products.PackageError):
                products._timestamp(value)
    def test_collection2_tm_etm_all_supported_levels_and_serializations(self):
        for platform in ("LANDSAT_4", "LANDSAT_5", "LANDSAT_7"):
            for level in ("L1TP", "L1GT", "L1GS", "L2SP", "L2SR"):
                for suffix in (".json", ".xml", ".txt"):
                    with self.subTest(platform=platform, level=level, suffix=suffix):
                        if self.folder.exists():
                            shutil.rmtree(self.folder)
                        metadata = landsat(self.folder, level, platform=platform)
                        if suffix != ".json":
                            mtl_serialization(metadata, suffix)
                            metadata.unlink()
                        result = products.read_package(self.folder)
                        self.assert_item(result)
                        self.assertEqual(result["item"]["properties"]["platform"], platform.lower().replace("_", "-"))
                        names = {band["name"] for asset in result["item"]["assets"].values()
                                 for band in asset.get("eo:bands", [])}
                        if platform == "LANDSAT_7" and level.startswith("L1"):
                            self.assertTrue({"6_VCID_1", "6_VCID_2", "8"} <= names)
                        if level == "L2SP":
                            self.assertIn("ST_B6", names)

    def test_consistent_metadata_alternatives_form_one_scene(self):
        metadata = landsat(self.folder, "L2SP")
        mtl_serialization(metadata, ".xml")
        mtl_serialization(metadata, ".txt")
        result = products.read_package(self.folder)
        self.assert_item(result)
        self.assertEqual(sum("metadata" in asset["roles"] for asset in result["item"]["assets"].values()), 3)

    def test_native_dispatch_rejects_mixed_vendor_scenes(self):
        helper = runpy.run_path(str(Path(__file__).with_name("extractor-maxar.py")),
                                run_name="maxar_fixture")
        self.folder.parent.mkdir(parents=True, exist_ok=True)
        helper["fixture"](self.folder, sat="WV02", band="Multi")
        landsat(self.folder / "landsat")
        with self.assertRaisesRegex(products.PackageError, "ambiguous"):
            products.read_package(self.folder)

    def test_native_xml_candidate_does_not_make_an_unknown_vendor_supported(self):
        self.folder.mkdir(parents=True)
        (self.folder / "vendor.xml").write_text("<Vendor><Sensor>Unknown</Sensor></Vendor>")
        raster(self.folder / "image.tif")
        with self.assertRaisesRegex(products.PackageError, "unsupported"):
            products.read_package(self.folder)

    def test_conflicting_serializations_fail(self):
        metadata = landsat(self.folder)
        alternative = mtl_serialization(metadata, ".xml")
        alternative.write_text(alternative.read_text().replace("LANDSAT_8", "LANDSAT_9"))
        with self.assertRaisesRegex(products.PackageError, "Conflicting alternative"):
            products.read_package(self.folder)

    def test_invalid_mtl_group_syntax_duplicate_fields_and_xml_entities(self):
        for change in (
            lambda value: value.replace("END_GROUP = IMAGE_ATTRIBUTES", "END_GROUP = WRONG"),
            lambda value: value.replace("END\n", ""),
            lambda value: value + "\nEXTRA = 1",
            lambda value: value.replace('CLOUD_COVER = "0"', 'CLOUD_COVER = "0"\nCLOUD_COVER = "1"'),
        ):
            with self.subTest(change=change):
                if self.folder.exists():
                    shutil.rmtree(self.folder)
                metadata = landsat(self.folder)
                alternate = mtl_serialization(metadata, ".txt")
                metadata.unlink()
                alternate.write_text(change(alternate.read_text() + "\n"))
                with self.assertRaises(products.PackageError):
                    products.read_package(self.folder)
        shutil.rmtree(self.folder)
        metadata = landsat(self.folder)
        alternate = mtl_serialization(metadata, ".xml")
        metadata.unlink()
        alternate.write_text('<!DOCTYPE root [<!ENTITY x SYSTEM "file:///etc/passwd">]>' + alternate.read_text())
        with self.assertRaisesRegex(products.PackageError, "DOCTYPE"):
            products.read_package(self.folder)

    def test_missing_manifest(self):
        sentinel(self.folder)
        (self.folder / "manifest.safe").unlink()
        with self.assertRaisesRegex(products.PackageError, "Missing required"):
            products.read_package(self.folder)

    def test_missing_declared_band(self):
        sentinel(self.folder)
        next(self.folder.rglob("*_B02.jp2")).unlink()
        with self.assertRaisesRegex(products.PackageError, "Missing required"):
            products.read_package(self.folder)

    def test_missing_required_band_declaration(self):
        self.mutate_mtl(lambda data: data["PRODUCT_CONTENTS"].pop("FILE_NAME_BAND_2"))
        with self.assertRaisesRegex(products.PackageError, "Incomplete Landsat"):
            products.read_package(self.folder)

    def test_missing_qa(self):
        landsat(self.folder)
        next(self.folder.glob("*_L1_PIXEL.TIF")).unlink()
        with self.assertRaisesRegex(products.PackageError, "Missing required"):
            products.read_package(self.folder)

    def test_missing_l2sp_ancillary_declaration(self):
        self.mutate_mtl(lambda data: data["PRODUCT_CONTENTS"].pop("FILE_NAME_EMISSIVITY"),
                        level="L2SP")
        with self.assertRaisesRegex(products.PackageError, "Incomplete Landsat"):
            products.read_package(self.folder)

    def test_optional_metadata_reference_cannot_escape(self):
        self.mutate_mtl(lambda data: data["PRODUCT_CONTENTS"].update(
            FILE_NAME_METADATA_XML="../missing.xml"))
        with self.assertRaisesRegex(products.PackageError, "Unsafe"):
            products.read_package(self.folder)

    def test_sentinel_manifest_missing_image_declaration(self):
        sentinel(self.folder)
        path = self.folder / "manifest.safe"
        root = ET.fromstring(path.read_text())
        root.remove(next(n for n in root if n.get("href", "").endswith("_B02.jp2")))
        path.write_text(ET.tostring(root, encoding="unicode"))
        with self.assertRaisesRegex(products.PackageError, "absent from SAFE manifest"):
            products.read_package(self.folder)

    def test_sentinel_identity_conflict(self):
        path = sentinel(self.folder)
        path.write_text(path.read_text().replace("S2A_MSIL1C", "S2B_MSIL1C"))
        with self.assertRaisesRegex(products.PackageError, "Conflicting Sentinel"):
            products.read_package(self.folder)

    def test_missing_time(self):
        self.mutate_mtl(lambda data: data["IMAGE_ATTRIBUTES"].pop("DATE_ACQUIRED"))
        with self.assertRaisesRegex(products.PackageError, "acquisition"):
            products.read_package(self.folder)

    def test_timezone_required(self):
        self.mutate_mtl(lambda data: data["IMAGE_ATTRIBUTES"].update(SCENE_CENTER_TIME="12:30:00"))
        with self.assertRaises(products.PackageError):
            products.read_package(self.folder)

    def test_missing_geo_rejected(self):
        self.mutate_mtl(lambda data: data.pop("PROJECTION_ATTRIBUTES"), georeferenced=False)
        with self.assertRaisesRegex(products.PackageError, "georeferencing"):
            products.read_package(self.folder)

    def test_scene_metadata_fallback(self):
        landsat(self.folder, georeferenced=False)
        result = products.read_package(self.folder)
        self.assertEqual(result["item"]["bbox"], [3, 52, 4, 53])
        self.assertEqual(result["facts"]["geometryMethod"], "authoritative-metadata-envelope")
        self.assertTrue(all("proj:epsg" not in a for a in result["item"]["assets"].values()))

    def test_tile_metadata_fallback(self):
        sentinel(self.folder, georeferenced=False)
        result = products.read_package(self.folder)
        self.assertEqual(result["facts"]["geometryMethod"], "authoritative-metadata-envelope")

    def test_cloud_unknown_not_invented(self):
        self.mutate_mtl(lambda data: data["IMAGE_ATTRIBUTES"].update(CLOUD_COVER="-1"))
        result = products.read_package(self.folder)
        self.assertNotIn("eo:cloud_cover", result["item"]["properties"])
        self.assertTrue(any("cloud cover omitted" in w for w in result["warnings"]))

    def test_unrecognized_sensor_rejected(self):
        self.mutate_mtl(lambda data: data["IMAGE_ATTRIBUTES"].update(SPACECRAFT_ID="LANDSAT_7"))
        with self.assertRaisesRegex(products.PackageError, "Unsupported Landsat spacecraft/sensor"):
            products.read_package(self.folder)

    def test_identity_conflict(self):
        self.mutate_mtl(lambda data: data["PRODUCT_CONTENTS"].update(PROCESSING_LEVEL="L2SP"))
        with self.assertRaisesRegex(products.PackageError, "Conflicting"):
            products.read_package(self.folder)

    def test_ambiguous_two_products(self):
        sentinel(self.folder)
        landsat(self.folder / "another")
        with self.assertRaisesRegex(products.PackageError, "exactly one"):
            products.read_package(self.folder)

    def test_unsupported_directory(self):
        self.folder.mkdir(parents=True)
        (self.folder / "vendor.xml").write_text("<Unknown/>")
        with self.assertRaisesRegex(products.PackageError, "unsupported"):
            products.read_package(self.folder)

    def test_path_traversal(self):
        self.mutate_mtl(lambda data: data["PRODUCT_CONTENTS"].update(FILE_NAME_BAND_1="../outside.TIF"))
        with self.assertRaisesRegex(products.PackageError, "Unsafe"):
            products.read_package(self.folder)

    def test_remote_reference(self):
        self.mutate_mtl(lambda data: data["PRODUCT_CONTENTS"].update(FILE_NAME_BAND_1="https://invalid/B1.TIF"))
        with self.assertRaisesRegex(products.PackageError, "Unsafe"):
            products.read_package(self.folder)

    def test_symlink_rejected_even_unreferenced(self):
        landsat(self.folder)
        (self.folder / "link").symlink_to(next(self.folder.glob("*.TIF")).name)
        with self.assertRaisesRegex(products.PackageError, "symlink"):
            products.read_package(self.folder)

    def test_doctype_rejected(self):
        path = sentinel(self.folder)
        path.write_text('<!DOCTYPE Product [<!ENTITY x "test">]>' + path.read_text())
        with self.assertRaisesRegex(products.PackageError, "DOCTYPE/ENTITY"):
            products.read_package(self.folder)

    def test_utf16_xml_rejected(self):
        path = sentinel(self.folder)
        path.write_bytes(path.read_text().encode("utf-16"))
        with self.assertRaisesRegex(products.PackageError, "UTF-8"):
            products.read_package(self.folder)

    def test_ancillary_xml_entity_rejected(self):
        sentinel(self.folder)
        tile = next(self.folder.rglob("MTD_TL.xml"))
        tile.write_text('<!DOCTYPE Tile [<!ENTITY x "bad">]><Tile>&x;</Tile>')
        with self.assertRaisesRegex(products.PackageError, "DOCTYPE/ENTITY"):
            products.read_package(self.folder)

    def test_vrt_disguised_as_tiff_rejected(self):
        landsat(self.folder)
        next(self.folder.glob("*_B1.TIF")).write_text(
            '<VRTDataset rasterXSize="16" rasterYSize="16"><VRTRasterBand dataType="Byte" band="1"/></VRTDataset>')
        with self.assertRaisesRegex(products.PackageError, "Unreadable/unsupported"):
            products.read_package(self.folder)

    def test_metadata_size_limit(self):
        landsat(self.folder)
        with patch.object(products, "MAX_METADATA_BYTES", 10):
            with self.assertRaisesRegex(products.PackageError, "size limit"):
                products.read_package(self.folder)

    def test_inventory_limit(self):
        landsat(self.folder)
        with patch.object(products, "MAX_FILES", 2):
            with self.assertRaisesRegex(products.PackageError, "entry limit"):
                products.read_package(self.folder)

    def test_xml_depth_limit(self):
        path = sentinel(self.folder)
        path.write_text("<x>" * 66 + "</x>" * 66)
        with self.assertRaisesRegex(products.PackageError, "depth limit"):
            products.read_package(self.folder)

    def test_antimeridian_rejected(self):
        with self.assertRaisesRegex(products.PackageError, "Antimeridian"):
            products._bbox([-179, -1, 179, 1])

    def test_cli_json_success_and_nonzero_failure(self):
        landsat(self.folder)
        result = subprocess.run([sys.executable, str(MODULE), str(self.folder)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        entries = json.loads(result.stdout)["items"]
        self.assertEqual(len(entries), 1)
        self.assert_item(entries[0])
        self.assertEqual(entries[0]["assetPaths"], entries[0]["facts"]["assetPaths"])
        next(self.folder.glob("*_MTL.json")).unlink()
        result = subprocess.run([sys.executable, str(MODULE), str(self.folder)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(json.loads(result.stdout)["kind"], "unsupported-or-incomplete-package")
        self.assertIn("error", json.loads(result.stdout))


class PublicSampleTests(unittest.TestCase):
    def test_public_tm_etm_and_mtl_serializations_with_synthetic_components(self):
        samples = [
            ("landsat5-l2-mtl.json", "LANDSAT_5", "L2SP"),
            ("landsat7-l1-mtl.json", "LANDSAT_7", "L1TP"),
            ("landsat7-l2-mtl.json", "LANDSAT_7", "L2SP"),
            ("landsat8-mtl.xml", "LANDSAT_8", "L2SP"),
            ("landsat8-mtl.txt", "LANDSAT_8", "L2SP"),
        ]
        for filename, platform, level in samples:
            with self.subTest(filename=filename):
                sample = SAMPLES / filename
                if not sample.exists():
                    self.skipTest("Public MTL evidence not downloaded: " + filename)
                raw = products._mtl_data(products.Package(SAMPLES), sample)
                contents = raw["LANDSAT_METADATA_FILE"]["PRODUCT_CONTENTS"]
                folder = WORK / filename
                folder.mkdir(parents=True)
                try:
                    shutil.copyfile(sample, folder / (contents["LANDSAT_PRODUCT_ID"] + "_MTL" + sample.suffix))
                    for key, name in contents.items():
                        if not key.startswith("FILE_NAME_") or key in ("FILE_NAME_METADATA_ODL", "FILE_NAME_METADATA_XML"):
                            continue
                        if name.lower().endswith(".tif"):
                            raster(folder / name, 30)
                        else:
                            (folder / name).write_text("Synthetic ancillary content; not processed.")
                    result = products.read_package(folder)
                    self.assertEqual(result["item"]["properties"]["platform"], platform.lower().replace("_", "-"))
                    self.assertEqual(result["item"]["properties"]["processing:level"], level)
                    self.assertEqual(result["item"]["id"], contents["LANDSAT_PRODUCT_ID"])
                    self.assertFalse(result["facts"]["processingPerformed"])
                finally:
                    shutil.rmtree(folder)

    def test_public_sentinel_metadata_rejects_incomplete_package(self):
        path = SAMPLES / "sentinel-l1c.xml"
        if not path.exists():
            self.skipTest("Public Sentinel metadata not downloaded")
        folder = WORK / "public-incomplete"
        folder.mkdir(parents=True, exist_ok=True)
        try:
            shutil.copyfile(path, folder / "MTD_MSIL1C.xml")
            with self.assertRaisesRegex(products.PackageError, "Missing required component: manifest.safe"):
                products.read_package(folder)
        finally:
            shutil.rmtree(folder)

    def test_public_landsat_metadata_with_synthetic_rasters(self):
        path = SAMPLES / "landsat-mirror-mtl.json"
        if not path.exists():
            self.skipTest("Public Landsat metadata mirror not downloaded")
        folder = WORK / "public-landsat-hybrid"
        folder.mkdir(parents=True, exist_ok=True)
        try:
            data = json.loads(path.read_text())["LANDSAT_METADATA_FILE"]["PRODUCT_CONTENTS"]
            shutil.copyfile(path, folder / (data["LANDSAT_PRODUCT_ID"] + "_MTL.json"))
            for key, name in data.items():
                if not key.startswith("FILE_NAME_"):
                    continue
                if name.endswith(".TIF"):
                    raster(folder / name, 30)
                elif name.endswith(".txt") and "ANGLE" in key:
                    (folder / name).write_text("Synthetic angle placeholder; not processed.")
            result = products.read_package(folder)
            self.assertEqual(result["item"]["id"], data["LANDSAT_PRODUCT_ID"])
            self.assertEqual(result["item"]["properties"]["eo:cloud_cover"], 54.65)
            self.assertEqual(sum("eo:bands" in a for a in result["item"]["assets"].values()), 8)
        finally:
            shutil.rmtree(folder)

    def test_real_raster_native_header_and_pixels(self):
        path = SAMPLES / "sentinel-real-B01.tif"
        if not path.exists():
            self.skipTest("Real public COG raster not downloaded")
        package = products.Package(SAMPLES)
        package.asset(path, ["data"], "B01")
        self.assertEqual(len(package.boxes), 1)
        asset = next(iter(package.assets.values()))
        self.assertEqual(asset["gsd"], 60)
        with rasterio.open(path) as image:
            pixels = image.read(1, window=((0, 16), (0, 16)))
            self.assertEqual(pixels.shape, (16, 16))

    def test_public_sentinel_metadata_hybrid_packages(self):
        for filename, level in (("sentinel-l1c.xml", "1C"), ("sentinel-mirror-l2a.xml", "2A")):
            with self.subTest(level=level):
                path = SAMPLES / filename
                if not path.exists():
                    self.skipTest(f"Public metadata {filename} not downloaded")
                folder = WORK / ("public-sentinel-hybrid-" + level)
                folder.mkdir(parents=True, exist_ok=True)
                try:
                    metadata = folder / f"MTD_MSIL{level}.xml"
                    shutil.copyfile(path, metadata)
                    xml = ET.fromstring(metadata.read_bytes())
                    refs = products._texts(xml, "IMAGE_FILE") + products._texts(xml, "IMAGE_FILE_2A")
                    for ref in refs:
                        raster(folder / (ref + ".jp2"))
                        tile = folder / Path(ref).parts[0] / Path(ref).parts[1] / "MTD_TL.xml"
                        tile.write_text(tile_xml())
                    files = [p.relative_to(folder).as_posix() for p in folder.rglob("*") if p.is_file()]
                    (folder / "manifest.safe").write_text("<Manifest>" + "".join(
                        f'<fileLocation href="./{f}"/>' for f in files) + "</Manifest>")
                    result = products.read_package(folder)
                    self.assertIn(f"Level-{level}", result["productType"])
                    self.assertTrue(len(result["item"]["assets"]) > 13)
                finally:
                    shutil.rmtree(folder)


if __name__ == "__main__":
    WORK.mkdir(exist_ok=True)
    unittest.main(verbosity=2)
