"""Smoke test a locally built VSIX before publishing it."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile


def check(archive, target=None):
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(archive) as package:
        package.extractall(tmp)
        root = Path(tmp) / "extension"
        tools = root / "native-tools"
        if not target and tools.exists():
            raise SystemExit("Unexpected native tools in the WASM-only package")
        if list(root.rglob("*.map")) or (root / "dist/test-lib").exists():
            raise SystemExit("Unexpected development files in VSIX")
        for name in ["dist/extension.js", "dist/editorWorker.js", "media/panel.js",
                     "media/panel.html", "media/studio.svg", "vendor/SOURCE",
                     "language-configuration.json", "syntaxes/dropkick.tmLanguage.json",
                     "schemas/dropkick.schema.json", "schemas/studio.schema.json", "schemas/tests.schema.json"]:
            if (root / name).read_bytes() != Path(name).read_bytes():
                raise SystemExit(f"Packaged file differs from build: {name}")

        def runner(*args):
            return json.loads(subprocess.check_output(
                ["node", root / "dist/testRunner.js", *args], cwd="test/performance", timeout=30))

        version = runner("--doctor")["version"]
        result = runner()
        if not result["total"] or result["failed"]:
            raise SystemExit("Packaged runner failed the performance fixture")
        if target:
            manifest = json.loads((tools / "manifest.json").read_bytes())
            if manifest["version"] != version or target != f'{manifest["platform"]}-{manifest["arch"]}':
                raise SystemExit("Packaged engine or target mismatch")
            suffix = ".exe" if target.startswith("win32-") else ""
            names = {"dropkick" + suffix, "dropkick-lsp" + suffix}
            if {p.name for p in tools.iterdir()} != names | {"manifest.json"}:
                raise SystemExit("Unexpected native tool inventory")
            for name in names:
                if hashlib.sha256((tools / name).read_bytes()).hexdigest() != manifest["hashes"][name]:
                    raise SystemExit(f"Packaged checksum mismatch: {name}")
        print(f"Verified {target or 'WASM'} package with {version}")


if __name__ == "__main__":
    check(*sys.argv[1:])
