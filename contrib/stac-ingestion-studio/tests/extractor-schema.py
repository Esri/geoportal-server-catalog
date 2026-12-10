import json
import pathlib
from jsonschema import Draft7Validator

root = pathlib.Path("/results")
results = json.loads((root / "extractor-native-results.json").read_text())
count = 0
for filename, result in results.items():
    item = {"type": "Feature", "properties": result["properties"],
            "assets": {"data": result["asset"]}, "stac_extensions": result["extensions"]}
    for extension in result["extensions"]:
        name = extension.split("/")[3]
        schema = json.loads((root / "extractor-schemas" / (name + ".json")).read_text())
        errors = list(Draft7Validator(schema).iter_errors(item))
        if errors:
            raise ValueError(f"{filename}, {name}: {errors[0].message}")
        count += 1
print(f"Validated {count} declared extension instances on {len(results)} real extracted files.")
