import pathlib
import sys
import tempfile
import unittest
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[1] / "extractor"))
import extract as reader


class FilenameMetadata(unittest.TestCase):
    def photo(self, folder, name, tags, filename_timezone=None):
        path = pathlib.Path(folder) / name
        Image.new("RGB", (24, 16), "green").save(path, format="JPEG")
        with patch.object(reader, "exif", return_value=tags):
            return reader.extract(path, name, filename_timezone)

    def test_dji_zoom_suffix_is_not_a_utc_designator(self):
        name = "DJI_20221005130918_0011_Z.JPG"
        with tempfile.TemporaryDirectory() as folder:
            local = self.photo(folder, name, {"File:MIMEType": "image/jpeg"})
            configured = self.photo(folder, name, {"File:MIMEType": "image/jpeg"}, "UTC")
            native = self.photo(folder, name, {
                "ExifIFD:DateTimeOriginal": "2022:10:05 13:09:18.456",
                "ExifIFD:OffsetTimeOriginal": "+02:00",
            }, "UTC")
        for report in (local, configured, native):
            self.assertEqual(report["properties"]["studio:filename_datetime_candidate"], "2022-10-05T13:09:18")
            self.assertIsNone(report["geometry"])
        self.assertNotIn("datetime", local["properties"])
        self.assertIn("acquisition time with timezone", local["missing"])
        self.assertEqual(configured["properties"]["datetime"], "2022-10-05T13:09:18.000Z")
        self.assertEqual(native["properties"]["datetime"], "2022-10-05T11:09:18.456Z")

    def test_timezone_free_filename_is_a_candidate_not_an_acquisition_time(self):
        with tempfile.TemporaryDirectory() as folder:
            name = "2026-03-05T04:33:31.830475_filename.jpg"
            report = self.photo(folder, name, {"File:MIMEType": "image/jpeg"})
        self.assertEqual(report["properties"]["studio:filename_datetime_candidate"],
                         "2026-03-05T04:33:31.830475")
        self.assertNotIn("datetime", report["properties"])
        self.assertIn("acquisition time with timezone", report["missing"])
        self.assertTrue(any("no timezone" in warning for warning in report["warnings"]))
        self.assertTrue(any(name in fact for fact in report["facts"]))
        self.assertIsNone(report["geometry"])
        self.assertIsNone(reader.filename_timestamp(
            "2026-03-05T04:33:31-00:00_image.jpg")["datetime"])

    def test_explicit_utc_source_option_interprets_candidate_and_preserves_precision(self):
        with tempfile.TemporaryDirectory() as folder:
            name = "2026-03-05T04:33:31.830475_filename.jpg"
            report = self.photo(folder, name, {"File:MIMEType": "image/jpeg"}, "UTC")
        self.assertEqual(report["properties"]["datetime"], "2026-03-05T04:33:31.830475Z")
        self.assertEqual(report["properties"]["studio:filename_datetime_candidate"],
                         "2026-03-05T04:33:31.830475")
        self.assertTrue(any("explicitly configured filenameTimezone" in warning
                            for warning in report["warnings"]))
        self.assertTrue(any("inferred from the source filename" in warning
                            for warning in report["warnings"]))

    def test_explicit_timezone_filename_is_fallback_but_native_time_wins(self):
        with tempfile.TemporaryDirectory() as folder:
            name = "2026-03-05T04:33:31.830475123+02:00_image.jpg"
            fallback = self.photo(folder, name, {"File:MIMEType": "image/jpeg"})
            native = self.photo(folder, name, {
                "File:MIMEType": "image/jpeg",
                "ExifIFD:DateTimeOriginal": "2026:03:05 01:02:03.123456",
                "ExifIFD:OffsetTimeOriginal": "+00:00",
            })
        self.assertEqual(fallback["properties"]["datetime"], "2026-03-05T02:33:31.830475123Z")
        self.assertEqual(fallback["properties"]["studio:filename_datetime_candidate"],
                         "2026-03-05T04:33:31.830475123+02:00")
        self.assertTrue(any("inferred from a timezone-bearing filename" in warning
                            for warning in fallback["warnings"]))
        self.assertEqual(native["properties"]["datetime"], "2026-03-05T01:02:03.123456Z")
        self.assertTrue(any("embedded acquisition metadata takes precedence" in warning
                            for warning in native["warnings"]))
        self.assertFalse(any("interpreted as UTC using the explicitly configured" in warning
                             for warning in native["warnings"]))

    def test_extracts_year_first_dates_and_timestamps_inside_noisy_names(self):
        examples = {
            "scene_20260305T043331Z_tile.jpg": ("2026-03-05T04:33:31Z", "2026-03-05T04:33:31.000Z"),
            "capture_2026_03_05_04-33-31.123456.tif": (
                "2026-03-05T04:33:31.123456", None),
            "DJI_20260305130705_0002.JPG": ("2026-03-05T13:07:05", None),
            "scan_2026.03.05.tif": ("2026-03-05", None),
        }
        for filename, expected in examples.items():
            with self.subTest(filename=filename):
                result = reader.filename_timestamp(filename)
                self.assertEqual((result["candidate"], result["datetime"]), expected)

    def test_date_only_does_not_invent_time_even_when_utc_is_configured(self):
        result = reader.filename_timestamp("scene_20260305_tile.tif", "UTC")
        self.assertEqual(result, {
            "candidate": "2026-03-05", "datetime": None, "configured_timezone": None,
        })

    def test_multiple_candidates_are_not_guessed_and_invalid_dates_are_ignored(self):
        ambiguous = reader.filename_timestamp("capture_20260305_copy_20260306.tif")
        self.assertEqual(ambiguous, {"ambiguous": ["2026-03-05", "2026-03-06"]})
        self.assertIsNone(reader.filename_timestamp("capture_20260230.tif"))
        self.assertIsNone(reader.filename_timestamp("capture_31-02-2026.tif"))

    def test_recognizes_timestamp_variants_and_keeps_subsecond_digits(self):
        examples = {
            "PXL_20260305_043331123.jpg": ("2026-03-05T04:33:31.123", None),
            "20260305043331123456.tif": ("2026-03-05T04:33:31.123456", None),
            "signal-2026-03-05-04-33-31-123.jpg": ("2026-03-05T04:33:31", None),
            "Screenshot 2026-03-05 at 04.33.31.png": ("2026-03-05T04:33:31", None),
            "2026:03:05 04:33:31.jpg": ("2026-03-05T04:33:31", None),
            "2026-03-05T04:33:31,5Z.tif": ("2026-03-05T04:33:31.5Z", "2026-03-05T04:33:31.5Z"),
            "2026-03-05T04:33.tif": ("2026-03-05T04:33", None),
            "2026-03-05T04:33Z.tif": ("2026-03-05T04:33Z", "2026-03-05T04:33:00.000Z"),
            "20260305T0433Z.tif": ("2026-03-05T04:33Z", "2026-03-05T04:33:00.000Z"),
            "202603050433.tif": ("2026-03-05T04:33", None),
        }
        for filename, expected in examples.items():
            with self.subTest(filename=filename):
                result = reader.filename_timestamp(filename)
                self.assertEqual((result["candidate"], result["datetime"]), expected)

    def test_zone_tokens_and_offsets_are_read_but_counters_and_clock_markers_are_not(self):
        examples = {
            "scene_20260305_043331_UTC.tif": ("2026-03-05T04:33:31Z", "2026-03-05T04:33:31.000Z"),
            "scene_20260305T043331GMT.tif": ("2026-03-05T04:33:31Z", "2026-03-05T04:33:31.000Z"),
            "2026-03-05T04:33:31+05:30.tif": ("2026-03-05T04:33:31+05:30", "2026-03-04T23:03:31.000Z"),
            "20260305T043331-0700.tif": ("2026-03-05T04:33:31-07:00", "2026-03-05T11:33:31.000Z"),
            "DJI_20260305043331-0002.JPG": ("2026-03-05T04:33:31", None),
            "2026-03-05_04-33-31-001.jpg": ("2026-03-05T04:33:31", None),
            "Screen Shot 2026-03-05 at 04.33.31 PM.png": ("2026-03-05", None),
            "scene_20260305_0002.tif": ("2026-03-05", None),
            "2026-03-05_04-33-75.tif": ("2026-03-05", None),
        }
        for filename, expected in examples.items():
            with self.subTest(filename=filename):
                result = reader.filename_timestamp(filename)
                self.assertEqual((result["candidate"], result["datetime"]), expected)

    def test_recognizes_date_variants_with_names_and_either_numeric_order(self):
        examples = {
            "ortho_2026-3-5.tif": "2026-03-05",
            "13-01-2026.tif": "2026-01-13",
            "01-13-2026.tif": "2026-01-13",
            "05-05-2026.tif": "2026-05-05",
            "15.01.2026_flight.tif": "2026-01-15",
            "31_12_2025.tif": "2025-12-31",
            "15012026.tif": "2026-01-15",
            "15Jan2026.tif": "2026-01-15",
            "15th-January-2026.tif": "2026-01-15",
            "Jan_15_2026.tif": "2026-01-15",
            "January 15, 2026.tif": "2026-01-15",
            "Sept 3rd 2026.tif": "2026-09-03",
            "2026-Jan-15.tif": "2026-01-15",
            "basemap_2026-06.tif": "2026-06",
            "mosaic_June_2026.tif": "2026-06",
            "June_2026_flight_20260615.tif": "2026-06-15",
        }
        for filename, expected in examples.items():
            with self.subTest(filename=filename):
                result = reader.filename_timestamp(filename, "UTC")
                self.assertEqual((result["candidate"], result["datetime"]), (expected, None))

    def test_day_month_order_that_cannot_be_told_apart_is_surfaced_not_guessed(self):
        self.assertEqual(reader.filename_timestamp("capture_03-05-2026.tif"), {
            "ambiguous": ["2026-03-05", "2026-05-03"], "order_ambiguous": True})
        self.assertEqual(reader.filename_timestamp("03052026_043331.tif"), {
            "ambiguous": ["2026-03-05T04:33:31", "2026-05-03T04:33:31"], "order_ambiguous": True})
        self.assertEqual(reader.filename_timestamp("03-05-2026_04-05-2026.tif", "UTC"), {
            "ambiguous": ["2026-03-05", "2026-04-05", "2026-05-03", "2026-05-04"]})

    def test_the_most_specific_reading_wins_instead_of_producing_a_wrong_or_duplicate_date(self):
        examples = {
            "flight_15_01_2026_10_30_45.jpg": "2026-01-15T10:30:45",
            "20260115_103045_20260115.tif": "2026-01-15T10:30:45",
            "20260115T103045Z_2026-01-15_10-30-45.tif": "2026-01-15T10:30:45Z",
        }
        for filename, expected in examples.items():
            with self.subTest(filename=filename):
                self.assertEqual(reader.filename_timestamp(filename)["candidate"], expected)

    def test_look_alikes_are_not_dates(self):
        for filename in ("10101010.tif", "2026-06-45.tif", "Marine_2026.tif", "version_2026.1.2.tif",
                         "photo_12345.jpg", "id_1234567890123.tif", "2026011512345678901.tif",
                         "\uff12\uff10\uff12\uff16\uff10\uff13\uff10\uff15.tif", "15_\u017fep_2026.tif"):
            with self.subTest(filename=filename):
                self.assertIsNone(reader.filename_timestamp(filename))

    def test_non_ascii_digits_never_reach_the_rendered_timestamp(self):
        result = reader.filename_timestamp("20260305123456,\u0663.jpg", "UTC")
        self.assertEqual((result["candidate"], result["datetime"]),
                         ("2026-03-05T12:34:56", "2026-03-05T12:34:56.000Z"))

    def test_filename_dates_apply_to_every_extractor_category(self):
        def stub(category, native=None):
            def read(path, result):
                result["category"] = category
                if native:
                    result["properties"]["datetime"] = native
            return read

        for function, suffix, category in (("raster", ".tif", "imagery"), ("video", ".mp4", "video"),
                                           ("lidar", ".laz", "lidar")):
            with self.subTest(category=category), tempfile.TemporaryDirectory() as folder:
                path = pathlib.Path(folder) / f"survey_20260305_043331Z{suffix}"
                path.write_bytes(b"x")
                with patch.object(reader, function, side_effect=stub(category)):
                    fallback = reader.extract(path, path.name)
                with patch.object(reader, function, side_effect=stub(category, "2026-03-05T01:02:03.000Z")):
                    native = reader.extract(path, path.name)
            self.assertEqual(fallback["properties"]["datetime"], "2026-03-05T04:33:31.000Z")
            self.assertEqual(fallback["properties"]["studio:filename_datetime_candidate"], "2026-03-05T04:33:31Z")
            self.assertEqual(native["properties"]["datetime"], "2026-03-05T01:02:03.000Z")
            self.assertTrue(any("embedded acquisition metadata takes precedence" in warning
                                for warning in native["warnings"]))

    def test_partial_and_ambiguous_filename_dates_leave_acquisition_time_for_review(self):
        expected = {
            "survey_2026-06.tif": "only a year and month",
            "survey_20260305.tif": "date-only candidate",
            "survey_03-05-2026.tif": "day-first or month-first (2026-03-05 or 2026-05-03)",
        }
        for filename, warning in expected.items():
            with self.subTest(filename=filename), tempfile.TemporaryDirectory() as folder:
                path = pathlib.Path(folder) / filename
                path.write_bytes(b"x")
                with patch.object(reader, "raster", side_effect=lambda _path, result: result.update(category="imagery")):
                    report = reader.extract(path, filename, "UTC")
            self.assertNotIn("datetime", report["properties"])
            self.assertIn("acquisition time with timezone", report["missing"])
            self.assertTrue(any(warning in text for text in report["warnings"]), report["warnings"])

    def test_unknown_filename_timezone_is_not_silently_assumed_and_invalid_options_fail(self):
        with self.assertRaisesRegex(ValueError, "must be UTC when configured"):
            reader.extract(pathlib.Path(__file__), "2026-03-05T04:33:31_filename.jpg", "local")

    def test_invalid_image_bytes_never_return_a_photo_draft(self):
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / "2026-03-05T04:33:31.830475_filename.jpg"
            path.write_bytes(b"not an image")
            with patch.object(reader, "exif", return_value={"File:MIMEType": "image/jpeg"}):
                with self.assertRaisesRegex(ValueError, "could not be decoded"):
                    reader.extract(path, path.name)


if __name__ == "__main__":
    unittest.main()
