import base64
import io
import json
import pathlib
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
import rasterio
from PIL import Image
from rasterio.enums import ColorInterp
from rasterio.transform import from_origin
import extract as reader
from extract import extract


class Previews(unittest.TestCase):
    def decode(self, report):
        image = Image.open(io.BytesIO(base64.b64decode(report["thumbnail"]["data"])))
        image.load()
        self.assertEqual(image.format, "PNG")
        self.assertLessEqual(max(image.size), 256)
        self.assertEqual(image.size, (report["thumbnail"]["width"], report["thumbnail"]["height"]))
        return image

    def test_raster_color_mask_and_single_band(self):
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder) / "rgb.tif"
            pixels = np.zeros((3, 10, 20), dtype="uint8")
            pixels[0] = 220
            pixels[1] = 40
            pixels[2] = 10
            with rasterio.open(path, "w", driver="GTiff", width=20, height=10, count=3,
                               dtype="uint8", crs="EPSG:4326", transform=from_origin(4, 52, .01, .01)) as source:
                source.write(pixels)
                source.colorinterp = (ColorInterp.red, ColorInterp.green, ColorInterp.blue)
                mask = np.full((10, 20), 255, dtype="uint8")
                mask[0, 0] = 0
                source.write_mask(mask)
            image = self.decode(extract(path))
            self.assertEqual(image.getpixel((1, 1)), (220, 40, 10, 255))
            self.assertEqual(image.getpixel((0, 0))[3], 0)
            gray = pathlib.Path(folder) / "gray.tif"
            with rasterio.open(gray, "w", driver="GTiff", width=20, height=10, count=1,
                               dtype="uint16", crs="EPSG:4326", transform=from_origin(4, 52, .01, .01)) as source:
                source.write(np.arange(200, dtype="uint16").reshape(1, 10, 20))
            report = extract(gray)
            self.assertIn("Band 1 grayscale", report["thumbnail"]["method"])
            image = np.array(self.decode(report))
            self.assertTrue(np.array_equal(image[:, :, 0], image[:, :, 1]))
            self.assertGreater(len(np.unique(image[:, :, 0])), 100)
            with patch("extract.raster_preview", side_effect=rasterio.errors.RasterioIOError("fixture pixel read failed")):
                report = extract(gray)
            self.assertNotIn("thumbnail", report)
            self.assertIn("Imagery thumbnail unavailable: fixture pixel read failed", report["warnings"])

    def test_photo_and_video(self):
        import subprocess
        with tempfile.TemporaryDirectory() as folder:
            photo = pathlib.Path(folder) / "photo.jpg"
            image = Image.new("RGB", (640, 320), (210, 30, 20))
            exif = Image.Exif()
            exif[0x010E] = "Private source description"
            image.save(photo, exif=exif)
            preview = self.decode(extract(photo))
            self.assertEqual(preview.size, (256, 128))
            self.assertGreater(preview.getpixel((20, 20))[0], 200)
            self.assertEqual(len(preview.getexif()), 0)
            self.assertNotIn("exif", preview.info)
            video = pathlib.Path(folder) / "video.mp4"
            subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=64x48:r=12",
                            "-t", "1", "-c:v", "mpeg4", "-y", str(video)], check=True)
            preview = self.decode(extract(video))
            self.assertEqual(preview.size, (64, 48))
            self.assertGreater(preview.getpixel((20, 20))[0], 200)

    def test_jpeg_metadata_and_preview_survive_pillow_default_pixel_limit(self):
        from PIL import Image as PillowImage
        with tempfile.TemporaryDirectory() as folder:
            photo = pathlib.Path(folder) / "panorama.jpg"
            Image.new("RGB", (640, 320), "green").save(photo, format="JPEG")
            tags = {"File:FileType": "JPEG", "File:MIMEType": "image/jpeg",
                    "File:ImageWidth": 640, "File:ImageHeight": 320}
            with patch.object(reader, "exif", return_value=tags), \
                    patch.object(PillowImage, "MAX_IMAGE_PIXELS", 100_000):
                report = extract(photo)
                self.assertEqual(PillowImage.MAX_IMAGE_PIXELS, 100_000)
        self.assertEqual(report["properties"]["studio:image_shape"], [320, 640])
        self.assertIn("thumbnail", report)
        self.assertLessEqual(max(report["thumbnail"]["width"], report["thumbnail"]["height"]), 256)

    def test_metadata_is_retained_when_photo_exceeds_preview_pixel_limit(self):
        from PIL import Image as PillowImage
        with tempfile.TemporaryDirectory() as folder:
            photo = pathlib.Path(folder) / "panorama.jpg"
            Image.new("RGB", (640, 320), "green").save(photo, format="JPEG")
            tags = {"File:FileType": "JPEG", "File:MIMEType": "image/jpeg",
                    "File:ImageWidth": 640, "File:ImageHeight": 320,
                    "Composite:GPSLatitude": 30.05, "Composite:GPSLongitude": -94.07}
            with patch.object(reader, "exif", return_value=tags), \
                    patch.object(reader, "MAX_PHOTO_PIXELS", 100_000), \
                    patch.object(PillowImage, "open", side_effect=AssertionError("preview decode must be skipped")):
                report = extract(photo)
        self.assertEqual(report["properties"]["studio:image_shape"], [320, 640])
        self.assertEqual(report["geometry"], {"type": "Point", "coordinates": [-94.07, 30.05]})
        self.assertNotIn("thumbnail", report)
        self.assertTrue(any("source metadata was retained" in warning for warning in report["warnings"]))

    def test_actual_rumicucho(self):
        report = extract(pathlib.Path("/input/rumicucho.tif"))
        image = self.decode(report)
        self.assertEqual(image.size, (176, 256))
        pixels = np.array(image)
        colors = len(np.unique(pixels[pixels[:, :, 3] > 0, :3], axis=0))
        self.assertGreater(colors, 1000)
        self.assertIn("Source RGB", report["thumbnail"]["method"])
        image.save("/output/rumicucho-preview.png")
        pathlib.Path("/output/preview-report.json").write_text(json.dumps({
            "width": image.width, "height": image.height, "distinctValidColors": colors,
            "method": report["thumbnail"]["method"], "sourceModified": False
        }, indent=2))


if __name__ == "__main__":
    unittest.main()
