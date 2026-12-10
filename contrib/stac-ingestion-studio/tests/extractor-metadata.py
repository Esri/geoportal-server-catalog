import copy
import json
import math
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "extractor"))
import extract as reader
from camera_metadata import oriented_camera


def report():
    return {"properties": {}, "facts": [], "warnings": []}


class CameraMetadata(unittest.TestCase):
    def camera(self, tags, shape=(3000, 4000)):
        result = report()
        oriented_camera(tags, shape, result)
        json.dumps(result, allow_nan=False)
        return result

    def test_skydio_euler_uses_vendor_roll_pitch_yaw_not_sdm_order(self):
        result = self.camera({"XMP-drone-skydio:CameraOrientationNED": "[10, -30, -90]"})
        self.assertEqual(result["properties"]["oi:camera_heading"], 270)
        self.assertEqual(result["properties"]["oi:camera_pitch"], -30)
        self.assertEqual(result["properties"]["oi:camera_roll"], 10)
        self.assertIn("source roll,pitch,yaw", result["properties"]["studio:camera_orientation_source"])

    def test_explicit_quaternion_components_convert_to_ned_angles(self):
        result = self.camera({"XMP-drone-skydio:CameraOrientationQuatNED": {
            "X": 0, "Y": 0, "Z": math.sqrt(0.5), "W": math.sqrt(0.5)}})
        self.assertAlmostEqual(result["properties"]["oi:camera_heading"], 90)
        self.assertAlmostEqual(result["properties"]["oi:camera_pitch"], 0)
        self.assertAlmostEqual(result["properties"]["oi:camera_roll"], 0)

    def test_positional_quaternion_is_retained_without_guessing_order(self):
        result = self.camera({"XMP-drone-skydio:CameraOrientationQuatNED": "0 0 0 1"})
        self.assertNotIn("oi:camera_heading", result["properties"])
        self.assertEqual(result["properties"]["studio:camera_orientation_quaternion"], [0, 0, 0, 1])
        self.assertTrue(any("component order" in message for message in result["warnings"]))

    def test_gimbal_lock_omits_indeterminate_heading_and_roll(self):
        result = self.camera({"XMP-drone-skydio:CameraOrientationQuatNED": {
            "X": 0, "Y": -math.sqrt(0.5), "Z": 0, "W": math.sqrt(0.5)}})
        self.assertAlmostEqual(result["properties"]["oi:camera_pitch"], -90)
        self.assertNotIn("oi:camera_heading", result["properties"])
        self.assertNotIn("oi:camera_roll", result["properties"])

    def test_malformed_metadata_never_produces_default_attitude(self):
        for value in ("0 nope 0", [0, float("nan"), 90], [0, 91, 90], [0, 0, 0, 1]):
            result = self.camera({"XMP-drone-skydio:CameraOrientationNED": value})
            self.assertNotIn("oi:camera_heading", result["properties"])
            self.assertTrue(result["warnings"])
        for value in ([0, 0, 0, 0], [1, 1, 1, 1], [0, float("inf"), 0, 1]):
            result = self.camera({"XMP-drone-skydio:CameraOrientationQuatNED": value})
            self.assertNotIn("oi:camera_pitch", result["properties"])

    def test_dji_zero_values_and_heading_normalization(self):
        result = self.camera({"XMP-drone-dji:GimbalYawDegree": -10,
                              "XMP-drone-dji:GimbalPitchDegree": 0,
                              "XMP-drone-dji:GimbalRollDegree": 0})
        self.assertEqual(result["properties"]["oi:camera_heading"], 350)
        self.assertEqual(result["properties"]["oi:camera_pitch"], 0)
        self.assertEqual(result["properties"]["oi:camera_roll"], 0)

    def test_magnetic_heading_is_not_true_north(self):
        result = self.camera({"GPS:GPSImgDirection": 30, "GPS:GPSImgDirectionRef": "M"})
        self.assertNotIn("oi:camera_heading", result["properties"])
        self.assertTrue(result["warnings"])

    def test_pixel_calibration_handles_separate_fx_fy_and_display_rotation(self):
        tags = {"XMP-drone-skydio:CalibratedFocalLength": [2000, 1500], "IFD0:Orientation": 6}
        result = self.camera(tags, (1000, 4000))
        self.assertAlmostEqual(result["properties"]["oi:vertical_field_of_view"], 90)
        self.assertAlmostEqual(result["properties"]["oi:horizontal_field_of_view"],
                               math.degrees(2 * math.atan(1/3)))
        self.assertEqual(result["properties"]["oi:image_rotation"], 90)
        self.assertFalse(result["properties"]["studio:image_mirrored"])

    def test_equivalent_focal_length_is_diagonal_not_fixed_3_by_2_sensor(self):
        result = self.camera({"ExifIFD:FocalLengthIn35mmFormat": 21})
        tangent = math.hypot(36, 24) / 42
        self.assertAlmostEqual(result["properties"]["oi:horizontal_field_of_view"],
                               math.degrees(2 * math.atan(tangent * 0.8)))
        self.assertAlmostEqual(result["properties"]["oi:vertical_field_of_view"],
                               math.degrees(2 * math.atan(tangent * 0.6)))
        self.assertTrue(any("approximate" in message for message in result["warnings"]))

    def test_mirror_and_missing_orientation_are_not_zero_defaults(self):
        mirrored = self.camera({"IFD0:Orientation": 7})
        self.assertTrue(mirrored["properties"]["studio:image_mirrored"])
        self.assertEqual(mirrored["properties"]["oi:image_rotation"], 270)
        self.assertEqual(self.camera({})["properties"], {})

    def test_invalid_focal_length_and_fov_do_not_invent_values(self):
        result = self.camera({"XMP-drone-skydio:CalibratedFocalLength": "bad",
                              "Composite:FOV": 180, "IFD0:Orientation": 9})
        self.assertNotIn("oi:horizontal_field_of_view", result["properties"])
        self.assertNotIn("oi:image_rotation", result["properties"])
        self.assertGreaterEqual(len(result["warnings"]), 3)


class PointStatistics(unittest.TestCase):
    def metadata(self):
        return {"stages": {"filters.stats": {"statistic": [
            {"name": name, "minimum": low, "maximum": high, "average": (low + high)/2,
             "count": 3, "stddev": 1, "variance": 1}
            for name, low, high in [("X", 0, 10), ("Y", 0, 20), ("Z", 1, 3), ("Classification", 2, 6)]
        ]}}}

    def run_stats(self, metadata, crs):
        schema = [{"name": name} for name in ("X", "Y", "Z", "Classification")]
        result = report()
        def command(args, input=None, json_output=True):
            self.assertIn("--stream", args)
            pipeline = json.loads(input)
            self.assertEqual(pipeline[-1]["count"], "Classification")
            pathlib.Path(args[-1]).write_text(json.dumps(metadata))
        with patch.object(reader, "command", side_effect=command):
            reader.point_statistics(pathlib.Path("/input/probe.las"), schema, 3, crs, result)
        return result

    def test_statistics_and_class_counts_cover_all_points_and_density_has_units(self):
        from pyproj import CRS
        metadata = self.metadata()
        metadata["stages"]["filters.stats"]["statistic"][-1]["bins"] = {"2.000000": 2, "6.000000": 1}
        result = self.run_stats(metadata, CRS.from_epsg(32631))
        self.assertAlmostEqual(result["properties"]["pc:density"], 3/200)
        self.assertEqual(result["properties"]["studio:point_density_area_m2"], 200)
        self.assertEqual(result["properties"]["studio:point_classification_counts"],
                         [{"classification": 2, "count": 2}, {"classification": 6, "count": 1}])
        self.assertNotIn("bins", result["properties"]["pc:statistics"][-1])

    def test_feet_are_converted_and_geographic_degrees_are_not_metres(self):
        from pyproj import CRS
        metadata = self.metadata()
        metadata["stages"]["filters.stats"]["statistic"][-1]["bins"] = {"2": 3}
        feet = CRS.from_epsg(2227)
        result = self.run_stats(metadata, feet)
        self.assertAlmostEqual(result["properties"]["pc:density"], 3/(200 * feet.axis_info[0].unit_conversion_factor**2))
        for crs in (None, CRS.from_epsg(4326)):
            result = self.run_stats(metadata, crs)
            self.assertNotIn("pc:density", result["properties"])
            self.assertIn("pc:statistics", result["properties"])
            self.assertTrue(any("degrees" in message for message in result["warnings"]))

    def test_invalid_stats_or_classification_totals_do_not_commit_partial_results(self):
        original = self.metadata()
        original["stages"]["filters.stats"]["statistic"][-1]["bins"] = {"2": 3}
        for field, value in (("count", 2), ("average", float("nan")), ("minimum", 99)):
            metadata = copy.deepcopy(original)
            metadata["stages"]["filters.stats"]["statistic"][0][field] = value
            result = self.run_stats(metadata, None)
            self.assertNotIn("pc:statistics", result["properties"])
            self.assertTrue(result["warnings"])
        original["stages"]["filters.stats"]["statistic"][-1]["bins"] = {"2": 2}
        self.assertNotIn("pc:statistics", self.run_stats(original, None)["properties"])

    def test_zero_area_keeps_statistics_without_dividing_by_zero(self):
        from pyproj import CRS
        metadata = self.metadata()
        metadata["stages"]["filters.stats"]["statistic"][-1]["bins"] = {"2": 3}
        metadata["stages"]["filters.stats"]["statistic"][0].update(minimum=0, maximum=0, average=0)
        result = self.run_stats(metadata, CRS.from_epsg(32631))
        self.assertIn("pc:statistics", result["properties"])
        self.assertNotIn("pc:density", result["properties"])
        self.assertTrue(any("nonzero" in message for message in result["warnings"]))

    def test_pdal_failure_and_timeout_are_visible_without_fake_statistics(self):
        schema = [{"name": name} for name in ("X", "Y", "Z")]
        for error in (ValueError("PDAL rejected file"), subprocess.TimeoutExpired("pdal", 90)):
            result = report()
            with patch.object(reader, "command", side_effect=error):
                reader.point_statistics(pathlib.Path("/input/probe.las"), schema, 3, None, result)
            self.assertEqual(result["properties"], {})
            self.assertTrue(any("unavailable" in message for message in result["warnings"]))


@unittest.skipUnless(os.environ.get("STUDIO_TEST_METADATA_NATIVE") == "1", "requires native worker readers")
class NativeMetadata(unittest.TestCase):
    def test_real_exiftool_reads_vendor_xmp_and_keeps_camera_location(self):
        from PIL import Image
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / "camera.jpg"
            xmp = b'''<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about="" xmlns:drone-skydio="http://www.skydio.com/drone-skydio/1.0/"
drone-skydio:CameraOrientationNED="10 -30 90" drone-skydio:CalibratedFocalLength="20 15"/>
</rdf:RDF></x:xmpmeta>'''
            Image.new("RGB", (40, 30), "green").save(path, xmp=xmp)
            tags = reader.exif(path)
            self.assertIn("XMP-drone-skydio:CameraOrientationNED", tags)
            result = reader.extract(path)
            self.assertEqual(result["properties"]["oi:camera_heading"], 90)
            self.assertEqual(result["properties"]["oi:camera_roll"], 10)
            self.assertAlmostEqual(result["properties"]["oi:horizontal_field_of_view"], 90)
            self.assertAlmostEqual(result["properties"]["oi:vertical_field_of_view"], 90)
            self.assertIsNone(result["geometry"])
            self.assertNotIn("datetime", result["properties"])

    def test_real_pdal_las_laz_e57_statistics_and_classification(self):
        import laspy
        from pyproj import CRS
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            header = laspy.LasHeader(point_format=3, version="1.2")
            header.add_crs(CRS.from_epsg(32631))
            cloud = laspy.LasData(header)
            cloud.x, cloud.y, cloud.z = [500000, 500100, 500050], [5800000, 5800100, 5800050], [10, 11, 12]
            cloud.classification = [2, 2, 6]
            cloud.intensity = [10, 20, 30]
            cloud.write(root/"cloud.las")
            for ext in ("laz", "e57"):
                subprocess.run(["pdal", "translate", str(root/"cloud.las"), str(root/f"cloud.{ext}")],
                               check=True, capture_output=True, timeout=90)
            for ext in ("las", "laz", "e57"):
                result = reader.extract(root/f"cloud.{ext}")
                stats = {entry["name"]: entry for entry in result["properties"]["pc:statistics"]}
                self.assertEqual(stats["Z"]["average"], 11)
                self.assertEqual(stats["Z"]["stddev"], 1)
                self.assertEqual(stats["X"]["count"], 3)
                if ext in ("las", "laz"):
                    self.assertEqual(stats["Intensity"]["average"], 20)
                    self.assertEqual(result["properties"]["studio:point_classification_counts"],
                                     [{"classification": 2, "count": 2}, {"classification": 6, "count": 1}])
                    self.assertAlmostEqual(result["properties"]["pc:density"], 0.0003)
                self.assertNotIn("datetime", result["properties"])
                json.dumps(result, allow_nan=False)

    def test_only_gdal_confirmed_cog_layout_is_advertised_as_cloud_optimized(self):
        import numpy as np
        import rasterio
        from rasterio.transform import from_origin
        with tempfile.TemporaryDirectory() as folder:
            root = pathlib.Path(folder)
            profile = {"width": 1024, "height": 1024, "count": 1, "dtype": "uint8", "crs": "EPSG:32631",
                       "transform": from_origin(500000, 5800000, 1, 1)}
            data = np.zeros((1, 1024, 1024), dtype="uint8")
            with rasterio.open(root/"plain.tif", "w", driver="GTiff", **profile) as image:
                image.write(data)
            with rasterio.open(root/"scene.tif", "w", driver="COG", **profile) as image:
                image.write(data)
            plain, cog = reader.extract(root/"plain.tif"), reader.extract(root/"scene.tif")
            self.assertEqual(plain["asset"]["type"], "image/tiff; application=geotiff")
            self.assertTrue(any("will not offer it as a map layer" in warning for warning in plain["warnings"]))
            self.assertEqual(cog["asset"]["type"], "image/tiff; application=geotiff; profile=cloud-optimized")
            self.assertIn("Cloud-optimized GeoTIFF layout confirmed by GDAL", cog["facts"])
            self.assertEqual(cog["geometry"]["type"], "Polygon")


if __name__ == "__main__":
    unittest.main()
