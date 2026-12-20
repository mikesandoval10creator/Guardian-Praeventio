//! decision-core — deterministic safety decision kernels for Guardian Praeventio.
//!
//! Scope (PR1): pure, allocation-free decision kernels that already exist in
//! TypeScript and consume live sensor input:
//!
//!   * heart_rate.rs — cardiac window (`heartRateWindow.ts:62-93`): sustained
//!     elevation must be CONFIRMED before escalation; a single critical ceiling
//!     reading escalates at once.
//!   * mandown.rs    — multi-sensor evidence level (`manDownCorrelation.ts:149-199`):
//!     impact-anchored, corroborated by immobility / BLE loss / battery critical.
//!
//! This crate is a REFERENCE implementation, NOT a replacement: the TypeScript
//! modules stay the shipped path and the fallback, and the parity tests
//! (`scripts/__tests__/decision-wasm-*.test.cjs`) pin the two together.
//!
//! ABI rules:
//!   * No strings and no JSON cross the boundary — parallel typed arrays only
//!     (Float64Array / Float32Array / Uint32Array over `memory.buffer`).
//!   * Every export is fail-closed: non-finite input, null pointers, out-of-range
//!     lengths and zero divisors return a non-zero status instead of trapping.
//!   * `panic = "abort"` + `opt-level = "z"` + `lto` (see Cargo.toml).
//!
//! Status codes (shared by every export):
pub const OK: u32 = 0;
pub const INVALID_INPUT: u32 = 1;
pub const BUFFER_TOO_SMALL: u32 = 2;

/// ABI revision reported by `abi_version`. Bump on any signature change.
pub const ABI_VERSION: u32 = 1;

/// Hard cap for a heart-rate window (readings). Measured need: a 60 s window
/// at the pathological 100 Hz BLE rate holds 6 000 readings; the TS evaluator
/// is unbounded and grows without limit. The kernel truncates the STORED
/// window to the newest MAX_WINDOW readings (severity is computed from the
/// full set of readings it was given) so memory can never grow unbounded.
pub const MAX_HR_WINDOW: usize = 1024;

/// Hard cap for readings handed to the man-down kernel on a single call.
pub const MAX_EVIDENCE_READINGS: usize = 4096;

/// Per-allocation element cap (keeps a hostile length from exhausting the
/// 2 MiB module ceiling declared in `.cargo/config.toml`).
pub const MAX_ALLOC_ELEMS: usize = 131_072;

pub mod heart_rate;
pub mod mandown;

/// ABI revision of this module (no arguments; safe to call before any alloc).
#[no_mangle]
pub extern "C" fn abi_version() -> u32 {
    ABI_VERSION
}

/// Allocate `len` f32 elements for the caller. Returns null on len == 0 or
/// len > MAX_ALLOC_ELEMS (caller must free with `free_f32`).
#[no_mangle]
pub extern "C" fn alloc_f32(len: usize) -> *mut f32 {
    if len == 0 || len > MAX_ALLOC_ELEMS {
        return core::ptr::null_mut();
    }
    let mut v: Vec<f32> = Vec::with_capacity(len);
    // SAFETY: capacity is len and we only ever hand back a pointer plus len.
    unsafe { v.set_len(len) };
    Box::into_raw(v.into_boxed_slice()) as *mut f32
}

/// Free a buffer obtained from `alloc_f32`.
#[no_mangle]
pub unsafe extern "C" fn free_f32(ptr: *mut f32, len: usize) {
    if ptr.is_null() || len == 0 || len > MAX_ALLOC_ELEMS {
        return;
    }
    let slice = core::ptr::slice_from_raw_parts_mut(ptr, len);
    drop(Box::from_raw(slice));
}

/// Allocate `len` f64 elements for the caller. Returns null on len == 0 or
/// len > MAX_ALLOC_ELEMS (caller must free with `free_f64`).
#[no_mangle]
pub extern "C" fn alloc_f64(len: usize) -> *mut f64 {
    if len == 0 || len > MAX_ALLOC_ELEMS {
        return core::ptr::null_mut();
    }
    let mut v: Vec<f64> = Vec::with_capacity(len);
    // SAFETY: capacity is len and we only ever hand back a pointer plus len.
    unsafe { v.set_len(len) };
    Box::into_raw(v.into_boxed_slice()) as *mut f64
}

/// Free a buffer obtained from `alloc_f64`.
#[no_mangle]
pub unsafe extern "C" fn free_f64(ptr: *mut f64, len: usize) {
    if ptr.is_null() || len == 0 || len > MAX_ALLOC_ELEMS {
        return;
    }
    let slice = core::ptr::slice_from_raw_parts_mut(ptr, len);
    drop(Box::from_raw(slice));
}

/// Allocate `len` u32 elements for the caller (caller must free with `free_u32`).
#[no_mangle]
pub extern "C" fn alloc_u32(len: usize) -> *mut u32 {
    if len == 0 || len > MAX_ALLOC_ELEMS {
        return core::ptr::null_mut();
    }
    let mut v: Vec<u32> = Vec::with_capacity(len);
    // SAFETY: capacity is len and we only ever hand back a pointer plus len.
    unsafe { v.set_len(len) };
    Box::into_raw(v.into_boxed_slice()) as *mut u32
}

/// Free a buffer obtained from `alloc_u32`.
#[no_mangle]
pub unsafe extern "C" fn free_u32(ptr: *mut u32, len: usize) {
    if ptr.is_null() || len == 0 || len > MAX_ALLOC_ELEMS {
        return;
    }
    let slice = core::ptr::slice_from_raw_parts_mut(ptr, len);
    drop(Box::from_raw(slice));
}
