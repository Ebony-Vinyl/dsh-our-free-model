"""Independent JSON Schema 2020-12 oracle for generated SDK documents/vectors.

Requires the optional test dependency jsonschema; runtime has no dependencies.
"""
import json
from pathlib import Path
from jsonschema import Draft202012Validator
from referencing import Registry, Resource

root = Path(__file__).resolve().parents[1]
document = json.loads((root / "generated/contracts.schema.json").read_text(encoding="utf-8"))
manifest = json.loads((root / "generated/manifest-v3.schema.json").read_text(encoding="utf-8"))
entry = json.loads((root / "generated/all-manifests.schema.json").read_text(encoding="utf-8"))
Draft202012Validator.check_schema(document)
Draft202012Validator.check_schema(manifest)
Draft202012Validator.check_schema(entry)
vectors = json.loads((root / "generated/contract-vectors.json").read_text(encoding="utf-8"))["vectors"]
assert vectors, "contract vector set must not be empty"
for vector in vectors:
    schema = {**document, "$ref": "#/$defs/" + vector["contract"]}
    valid = Draft202012Validator(schema).is_valid(vector["value"])
    assert valid == vector["valid"], vector["id"]
manifest_vectors = json.loads((root / "generated/manifest-entry-vectors.json").read_text(encoding="utf-8"))["vectors"]
assert manifest_vectors, "manifest entry vector set must not be empty"
entry_validator = Draft202012Validator(entry)
extensions_root = root.parents[2] / "ofm-extensions"
wrapper_path = extensions_root / "schema/ofm-extension.schema.json"
wrapper = json.loads(wrapper_path.read_text(encoding="utf-8"))
assert wrapper["$ref"] == "../sdk/artifact/generated/all-manifests.schema.json", "production schema must reference the shared locked entry"
Draft202012Validator.check_schema(wrapper)
locked_entry_path = (wrapper_path.parent / wrapper["$ref"]).resolve()
locked_entry = json.loads(locked_entry_path.read_text(encoding="utf-8"))
assert locked_entry == entry, "production schema must resolve to identical SDK bytes"
registry = Registry().with_resources([
    (wrapper_path.as_uri(), Resource.from_contents(wrapper)),
    (locked_entry_path.as_uri(), Resource.from_contents(locked_entry)),
    (locked_entry["$id"], Resource.from_contents(locked_entry)),
])
wrapper_validator = Draft202012Validator({"$ref": wrapper_path.as_uri()}, registry=registry)
for vector in manifest_vectors:
    assert entry_validator.is_valid(vector["value"]) == vector["valid"], vector["id"]
    assert wrapper_validator.is_valid(vector["value"]) == vector["valid"], "production-wrapper/" + vector["id"]
package_paths = sorted((root.parents[2] / "ofm-extensions/packages").glob("*/ofm-plugin.json"))
assert package_paths, "existing package schema set must not be empty"
for package in package_paths:
    raw = json.loads(package.read_text(encoding="utf-8"))
    entry_validator.validate(raw)
    wrapper_validator.validate(raw)
print(f"ok: 4 schema meta-validations, {len(vectors)} contract vectors, {len(manifest_vectors)} all-format entry vectors and {len(package_paths)} existing package manifests; production wrapper resolved locally")
