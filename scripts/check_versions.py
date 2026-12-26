"""Check that all version numbers of a release agree and print the version.

Used by CI and by the workflow that creates the release tag. Needs only the
standard library: `python scripts/check_versions.py`
"""

import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def versions() -> dict[str, str | None]:
    project = tomllib.loads((ROOT / "pyproject.toml").read_text("utf-8"))["project"]
    lock = tomllib.loads((ROOT / "uv.lock").read_text("utf-8"))
    addon = re.search(
        r"""^version:\s*["']?([^"'\s#]+)""",
        (ROOT / "homeassistant" / "config.yaml").read_text("utf-8"),
        re.MULTILINE,
    )
    return {
        "pyproject.toml": project["version"],
        "homeassistant/config.yaml": addon[1] if addon else None,
        "uv.lock": next(
            (p.get("version") for p in lock["package"] if p["name"] == project["name"]), None
        ),
    }


def main() -> int:
    found = versions()
    version = found["pyproject.toml"]
    if set(found.values()) != {version}:
        listing = "\n".join(f"  {name}: {value}" for name, value in found.items())
        print(f"Version numbers differ:\n{listing}", file=sys.stderr)
        print("Set the first two by hand, then run `uv lock`.", file=sys.stderr)
        return 1
    print(version)
    return 0


if __name__ == "__main__":
    sys.exit(main())
