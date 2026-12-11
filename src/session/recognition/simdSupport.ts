// ── Whether this browser runs WebAssembly SIMD ───────────────────────────────
// Asked before loading the WebAssembly module that ships a SIMD build and a
// scalar one: the transcriptor's (transcriptorInit.ts), the decoder's analysis
// and the index search.

/** A minimal module — one function `[] -> []` whose body is
 *  `i32.const 0; i8x16.splat; drop; end` — that only validates where
 *  WebAssembly SIMD is supported, because `i8x16.splat` (opcode 0xfd 0x0f) is
 *  an unknown instruction otherwise. Detection must happen BEFORE
 *  instantiating: a module containing SIMD fails to validate outright on a
 *  browser without it, so there is no graceful degradation to fall back on,
 *  only a dead Sessions feature. Safari shipped SIMD in 16.4 (March 2023).
 *
 *  Do not "simplify" these bytes. The snippet widely copied around for this
 *  declares the function as returning a v128 and then drops it, which leaves
 *  the stack empty at `end` — malformed regardless of SIMD support, so it
 *  answers false everywhere and silently sends every browser to the slow path.
 *  Verified here: this module validates on a runtime where the real SIMD
 *  binary also validates. */
const WASM_SIMD_TEST = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0,   // magic + version
  1, 4, 1, 96, 0, 0,             // type:     () -> ()
  3, 2, 1, 0,                    // function: one, of that type
  10, 9, 1, 7, 0, 65, 0, 253, 15, 26, 11, // code: i32.const 0; i8x16.splat; drop; end
]);

export function supportsSimd(): boolean {
  try {
    return WebAssembly.validate(WASM_SIMD_TEST);
  } catch {
    return false;
  }
}
