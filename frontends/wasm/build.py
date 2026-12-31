#!/usr/bin/env python3
"""Build the WASM frontend, optionally as a single-file Muse Space bundle.

Examples:
    python3 build.py
    python3 build.py --muse-space
    python3 build.py --muse-space --profile release-lto

The ordinary build produces ``pkg/`` next to ``index.html``. The Muse Space
build additionally writes ``dist/muse-space.html`` with the HTML, CSS,
JavaScript, wasm-bindgen glue and the .wasm binary (base64-encoded) inlined
into one self-contained file.
"""

from __future__ import annotations

import argparse
import base64
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
WORKSPACE_DIR = ROOT_DIR.parents[1]
PKG_DIR = ROOT_DIR / "pkg"
DIST_DIR = ROOT_DIR / "dist"


def run(command: list[str], *, cwd: Path = ROOT_DIR, env: dict[str, str] | None = None) -> None:
    print("+", " ".join(command), flush=True)
    subprocess.run(command, cwd=cwd, env=env, check=True)


def build_wasm(profile: str, nightly_build_std: bool) -> Path:
    env = os.environ.copy()
    rustflags = env.get("RUSTFLAGS", "").strip()
    if "target-feature=+simd128" not in rustflags:
        env["RUSTFLAGS"] = f"{rustflags} -C target-feature=+simd128".strip()

    command = [
        "cargo",
        "build",
        "--package",
        "gba-rust-wasm",
        "--profile",
        profile,
        "--target",
        "wasm32-unknown-unknown",
    ]
    if nightly_build_std:
        # This was the historical build. It needs a nightly compiler and the
        # rust-src component, so it is opt-in; stable Rust builds without it.
        command.append("-Zbuild-std=std,panic_abort")

    print("Building Rust/WASM…", flush=True)
    run(command, cwd=WORKSPACE_DIR, env=env)

    wasm = (
        WORKSPACE_DIR
        / "target"
        / "wasm32-unknown-unknown"
        / profile
        / "gba_rust_wasm.wasm"
    )
    if not wasm.is_file():
        raise FileNotFoundError(f"cargo did not produce {wasm}")
    return wasm


def run_wasm_bindgen(wasm: Path) -> tuple[Path, Path]:
    if shutil.which("wasm-bindgen") is None:
        raise RuntimeError(
            "wasm-bindgen CLI not found. Install the version matching Cargo.lock, "
            "for example: cargo install wasm-bindgen-cli --version 0.2.114 --locked"
        )

    print("Running wasm-bindgen…", flush=True)
    run(
        [
            "wasm-bindgen",
            str(wasm),
            "--out-dir",
            str(PKG_DIR),
            "--target",
            "no-modules",
        ]
    )
    return PKG_DIR / "gba_rust_wasm.js", PKG_DIR / "gba_rust_wasm_bg.wasm"


def optimise_wasm(wasm: Path, *, required: bool) -> None:
    wasm_opt = shutil.which("wasm-opt")
    if wasm_opt is None:
        message = "wasm-opt not found; skipping the Binaryen optimisation pass."
        if required:
            raise RuntimeError(message)
        print(f"Warning: {message}", file=sys.stderr)
        return

    print("Running wasm-opt…", flush=True)
    temporary = wasm.with_suffix(".opt.wasm")
    run(
        [
            wasm_opt,
            "--enable-bulk-memory",
            "--enable-reference-types",
            "--enable-simd",
            str(wasm),
            "-O4",
            "--strip-debug",
            "--strip-producers",
            "-o",
            str(temporary),
        ]
    )
    temporary.replace(wasm)


def inline_script(source: str) -> str:
    # A literal closing script tag inside a string would terminate the inline
    # script early. Escaping the slash is valid in JavaScript strings/regexes
    # and harmless in the generated glue.
    return source.replace("</script", "<\\/script")


def build_muse_space_bundle(glue_js: Path, wasm: Path) -> Path:
    html = (ROOT_DIR / "index.html").read_text(encoding="utf-8")
    index_js = (ROOT_DIR / "index.js").read_text(encoding="utf-8")
    glue = glue_js.read_text(encoding="utf-8")
    encoded_wasm = base64.b64encode(wasm.read_bytes()).decode("ascii")

    external_scripts = (
        '  <script src="pkg/gba_rust_wasm.js"></script>\n'
        '  <script src="index.js"></script>'
    )
    if external_scripts not in html:
        raise RuntimeError("Could not find the expected script tags in index.html")

    inline_scripts = "\n".join(
        [
            "  <script>",
            f'    window.__GBA_WASM_BASE64__ = "{encoded_wasm}";',
            "  </script>",
            "  <script>",
            inline_script(glue),
            "  </script>",
            "  <script>",
            inline_script(index_js),
            "  </script>",
        ]
    )
    bundle = html.replace(external_scripts, inline_scripts)

    DIST_DIR.mkdir(parents=True, exist_ok=True)
    output = DIST_DIR / "muse-space.html"
    output.write_text(bundle, encoding="utf-8")
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--muse-space",
        action="store_true",
        help="also write a self-contained dist/muse-space.html bundle",
    )
    parser.add_argument(
        "--profile",
        default="release",
        help="Cargo profile to build (default: release; try release-lto for size)",
    )
    parser.add_argument(
        "--nightly-build-std",
        action="store_true",
        help="use -Zbuild-std=std,panic_abort (requires nightly Rust + rust-src)",
    )
    parser.add_argument(
        "--skip-wasm-opt",
        action="store_true",
        help="do not run wasm-opt even if it is installed",
    )
    parser.add_argument(
        "--require-wasm-opt",
        action="store_true",
        help="fail if wasm-opt is not installed",
    )
    args = parser.parse_args()

    try:
        wasm = build_wasm(args.profile, args.nightly_build_std)
        glue_js, bindgen_wasm = run_wasm_bindgen(wasm)
        if not args.skip_wasm_opt:
            optimise_wasm(bindgen_wasm, required=args.require_wasm_opt)

        print(f"WASM: {bindgen_wasm} ({bindgen_wasm.stat().st_size:,} bytes)")

        if args.muse_space:
            bundle = build_muse_space_bundle(glue_js, bindgen_wasm)
            print(f"Muse Space bundle: {bundle} ({bundle.stat().st_size:,} bytes)")
    except (FileNotFoundError, RuntimeError, subprocess.CalledProcessError) as error:
        print(f"error: {error}", file=sys.stderr)
        return 1

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
