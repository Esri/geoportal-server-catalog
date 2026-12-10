"""Synthetic ISD XML contract tests plus opt-in bounded public vendor samples.

Synthetic fixtures mirror DigitalGlobe/dgsamples XML structure, not a normalized
manifest. Public samples are vendor image chips, NOT complete-real deliveries.
MAXAR_PUBLIC=1 fetches < 5 MB total from a pinned public GitHub commit; otherwise
public tests explicitly skip. Nothing from this project is sent to that host.

Run in existing extractor image with source mounted /app and tests /tests:
  python3 /tests/extractor-maxar.py
Use an ordinary writable working directory, never /tmp.
"""

import copy
import json
import os
from pathlib import Path
import shutil
import sys
import unittest
import urllib.request
import xml.etree.ElementTree as ET

import numpy as np
import rasterio

sys.path.insert(0, os.environ.get("PRODUCT_MODULE_DIR", "/app"))
from products import Package, PackageError
from products_maxar import read_maxar


WORK = Path.cwd() / "maxar-test-work"
PUBLIC = ("https://raw.githubusercontent.com/DigitalGlobe/dgsamples/"
          "eb8867ab6054f828c32fc074ded7d399ad7ec146/dgsamples/")
WV2 = "wv2_longmont_1k/053792616010_01_P001_MUL/"
WV2_NAME = "14JUN20181517-M2AS-053792616010_01_P001"
WV3 = "wv3_longmont_1k/055516443010_01_P001_PAN/"
WV3_NAME = "14OCT06175136-P2AS-055516443010_01_P001"


def put(node, name, value):
    ET.SubElement(node, name).text = str(value)


def corners(node):
    for corner, lon, lat in (("UL", 3, 53), ("UR", 4, 53), ("LR", 4, 52), ("LL", 3, 52)):
        put(node, corner + "LON", lon)
        put(node, corner + "LAT", lat)


def image(path, count=8, rows=8, cols=8):
    with rasterio.open(path, "w", driver="GTiff", width=cols, height=rows,
                       count=count, dtype="uint16") as out:
        out.write(np.ones((count, rows, cols), dtype="uint16"))


def fixture(folder, sat="WV02", band="Multi"):
    folder.mkdir(parents=True, exist_ok=True)
    root = ET.Element("isd")
    imd = ET.SubElement(root, "IMD")
    for name, value in {
        "PRODUCTORDERID": "synthetic-order", "PRODUCTCATALOGID": "synthetic-catalog",
        "PRODUCTLEVEL": "LV2A", "PRODUCTTYPE": "Standard", "IMAGEDESCRIPTOR": "Standard2A",
        "OUTPUTFORMAT": "GeoTIFF", "PANSHARPENALGORITHM": "None", "BANDID": band,
        "NUMROWS": 8, "NUMCOLUMNS": 8,
    }.items():
        put(imd, name, value)
    names = ("P",) if band == "P" else ("C", "B", "G", "Y", "R", "RE", "N", "N2")
    for name in names:
        corners(ET.SubElement(imd, "BAND_" + name))
    scene = ET.SubElement(imd, "IMAGE")
    for name, value in {"SATID": sat, "CATID": "synthetic-source",
                        "FIRSTLINETIME": "2024-01-01T10:00:00.123456Z",
                        "CLOUDCOVER": "0.025"}.items():
        put(scene, name, value)
    mapped = ET.SubElement(imd, "MAP_PROJECTED_PRODUCT")
    for name, value in {"DATUMNAME": "WE", "EARLIESTACQTIME": "2024-01-01T10:00:01Z",
                        "LATESTACQTIME": "2024-01-01T10:00:02Z"}.items():
        put(mapped, name, value)
    til = ET.SubElement(root, "TIL")
    for name, value in {"BANDID": band, "NUMTILES": 1, "TILESIZEX": 8,
                        "TILESIZEY": 8, "TILEUNITS": "Pixels", "TILEOVERLAP": 0}.items():
        put(til, name, value)
    tile = ET.SubElement(til, "TILE")
    put(tile, "FILENAME", "declared image.TIF")
    corners(tile)
    for corner, col, row in (("UL", 0, 0), ("UR", 7, 0), ("LR", 7, 7), ("LL", 0, 7)):
        put(tile, corner + "COLOFFSET", col)
        put(tile, corner + "ROWOFFSET", row)
    rpc = ET.SubElement(root, "RPB")
    for name, value in {"SATID": sat, "BANDID": band, "SPECID": "RPC00B"}.items():
        put(rpc, name, value)
    path = folder / "arbitrary-metadata-name.XML"
    ET.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)
    image(folder / "declared image.TIF", len(names))
    return path


class MaxarTests(unittest.TestCase):
    def setUp(self):
        self.folder = WORK / self._testMethodName
        self.folder.mkdir(parents=True, exist_ok=True)

    def tearDown(self):
        shutil.rmtree(self.folder)

    def read(self, path):
        return read_maxar(Package(self.folder), path)

    def change(self, path, xpath, value=None, remove=False):
        tree = ET.parse(path)
        node = tree.find(xpath)
        if remove:
            parent = tree.find(xpath.rsplit("/", 1)[0])
            parent.remove(node)
        else:
            node.text = value
        tree.write(path)

    def test_synthetic_supported_variants(self):
        for sat in ("WV02", "WV03"):
            for band in ("P", "Multi"):
                with self.subTest(sat=sat, band=band):
                    path = fixture(self.folder, sat, band)
                    result = self.read(path)
                    self.assertEqual(result["item"]["properties"]["platform"], "worldview-" + sat[-1])
                    self.assertEqual(result["item"]["bbox"], [3, 52, 4, 53])
                    self.assertEqual(result["item"]["properties"]["eo:cloud_cover"], 2.5)
                    self.assertIsNone(result["item"]["properties"]["datetime"])
                    self.assertFalse(result["facts"]["processingPerformed"])
                    self.assertEqual(result["facts"]["geometryMethod"], "authoritative-metadata-envelope")
                    self.assertTrue(any("rpc" in a["roles"] for a in result["item"]["assets"].values()))
                    bands = next(a["eo:bands"] for a in result["item"]["assets"].values()
                                 if "eo:bands" in a)
                    self.assertEqual(len(bands), 1 if band == "P" else 8)
                    self.assertNotIn("center_wavelength", json.dumps(bands))
                    self.assertIn("declared%20image.TIF", [a["href"] for a in result["item"]["assets"].values()])
                    json.dumps(result, allow_nan=False)

    def test_required_declarations(self):
        fields = ("IMD/PRODUCTORDERID", "IMD/PRODUCTCATALOGID", "IMD/PRODUCTTYPE",
                  "IMD/PRODUCTLEVEL", "IMD/IMAGE/SATID", "IMD/IMAGE/CATID",
                  "IMD/IMAGE/FIRSTLINETIME", "IMD/BAND_C/ULLON", "TIL/TILE/FILENAME",
                  "IMD/MAP_PROJECTED_PRODUCT/DATUMNAME")
        for field in fields:
            with self.subTest(field=field):
                path = fixture(self.folder)
                self.change(path, field, remove=True)
                with self.assertRaises(PackageError):
                    self.read(path)

    def test_missing_image_never_guesses(self):
        path = fixture(self.folder)
        (self.folder / "declared image.TIF").rename(self.folder / "WV02-guessed.TIF")
        with self.assertRaisesRegex(PackageError, "Missing required component"):
            self.read(path)

    def test_unsafe_references(self):
        for reference in ("../outside.TIF", "/absolute.TIF", "https://example.com/image.TIF",
                          "x\\image.TIF", "x%2fimage.TIF", "image.TIF?x=1", "image.TIF#x"):
            with self.subTest(reference=reference):
                path = fixture(self.folder)
                self.change(path, "TIL/TILE/FILENAME", reference)
                with self.assertRaises(PackageError):
                    self.read(path)

    def test_malformed_timestamps(self):
        for value in ("2024-01-01", "2024-01-01T00:00:00", "2024-13-01T00:00:00Z",
                      "20240101T000000Z", "2024-01-01T00:00Z"):
            with self.subTest(value=value):
                path = fixture(self.folder)
                self.change(path, "IMD/IMAGE/FIRSTLINETIME", value)
                with self.assertRaises(PackageError):
                    self.read(path)

    def test_reversed_interval(self):
        path = fixture(self.folder)
        self.change(path, "IMD/MAP_PROJECTED_PRODUCT/LATESTACQTIME", "2020-01-01T00:00:00Z")
        with self.assertRaisesRegex(PackageError, "Reversed"):
            self.read(path)

    def test_unsupported_variants(self):
        for field, value in (("IMD/IMAGE/SATID", "QB02"), ("IMD/IMAGE/SATID", "GE01"),
                             ("IMD/IMAGE/SATID", "WV01"), ("IMD/IMAGE/SATID", "WV04"),
                             ("IMD/PRODUCTLEVEL", "LV1B"), ("IMD/OUTPUTFORMAT", "NITF"),
                             ("IMD/BANDID", "SWIR"), ("IMD/PANSHARPENALGORITHM", "UNB"),
                             ("TIL/NUMTILES", "2")):
            with self.subTest(field=field, value=value):
                path = fixture(self.folder)
                self.change(path, field, value)
                with self.assertRaises(PackageError):
                    self.read(path)

    def test_ambiguous_sections(self):
        for section in ("IMD", "TIL", "IMD/IMAGE", "IMD/PRODUCTLEVEL"):
            with self.subTest(section=section):
                path = fixture(self.folder)
                tree = ET.parse(path)
                parent = tree.find(section.rsplit("/", 1)[0]) if "/" in section else tree.getroot()
                parent.append(copy.deepcopy(tree.find(section)))
                tree.write(path)
                with self.assertRaisesRegex(PackageError, "Ambiguous"):
                    self.read(path)

    def test_missing_and_duplicate_bands(self):
        for duplicate in (False, True):
            path = fixture(self.folder)
            tree = ET.parse(path)
            imd = tree.find("IMD")
            if duplicate:
                imd.append(copy.deepcopy(imd.find("BAND_C")))
            else:
                imd.remove(imd.find("BAND_C"))
            tree.write(path)
            with self.assertRaisesRegex(PackageError, "band declarations"):
                self.read(path)

    def test_raster_header_mismatch(self):
        path = fixture(self.folder)
        image(self.folder / "declared image.TIF", count=4)
        with self.assertRaisesRegex(PackageError, "header disagrees"):
            self.read(path)

    def test_rpc_identity_conflict(self):
        path = fixture(self.folder)
        self.change(path, "RPB/SATID", "WV03")
        with self.assertRaisesRegex(PackageError, "RPC identity"):
            self.read(path)

    def test_companion_assets_retained(self):
        path = fixture(self.folder)
        for suffix in (".IMD", ".TIL", ".RPB"):
            path.with_suffix(suffix).write_text("synthetic opaque companion; not parsed")
        result = self.read(path)
        self.assertEqual(result["facts"]["assetCount"], 5)
        self.assertEqual(sum("rpc" in a["roles"] for a in result["item"]["assets"].values()), 2)

    def test_extra_declared_component_is_not_silently_dropped(self):
        path = fixture(self.folder)
        tree = ET.parse(path)
        # A forward-compatibility/adversarial reference, not a claimed vendor QA schema.
        put(tree.getroot(), "QUALITYFILENAME", "quality.TIF")
        tree.write(path)
        with self.assertRaisesRegex(PackageError, "Missing required component"):
            self.read(path)
        image(self.folder / "quality.TIF", count=1)
        result = self.read(path)
        self.assertTrue(any("quality" in asset["roles"] for asset in result["item"]["assets"].values()))

    def test_nested_scene_root(self):
        path = fixture(self.folder)
        tree = ET.parse(path)
        ET.SubElement(tree.getroot(), "isd")
        tree.write(path)
        with self.assertRaisesRegex(PackageError, "nested Maxar"):
            self.read(path)

    def test_invalid_extent(self):
        for value in ("nan", "181"):
            path = fixture(self.folder)
            self.change(path, "IMD/BAND_C/ULLON", value)
            with self.assertRaises(PackageError):
                self.read(path)

    def test_xml_entity_rejected(self):
        path = fixture(self.folder)
        path.write_text('<!DOCTYPE isd [<!ENTITY x "x">]><isd>&x;</isd>')
        with self.assertRaisesRegex(PackageError, "DOCTYPE"):
            self.read(path)

    def test_symlink_component_rejected(self):
        path = fixture(self.folder)
        (self.folder / "link.TIF").symlink_to("declared image.TIF")
        with self.assertRaisesRegex(PackageError, "symlink"):
            self.read(path)

    def fetch(self, folder, name):
        url = PUBLIC + folder + name
        with urllib.request.urlopen(url, timeout=30) as response:
            data = response.read(5 * 1024 * 1024 + 1)
        self.assertLessEqual(len(data), 5 * 1024 * 1024, "Public sample exceeds bounded budget")
        path = self.folder / name
        path.write_bytes(data)
        return path

    @unittest.skipUnless(os.environ.get("MAXAR_PUBLIC") == "1", "public sample fetch not enabled")
    def test_public_wv2_vendor_chip(self):
        for suffix in (".XML", ".TIF", ".IMD", ".TIL", ".RPB"):
            self.fetch(WV2, WV2_NAME + suffix)
        result = self.read(self.folder / (WV2_NAME + ".XML"))
        self.assertEqual(result["item"]["properties"]["platform"], "worldview-2")
        self.assertEqual(result["facts"]["assetCount"], 5)
        self.assertEqual(result["facts"]["geometryMethod"], "raster-bounds-envelope")
        self.assertEqual(next(a["product:raster_size"] for a in result["item"]["assets"].values()
                              if "eo:bands" in a), [501, 500, 8])

    @unittest.skipUnless(os.environ.get("MAXAR_PUBLIC") == "1", "public sample fetch not enabled")
    def test_public_metadata_with_synthetic_pixels(self):
        variants = ((WV3, WV3_NAME, "worldview-3"),
                    (WV3.replace("_PAN/", "_MUL/"), WV3_NAME.replace("-P2AS-", "-M2AS-"),
                     "worldview-3"),
                    (WV2.replace("_MUL/", "_PAN/"), WV2_NAME.replace("-M2AS-", "-P2AS-"),
                     "worldview-2"))
        for folder, name, platform in variants:
            with self.subTest(folder=folder):
                path = self.fetch(folder, name + ".XML")
                tree = ET.parse(path)
                imd = tree.find("IMD")
                # Public real metadata + synthetic pixels is NOT complete-real validation.
                image(self.folder / tree.findtext("TIL/TILE/FILENAME"),
                      count=len([n for n in imd if n.tag.startswith("BAND_")]),
                      rows=int(imd.findtext("NUMROWS")), cols=int(imd.findtext("NUMCOLUMNS")))
                result = self.read(path)
                self.assertEqual(result["item"]["properties"]["platform"], platform)
                self.assertEqual(result["facts"]["geometryMethod"], "authoritative-metadata-envelope")
                for component in self.folder.iterdir():
                    component.unlink()


if __name__ == "__main__":
    try:
        unittest.main(verbosity=2)
    finally:
        if WORK.exists() and not any(WORK.iterdir()):
            WORK.rmdir()
