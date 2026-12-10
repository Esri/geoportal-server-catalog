import pathlib
import subprocess

import laspy
import numpy as np
import rasterio
from PIL import Image
from pyproj import CRS
from rasterio.transform import from_origin

root = pathlib.Path("/fixtures")
root.mkdir(exist_ok=True)
with rasterio.open(root / "raster.tif", "w", driver="GTiff", height=12, width=16,
                   count=2, dtype="uint16", crs="EPSG:32631",
                   transform=from_origin(500000, 5800000, 10, 10), nodata=65535) as image:
    image.write(np.zeros((2, 12, 16), dtype="uint16"))
from rasterio.shutil import copy
copy(root / "raster.tif", root / "raster.jp2", driver="JP2OpenJPEG")
copy(root / "raster.tif", root / "raster.img", driver="HFA")
Image.new("RGB", (40, 30), "green").save(root / "photo.jpg")
subprocess.run(["exiftool", "-overwrite_original", "-GPSLatitude=52", "-GPSLatitudeRef=N",
                "-GPSLongitude=4", "-GPSLongitudeRef=E", "-Make=Fixture", "-Model=Camera",
                "-DateTimeOriginal=2024:06:19 10:23:21", "-OffsetTimeOriginal=+00:00",
                "-GPSImgDirection=0", str(root / "photo.jpg")], check=True)
Image.new("RGB", (40, 30), "green").save(root / "missing-gps.png")
subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=green:s=64x48:r=12",
                "-t", "1", "-c:v", "mpeg4", "-y", str(root / "video.mp4")], check=True)
header = laspy.LasHeader(point_format=3, version="1.2")
header.add_crs(CRS.from_epsg(32631))
cloud = laspy.LasData(header)
cloud.x = np.array([500000, 500100, 500050])
cloud.y = np.array([5800000, 5800100, 5800050])
cloud.z = np.array([10, 11, 12])
cloud.write(root / "cloud.las")
subprocess.run(["pdal", "translate", str(root / "cloud.las"), str(root / "cloud.laz")], check=True)
subprocess.run(["pdal", "translate", str(root / "cloud.las"), str(root / "cloud.e57")], check=True)
print("Created TIFF, JP2, IMG, photo, missing-GPS photo, video, LAS, LAZ and E57 fixtures.")
