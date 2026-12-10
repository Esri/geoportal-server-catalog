"""Create reproducible SYNTHETIC native-layout scenes, never vendor imagery.

Run in the existing extractor container with /app and /tests mounted read-only
and --output under a writable project-local artifact directory. Output must
not exist. Nothing is downloaded or published.
"""

import argparse
import hashlib
import json
from pathlib import Path
import runpy


def generate(output):
    output = Path(output)
    if output.exists():
        raise ValueError("Output already exists; choose a new artifact directory.")
    output.mkdir(parents=True)
    helpers = runpy.run_path(str(Path(__file__).with_name("extractor-products.py")),
                             run_name="native_fixture_helpers")
    reader = helpers["products"].read_package
    results = []

    def record(folder, evidence):
        result = reader(folder)
        paths = result["facts"]["assetPaths"]
        results.append({
            "directory": folder.relative_to(output).as_posix(),
            "evidence": "synthetic-native-layout",
            "source": evidence,
            "sensor": result["sensor"],
            "productType": result["productType"],
            "item": result["item"],
            "facts": result["facts"],
            "warnings": result["warnings"],
            "sha256": {relative: hashlib.sha256((folder / relative).read_bytes()).hexdigest()
                       for relative in paths.values()},
        })

    for level in ("Level-1C", "Level-2A"):
        folder = output / ("sentinel2-" + level.lower())
        helpers["sentinel"](folder, level)
        record(folder, "https://sentiwiki.copernicus.eu/web/s2-products")
    for platform in ("LANDSAT_4", "LANDSAT_5", "LANDSAT_7", "LANDSAT_8", "LANDSAT_9"):
        for level in ("L1TP", "L1GT", "L1GS", "L2SP", "L2SR"):
            for suffix in (".json", ".xml", ".txt"):
                folder = output / (platform.lower() + "-" + level.lower() + suffix.replace(".", "-"))
                metadata = helpers["landsat"](folder, level, platform=platform)
                if suffix != ".json":
                    helpers["mtl_serialization"](metadata, suffix)
                    metadata.unlink()
                record(folder, "https://www.usgs.gov/landsat-missions/landsat-collection-2")
    maxar = runpy.run_path(str(Path(__file__).with_name("extractor-maxar.py")),
                          run_name="maxar_fixture_helpers")
    for satellite in ("WV02", "WV03"):
        for band in ("P", "Multi"):
            folder = output / (satellite.lower() + "-standard2a-" + band.lower())
            maxar["fixture"](folder, sat=satellite, band=band)
            record(folder, "https://www.maxar.com/products/satellite-imagery")
    dimap = runpy.run_path(str(Path(__file__).with_name("extractor-dimap.py")),
                          run_name="dimap_fixture_helpers")
    for version, index, modes in [
        (1, "4", ["M", "X", "I"]), (1, "5", ["HM", "T", "X", "J"]),
        *[(2, index, ["P", "MS", "PMS", "MS-N", "MS-X", "PMS-N", "PMS-X"])
          for index in ("1A", "1B", "6", "7")],
    ]:
        for mode in modes:
            folder = output / f"dimap{version}-{index.lower()}-{mode.lower()}"
            dimap["fixture"](folder, version=version, index=index, spectral=mode, tiled=version == 2)
            record(folder, "https://gdal.org/en/stable/drivers/raster/dimap.html")
    compatibility = json.loads((helpers["MODULE"].parent / "product-compatibility.json").read_text())
    coverage = [{
        "sensor": entry["sensor"],
        "products": [{"product": product,
                      "state": "implemented-partial" if product in entry.get("nativeProducts", []) else "not-implemented"}
                     for product in entry["products"]],
        "validation": compatibility["validationStates"].get(entry.get("validation"), "No native reader validation"),
        "completeRealDeliveryValidated": False,
    } for entry in compatibility["sensorInventory"]]
    report = {
        "schemaVersion": 1,
        "synthetic": True,
        "purpose": "Native parser and package-staging tests only; not production imagery or vendor certification.",
        "packageCount": len(results),
        "coverage": coverage,
        "packages": results,
    }
    (output / "evidence.json").write_text(json.dumps(report, indent=2, allow_nan=False) + "\n")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    report = generate(args.output)
    print(json.dumps({"synthetic": True, "packageCount": report["packageCount"],
                      "report": str(args.output / "evidence.json")}))
