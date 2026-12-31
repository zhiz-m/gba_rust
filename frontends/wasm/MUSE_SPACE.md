# Muse Space port

This frontend can be packaged as a self-contained static Muse Space. The
Space contains the HTML/CSS/JavaScript UI, the `wasm-bindgen` glue, and the
compiled emulator WebAssembly binary inlined as base64. It does not need a
server, a separate `.wasm` request, or any bundled BIOS/ROM data.

## Build

Install the WASM target and the `wasm-bindgen` CLI version matching
`Cargo.lock`:

```sh
rustup target add wasm32-unknown-unknown
cargo install wasm-bindgen-cli --version 0.2.114 --locked
```

Then build the bundle:

```sh
cd frontends/wasm
python3 build.py --muse-space
```

The result is written to:

```text
frontends/wasm/dist/muse-space.html
```

`wasm-opt` is used automatically when Binaryen is installed. It is optional;
pass `--require-wasm-opt` for a release build that must be optimised, or
`--skip-wasm-opt` to disable it.

For a potentially smaller binary, the workspace's fat-LTO profile can be used:

```sh
python3 build.py --muse-space --profile release-lto
```

The historical nightly `build-std`/`panic_abort` configuration remains
available with `--nightly-build-std`, but stable Rust is the default.

## Runtime notes

- The user supplies their own GBA BIOS and ROM through local file pickers.
  The frontend reads them in the browser and does not upload them.
- Touch controls support multi-touch and are designed for portrait and
  landscape phones. Keyboard and gamepad input remain available.
- Save-slot buttons persist through `localStorage` when the host web view
  allows it. Embedded hosts may deny browser storage, so save download/upload
  remains the portable fallback.
- Audio starts from the Start button, satisfying browser autoplay policies.
- The emulator still requires WebAssembly SIMD (`simd128`), matching the
  existing web frontend build.
