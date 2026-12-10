import json
import pathlib
import subprocess

from osgeo import ogr, osr


root = pathlib.Path("/tmp/studio-vector-fixtures")
root.mkdir()
spatial_reference = osr.SpatialReference()
spatial_reference.ImportFromEPSG(4326)
if hasattr(osr, "OAMS_TRADITIONAL_GIS_ORDER"):
    spatial_reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)


def field(layer, name, kind):
    definition = ogr.FieldDefn(name, kind)
    if layer.CreateField(definition) != 0:
        raise AssertionError(f"Could not create fixture field {name}")


def add_feature(layer, geometry, values):
    feature = ogr.Feature(layer.GetLayerDefn())
    for name, value in values.items():
        if isinstance(value, tuple):
            feature.SetField(name, *value)
        else:
            feature.SetField(name, value)
    if geometry:
        feature.SetGeometry(ogr.CreateGeometryFromWkt(geometry))
    if layer.CreateFeature(feature) != 0:
        raise AssertionError("Could not create fixture feature")
    feature = None


def run_reader(folder):
    process = subprocess.run(
        ["python", "/app/products.py", str(folder)],
        check=True, capture_output=True, text=True, timeout=90,
    )
    return json.loads(process.stdout)


gpkg_dir = root / "gpkg"
gpkg_dir.mkdir()
gpkg = ogr.GetDriverByName("GPKG").CreateDataSource(str(gpkg_dir / "catalog.gpkg"))
roads = gpkg.CreateLayer("roads", spatial_reference, ogr.wkbLineString)
field(roads, "capture_date", ogr.OFTDate)
field(roads, "class_name", ogr.OFTString)
add_feature(roads, "LINESTRING (4 52, 5 53)", {
    "capture_date": (2024, 6, 8, 0, 0, 0, 0), "class_name": "primary",
})
oriented = gpkg.CreateLayer("oriented", spatial_reference, ogr.wkbPoint)
field(oriented, "ImagePath", ogr.OFTString)
field(oriented, "AcquisitionDateTime", ogr.OFTDateTime)
field(oriented, "CameraOrientation", ogr.OFTReal)
add_feature(oriented, "POINT (4.6 52.2)", {
    "ImagePath": "photos/one.jpg", "AcquisitionDateTime": (2024, 6, 8, 10, 46, 31, 0),
    "CameraOrientation": 12.5,
})
add_feature(oriented, "POINT (4.7 52.3)", {
    "ImagePath": "photos/two.jpg", "AcquisitionDateTime": (2024, 6, 8, 10, 47, 31, 0),
    "CameraOrientation": 18.0,
})
gpkg = None
gpkg_result = run_reader(gpkg_dir)
assert len(gpkg_result["items"]) == 3, gpkg_result
roads_item = next(entry["item"] for entry in gpkg_result["items"]
                  if entry["item"]["properties"]["studio:source_layer"] == "roads")
assert roads_item["bbox"] == [4.0, 52.0, 5.0, 53.0]
assert roads_item["properties"]["start_datetime"].startswith("2024-06-08T00:00:00")
assert roads_item["properties"]["end_datetime"].startswith("2024-06-08T23:59:59")
photo_items = [entry for entry in gpkg_result["items"]
               if entry["item"]["properties"]["studio:source_layer"] == "oriented"]
assert len(photo_items) == 2
assert {entry["assetPaths"]["data"] for entry in photo_items} == {
    "source:photos/one.jpg", "source:photos/two.jpg"
}
assert all(entry["item"]["geometry"]["type"] == "Point" for entry in photo_items)

shp_dir = root / "shapefile"
shp_dir.mkdir()
shp = ogr.GetDriverByName("ESRI Shapefile").CreateDataSource(str(shp_dir / "roads.shp"))
roads = shp.CreateLayer("roads", spatial_reference, ogr.wkbLineString)
field(roads, "capture_date", ogr.OFTDate)
field(roads, "class_name", ogr.OFTString)
add_feature(roads, "LINESTRING (10 60, 11 61)", {
    "capture_date": (2024, 6, 8, 0, 0, 0, 0), "class_name": "secondary",
})
shp = None
shp_result = run_reader(shp_dir)
assert len(shp_result["items"]) == 1
shape_entry = shp_result["items"][0]
assert {"roads.shp", "roads.shx", "roads.dbf", "roads.prj"}.issubset(
    set(shape_entry["assetPaths"].values())
)

gdb_dir = root / "network.gdb"
gdb = ogr.GetDriverByName("OpenFileGDB").CreateDataSource(str(gdb_dir))
assert gdb is not None, "OpenFileGDB writer is unavailable in this GDAL build."
for name, geometry in (("roads", "LINESTRING (12 62, 13 63)"),
                       ("bridges", "POINT (12.5 62.5)")):
    layer = gdb.CreateLayer(name, spatial_reference,
                            ogr.wkbLineString if name == "roads" else ogr.wkbPoint)
    field(layer, "capture_date", ogr.OFTDate)
    add_feature(layer, geometry, {"capture_date": (2024, 6, 8, 0, 0, 0, 0)})
gdb = None
gdb_result = run_reader(root)
gdb_items = [entry["item"] for entry in gdb_result["items"]
             if entry["item"]["properties"].get("studio:source_dataset") == "network.gdb"]
assert len(gdb_items) == 2, gdb_result
assert all(item["assets"] for item in gdb_items)
assert all(any(path.startswith("network.gdb/") for path in
               next(entry["assetPaths"].values() for entry in gdb_result["items"]
                    if entry["item"]["id"] == item["id"])
               ) for item in gdb_items)
print("GDAL/OGR vector layer and oriented-image fixtures passed")
