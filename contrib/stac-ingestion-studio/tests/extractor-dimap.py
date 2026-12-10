"""Native-schema synthetic DIMAP regression tests, NOT vendor delivery validation.

Schema evidence: GDAL's dimap/METADATA.DIM and explicitly fake dimap2 fixture:
https://github.com/OSGeo/gdal/tree/master/autotest/gdrivers/data
https://github.com/NeoGeographyToolkit/StereoPipeline/blob/master/src/asp/Camera/PleiadesXML.cc
See products_dimap.py for the full evidence and precise exclusions.

Mount extractor/ at /app and this file at /checks/extractor-dimap.py in the
existing extractor image. Use a writable project-local working directory.
DIMAP_PUBLIC_CHECK=1 additionally fetches <=128 KiB of public GDAL metadata,
checks its actual metadata values, and verifies that the incomplete delivery
is rejected. This is metadata evidence, not a real complete vendor validation.
"""

import os
from pathlib import Path
import shutil
import sys
import unittest
import urllib.request
import xml.etree.ElementTree as ET

import numpy as np
import rasterio
from rasterio.transform import from_origin

sys.path.insert(0, os.environ.get("PRODUCT_MODULE_DIR", "/app"))
import products
import products_dimap as dimap


WORK = Path.cwd() / "dimap-test-work"


def raster(path, bands=1, rows=16, cols=16, located=False):
    kwargs = dict(driver="JP2OpenJPEG" if path.suffix.lower() == ".jp2" else "GTiff",
                  height=rows, width=cols, count=bands, dtype="uint16")
    if path.suffix.lower() == ".jp2":
        kwargs["RESOLUTIONS"] = 1
    if located:
        kwargs.update(crs="EPSG:4326", transform=from_origin(3, 53, .001, .001))
    with rasterio.open(path, "w", **kwargs) as dst:
        dst.write(np.ones((bands, rows, cols), dtype="uint16"))


def vertices(old=False):
    lon, lat = ("FRAME_LON", "FRAME_LAT") if old else ("LON", "LAT")
    return "".join(f"<Vertex><{lon}>{x}</{lon}><{lat}>{y}</{lat}></Vertex>"
                   for x, y in [(3, 53), (4, 53), (4, 52), (3, 52)])


def fixture(folder, version=2, index="1A", spectral="P", tiled=False, jp2=False, located=False):
    folder.mkdir()
    if version == 1:
        bands = {"M": 1, "X": 3, "I": 4, "HM": 1, "T": 1, "J": 4}[spectral]
        mission, instrument, profile = "SPOT", {"4": "HRVIR", "5": "HRG"}[index], "SPOTSCENE_1A"
    else:
        bands = {"P": 1, "MS": 4, "PMS": 4, "MS-N": 3, "MS-X": 3,
                 "PMS-N": 3, "PMS-X": 3}[spectral]
        mission, instrument, profile = (("PHR", "PHR", "PHR_SENSOR") if index in ("1A", "1B")
                                        else ("SPOT", "NAOMI", f"S{index}_SENSOR"))
    suffix = "jp2" if jp2 else "tif"
    raster(folder / f"native1.{suffix}", bands, located=located)
    if tiled:
        raster(folder / f"native2.{suffix}", bands, rows=8, located=located)
    scene = f"""<MISSION>{mission}</MISSION><MISSION_INDEX>{index}</MISSION_INDEX>
        <INSTRUMENT>{instrument}</INSTRUMENT><INSTRUMENT_INDEX>1</INSTRUMENT_INDEX>
        <IMAGING_DATE>2024-01-02</IMAGING_DATE><IMAGING_TIME>03:04:05.123456</IMAGING_TIME>"""
    fmt = ("GEOTIFF" if version == 1 else "image/tiff") if not jp2 else "image/jp2"
    image = f'<Data_File tile_R="1" tile_C="1"><DATA_FILE_PATH href="native1.{suffix}"/></Data_File>'
    if tiled:
        image += f'<Data_File tile_R="2" tile_C="1"><DATA_FILE_PATH href="native2.{suffix}"/></Data_File>'
    tile = ("""<Tile_Set><NTILES>2</NTILES><Regular_Tiling>
        <NTILES_SIZE nrows="16" ncols="16"/><NTILES_COUNT ntiles_R="2" ntiles_C="1"/>
        <OVERLAP_ROW>0</OVERLAP_ROW><OVERLAP_COL>0</OVERLAP_COL>
        </Regular_Tiling></Tile_Set>""" if tiled else "")
    dimensions = f"""<Raster_Dimensions><NROWS>{24 if tiled else 16}</NROWS>
        <NCOLS>16</NCOLS><NBANDS>{bands}</NBANDS>{tile}</Raster_Dimensions>"""
    access = f"""<Data_Access><DATA_FILE_ORGANISATION>BAND_COMPOSITE</DATA_FILE_ORGANISATION>
        <DATA_FILE_FORMAT>{fmt}</DATA_FILE_FORMAT>"""
    if version == 1:
        xml = f"""<Dimap_Document>
        <Metadata_Id><METADATA_FORMAT version="1.1">DIMAP</METADATA_FORMAT>
        <METADATA_PROFILE>{profile}</METADATA_PROFILE></Metadata_Id>
        <Dataset_Id><DATASET_NAME>Synthetic native scene / {index}</DATASET_NAME>
        <DATASET_QL_PATH href="preview.jpg"/></Dataset_Id>
        <Dataset_Frame>{vertices(True)}</Dataset_Frame>
        <Coordinate_Reference_System><Horizontal_CS><HORIZONTAL_CS_CODE>EPSG:4326</HORIZONTAL_CS_CODE>
        </Horizontal_CS></Coordinate_Reference_System>
        <Dataset_Sources><Source_Information><SOURCE_ID>synthetic-source</SOURCE_ID>
        <Scene_Source>{scene}<SCENE_PROCESSING_LEVEL>1A</SCENE_PROCESSING_LEVEL>
        <SENSOR_CODE>{spectral}</SENSOR_CODE></Scene_Source></Source_Information></Dataset_Sources>
        <Production><JOB_ID>synthetic-job</JOB_ID><DATASET_PRODUCER_URL href="https://example.invalid"/>
        </Production><Data_Processing><PROCESSING_LEVEL>1A</PROCESSING_LEVEL></Data_Processing>
        {dimensions}{access}{image}</Data_Access></Dimap_Document>"""
        metadata = folder / "METADATA.DIM"
    else:
        component = '<Component><COMPONENT_PATH href="rpc.xml"/></Component>'
        xml = f"""<Dimap_Document><Metadata_Identification>
        <METADATA_FORMAT version="2.0">DIMAP</METADATA_FORMAT><METADATA_PROFILE>{profile}</METADATA_PROFILE>
        <METADATA_SUBPROFILE>PRODUCT</METADATA_SUBPROFILE></Metadata_Identification>
        <Dataset_Content><Dataset_Extent>{vertices()}</Dataset_Extent>
        <Dataset_Components>{component}<Component><COMPONENT_PATH href="strip.xml"/></Component>
        </Dataset_Components></Dataset_Content>
        <Product_Information><Delivery_Identification><JOB_ID>synthetic-job</JOB_ID>
        <PRODUCT_CODE>synthetic-product</PRODUCT_CODE></Delivery_Identification></Product_Information>
        <Coordinate_Reference_System><Geodetic_CRS>
        <GEODETIC_CRS_CODE>urn:ogc:def:crs:EPSG::4326</GEODETIC_CRS_CODE></Geodetic_CRS>
        <Temporal_CRS><TEMPORAL_CRS_NAME>UTC</TEMPORAL_CRS_NAME></Temporal_CRS></Coordinate_Reference_System>
        <Geoposition><Geoposition_Models><Rational_Function_Model>{component}</Rational_Function_Model>
        </Geoposition_Models></Geoposition>
        <Dataset_Sources><Source_Identification><SOURCE_ID>synthetic-source</SOURCE_ID>
        <Strip_Source>{scene}</Strip_Source></Source_Identification></Dataset_Sources>
        <Processing_Information><Product_Settings><PROCESSING_LEVEL>SENSOR</PROCESSING_LEVEL>
        <SPECTRAL_PROCESSING>{spectral}</SPECTRAL_PROCESSING></Product_Settings></Processing_Information>
        <Raster_Data>{dimensions}{access}<DATA_FILE_TILES>{str(tiled).lower()}</DATA_FILE_TILES>
        <Data_Files>{image}</Data_Files></Data_Access></Raster_Data>
        <Dataset_Identification><QUICKLOOK_PATH href="preview.jpg"/></Dataset_Identification>
        </Dimap_Document>"""
        metadata = folder / "DIM_native.XML"
        coefficients = "".join(
            f"<{kind}_COEFF_{i}>{1 if i == 1 else 0}</{kind}_COEFF_{i}>"
            for kind in ("SAMP_NUM", "SAMP_DEN", "LINE_NUM", "LINE_DEN") for i in range(1, 21))
        normalization = "".join(f"<{d}_SCALE>1</{d}_SCALE><{d}_OFF>0</{d}_OFF>"
                                for d in ("LONG", "LAT", "HEIGHT", "SAMP", "LINE"))
        (folder / "rpc.xml").write_text(f"""<Dimap_Document><Metadata_Identification>
        <METADATA_FORMAT version="2.0">DIMAP</METADATA_FORMAT>
        <METADATA_PROFILE>{profile}</METADATA_PROFILE><METADATA_SUBPROFILE>RPC</METADATA_SUBPROFILE>
        </Metadata_Identification><Rational_Function_Model><Global_RFM><Inverse_Model>
        {coefficients}</Inverse_Model><RFM_Validity>{normalization}</RFM_Validity></Global_RFM>
        </Rational_Function_Model></Dimap_Document>""")
        (folder / "strip.xml").write_text("<Dimap_Document><Component>"
                                        '<COMPONENT_PATH href="mask.gml"/></Component></Dimap_Document>')
        (folder / "mask.gml").write_text('<FeatureCollection xmlns="http://www.opengis.net/gml"/>')
    (folder / "preview.jpg").write_bytes(b"synthetic preview (not pixel validated)")
    metadata.write_text(xml)
    return metadata


class DimapTests(unittest.TestCase):
    def setUp(self):
        WORK.mkdir()
        self.addCleanup(shutil.rmtree, WORK)

    def read(self, path):
        return dimap.read_dimap(products.Package(path.parent), path)

    def change(self, path, old, new):
        data = path.read_text()
        self.assertIn(old, data)
        path.write_text(data.replace(old, new))

    def test_primary_profiles_and_modes(self):
        for index in ("1A", "1B", "6", "7"):
            for mode in ("P", "MS", "PMS", "MS-N", "MS-X", "PMS-N", "PMS-X"):
                with self.subTest(index=index, mode=mode):
                    path = fixture(WORK / f"scene-{index}-{mode}", index=index, spectral=mode)
                    result = self.read(path)
                    props = result["item"]["properties"]
                    self.assertEqual(props["product:spectral_processing"], mode)
                    self.assertEqual(props["datetime"], "2024-01-02T03:04:05.123456Z")
                    self.assertEqual(result["item"]["bbox"], [3, 52, 4, 53])
                    self.assertEqual(len(result["item"]["assets"]), 6)
                    self.assertFalse(result["facts"]["processingPerformed"])
                    self.assertFalse(result["facts"]["vendorValidated"])
                    self.assertTrue(any("no orthorectification" in w for w in result["warnings"]))
                    self.assertTrue(any("rpc" in a["roles"] for a in result["item"]["assets"].values()))
                    self.assertFalse(any("eo:bands" in a for a in result["item"]["assets"].values()))

    def test_spot4_spot5_native_dimap1(self):
        for index, modes in (("4", ("M", "X", "I")), ("5", ("HM", "T", "X", "J"))):
            for mode in modes:
                with self.subTest(index=index, mode=mode):
                    path = fixture(WORK / f"spot-{index}-{mode}", version=1, index=index, spectral=mode)
                    result = self.read(path)
                    self.assertEqual(result["sensor"], f"SPOT {index}")
                    self.assertEqual(result["item"]["properties"]["platform"], f"spot-{index}")
                    self.assertEqual(result["item"]["bbox"], [3, 52, 4, 53])
                    metadata = [a for a in result["item"]["assets"].values() if a["href"] == "METADATA.DIM"]
                    self.assertEqual(metadata[0]["type"], "application/xml")

    def test_native_tiles_and_jp2(self):
        for jp2 in (False, True):
            path = fixture(WORK / str(jp2), tiled=True, jp2=jp2, spectral="MS")
            result = self.read(path)
            data = [a for a in result["item"]["assets"].values() if a["roles"] == ["data"]]
            self.assertEqual([a["product:raster_size"] for a in data], [[16, 16, 4], [8, 16, 4]])

    def test_georeferenced_raster_without_native_extent(self):
        path = fixture(WORK / "located", located=True)
        self.change(path, f"<Dataset_Extent>{vertices()}</Dataset_Extent>", "")
        result = self.read(path)
        self.assertEqual(result["facts"]["geometryMethod"], "raster-bounds-envelope")

    def test_auxiliary_raster_does_not_change_scene_geometry(self):
        path = fixture(WORK / "aux", located=True)
        self.change(path, f"<Dataset_Extent>{vertices()}</Dataset_Extent>", "")
        before = self.read(path)["item"]["bbox"]
        raster(path.parent / "mask.tif", located=False)
        self.change(path.parent / "strip.xml", 'href="mask.gml"', 'href="mask.tif"')
        result = self.read(path)
        self.assertEqual(result["item"]["bbox"], before)
        self.assertEqual(result["facts"]["geometryMethod"], "raster-bounds-envelope")

    def test_bundle_directories_are_not_silently_merged(self):
        path = fixture(WORK / "bundle")
        (path.parent / "DIM_second.XML").write_text(path.read_text())
        with self.assertRaisesRegex(products.PackageError, "bundle"):
            self.read(path)

    def test_namespace_and_filename_independence(self):
        path = fixture(WORK / "namespace")
        before = self.read(path)["item"]["id"]
        self.change(path, "<Dimap_Document>", '<Dimap_Document xmlns="urn:dimap">')
        renamed = path.with_name("unrelated.xml")
        path.rename(renamed)
        self.assertEqual(before, self.read(renamed)["item"]["id"])

    def test_marker_candidates_are_not_rpc_or_volume(self):
        for name in ("METADATA.DIM", "metadata.dim", "DIM_scene.XML", "dim_scene.xml"):
            self.assertTrue(dimap.is_dimap_metadata(name))
        for name in ("RPC_1.XML", "STRIP_1.XML", "VOL_PHR.XML", "other.xml", "foo.dim"):
            self.assertFalse(dimap.is_dimap_metadata(name))

    def test_unsupported_and_conflicting_metadata(self):
        cases = [
            ("PHR_SENSOR", "PNEO_SENSOR"), ("PHR_SENSOR", "PHR_ORTHO"),
            ('version="2.0"', 'version="2.1"'), ("<MISSION>PHR</MISSION>", "<MISSION>DMC</MISSION>"),
            ("<MISSION_INDEX>1A</MISSION_INDEX>", "<MISSION_INDEX>6</MISSION_INDEX>"),
            ("<INSTRUMENT>PHR</INSTRUMENT>", "<INSTRUMENT>NAOMI</INSTRUMENT>"),
            ("<METADATA_SUBPROFILE>PRODUCT", "<METADATA_SUBPROFILE>RPC"),
            ("<PROCESSING_LEVEL>SENSOR", "<PROCESSING_LEVEL>ORTHO"),
            ("<SPECTRAL_PROCESSING>P", "<SPECTRAL_PROCESSING>BUNDLE"),
            ("<NBANDS>1", "<NBANDS>4"), ("<NROWS>16", "<NROWS>17"),
            ("BAND_COMPOSITE", "BAND_SEPARATE"), ("image/tiff", "image/jpeg"),
            ("<TEMPORAL_CRS_NAME>UTC", "<TEMPORAL_CRS_NAME>TAI"),
            ("<TEMPORAL_CRS_NAME>UTC</TEMPORAL_CRS_NAME>", ""),
            ("2024-01-02", "2024-02-31"), ("03:04:05.123456", "unknown"),
            ("<IMAGING_TIME>03:04:05.123456</IMAGING_TIME>", ""),
            ("<SOURCE_ID>synthetic-source</SOURCE_ID>", ""),
            ("<MISSION>PHR</MISSION>", "<MISSION>PHR</MISSION><MISSION>PHR</MISSION>"),
            ("<JOB_ID>synthetic-job</JOB_ID>", "<JOB_ID>a</JOB_ID><JOB_ID>b</JOB_ID>"),
            ("<LAT>53</LAT>", "<LAT>NaN</LAT>"), ("<LON>4</LON>", "<LON>200</LON>"),
            ("urn:ogc:def:crs:EPSG::4326", "EPSG:32631"),
        ]
        for i, (old, new) in enumerate(cases):
            with self.subTest(old=old, new=new):
                path = fixture(WORK / str(i))
                self.change(path, old, new)
                with self.assertRaises(products.PackageError):
                    self.read(path)

    def test_missing_and_unsafe_references(self):
        for i, value in enumerate(("../outside.tif", "/absolute.tif", "https://example.invalid/a.tif",
                                   "C:\\a.tif", "%2e%2e/a.tif", "native1.tif?x", "", "missing.tif")):
            with self.subTest(value=value):
                path = fixture(WORK / str(i))
                self.change(path, 'href="native1.tif"', f'href="{value}"')
                with self.assertRaises(products.PackageError):
                    self.read(path)
        for name in ("native1.tif", "rpc.xml", "strip.xml", "mask.gml", "preview.jpg"):
            with self.subTest(missing=name):
                path = fixture(WORK / name)
                (path.parent / name).unlink()
                with self.assertRaises(products.PackageError):
                    self.read(path)

    def test_corrupt_components(self):
        for name in ("native1.tif", "rpc.xml", "strip.xml", "mask.gml"):
            path = fixture(WORK / name)
            (path.parent / name).write_bytes(b"corrupt")
            with self.assertRaises(products.PackageError):
                self.read(path)

    def test_rpc_must_match_native_profile(self):
        path = fixture(WORK / "rpc")
        self.change(path.parent / "rpc.xml", "PHR_SENSOR", "S6_SENSOR")
        with self.assertRaises(products.PackageError):
            self.read(path)

    def test_incomplete_or_nonnumeric_rpc_rejected(self):
        for i, (old, new) in enumerate([
            ("<SAMP_NUM_COEFF_20>0</SAMP_NUM_COEFF_20>", ""),
            ("<LINE_NUM_COEFF_1>1", "<LINE_NUM_COEFF_1>NaN"),
            ("<SAMP_DEN_COEFF_1>1", "<SAMP_DEN_COEFF_1>0"),
            ("<LONG_SCALE>1", "<LONG_SCALE>0"),
            ("<LAT_OFF>0", "<LAT_OFF>91"),
        ]):
            path = fixture(WORK / str(i))
            self.change(path.parent / "rpc.xml", old, new)
            with self.assertRaises(products.PackageError):
                self.read(path)

    def test_rpc_model_required(self):
        path = fixture(WORK / "rpc")
        self.change(path, "<Rational_Function_Model>", "<Unrecognized_Model>")
        self.change(path, "</Rational_Function_Model>", "</Unrecognized_Model>")
        with self.assertRaises(products.PackageError):
            self.read(path)

    def test_no_georeferencing_or_extent_fails(self):
        path = fixture(WORK / "missing-geo")
        self.change(path, f"<Dataset_Extent>{vertices()}</Dataset_Extent>", "")
        with self.assertRaises(products.PackageError):
            self.read(path)

    def test_tile_integrity(self):
        for i, (old, new) in enumerate([
            ('tile_R="2"', 'tile_R="1"'), ("<NTILES>2", "<NTILES>3"),
            ('ntiles_R="2"', 'ntiles_R="3"'), ("<OVERLAP_ROW>0", "<OVERLAP_ROW>1"),
            ('href="native2.tif"', 'href="native1.tif"'),
        ]):
            path = fixture(WORK / str(i), tiled=True)
            self.change(path, old, new)
            with self.assertRaises(products.PackageError):
                self.read(path)

    def test_symlink_and_xml_entities_rejected(self):
        path = fixture(WORK / "symlink")
        image = path.parent / "native1.tif"
        image.rename(path.parent / "real.tif")
        image.symlink_to("real.tif")
        with self.assertRaises(products.PackageError):
            self.read(path)
        path = fixture(WORK / "entity")
        path.write_text('<!DOCTYPE x [<!ENTITY x "x">]>' + path.read_text())
        with self.assertRaises(products.PackageError):
            self.read(path)

    def test_native_multi_source_identity_is_ambiguous(self):
        path = fixture(WORK / "ambiguous")
        root = ET.fromstring(path.read_text())
        sources = root.find("Dataset_Sources")
        sources.append(ET.fromstring(ET.tostring(sources[0])))
        path.write_text(ET.tostring(root, encoding="unicode"))
        with self.assertRaises(products.PackageError):
            self.read(path)

    @unittest.skipUnless(os.environ.get("DIMAP_PUBLIC_CHECK") == "1", "public metadata check is opt-in")
    def test_public_gdal_spot4_metadata_evidence_and_incomplete_rejection(self):
        url = ("https://raw.githubusercontent.com/OSGeo/gdal/master/"
               "autotest/gdrivers/data/dimap/METADATA.DIM")
        with urllib.request.urlopen(url, timeout=30) as response:
            data = response.read(128 * 1024 + 1)
        self.assertLessEqual(len(data), 128 * 1024)
        path = WORK / "METADATA.DIM"
        path.write_bytes(data)
        package = products.Package(WORK)
        root = package.xml(path)
        _, props, sensor, bands = dimap._native_identity(root, "1.1", "SPOTSCENE_1A")
        self.assertEqual(sensor, "SPOT 4")
        self.assertEqual(bands, 1)
        self.assertEqual(props["datetime"], "2001-11-29T10:30:43Z")
        self.assertAlmostEqual(dimap._envelope(root, "1.1")[0], 4.2053233519)
        with self.assertRaisesRegex(products.PackageError, "Missing required component"):
            dimap.read_dimap(package, path)


if __name__ == "__main__":
    unittest.main(verbosity=2)
