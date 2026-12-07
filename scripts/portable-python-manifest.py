"""List installed runtime dependency files; never exports settings or credentials."""
import importlib.metadata as metadata
import json
import pathlib
import sys
from pip._vendor.packaging.requirements import Requirement

queue = [("selenium", set()), ("requests", set()), ("Pillow", set())]
seen = {}
files = {}
versions = {}
while queue:
    name, extras = queue.pop(0)
    key = name.lower().replace("_", "-")
    contexts = {"", *extras}
    if key in seen and contexts.issubset(seen[key]):
        continue
    seen.setdefault(key, set()).update(contexts)
    distribution = metadata.distribution(name)
    versions[key] = distribution.version
    for entry in distribution.files or []:
        relative = pathlib.PurePosixPath(str(entry).replace("\\", "/"))
        if ".." in relative.parts or relative.suffix == ".pyc" or "__pycache__" in relative.parts:
            continue
        source = pathlib.Path(distribution.locate_file(entry)).resolve()
        if source.is_file():
            files[str(relative)] = str(source)
    for requirement in distribution.requires or []:
        requirement = Requirement(requirement)
        if requirement.marker is None or any(requirement.marker.evaluate({"extra": extra}) for extra in contexts):
            queue.append((requirement.name, requirement.extras))
print(json.dumps({"pythonHome": sys.base_prefix, "pythonVersion": sys.version.split()[0], "minor": f"{sys.version_info.major}{sys.version_info.minor}", "architecture": "x64" if sys.maxsize > 2**32 else "x86", "packages": versions, "files": [{"source": source, "relative": relative} for relative, source in files.items()]}))
