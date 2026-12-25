//! decision-core — deterministic safety decision kernels for Guardian Praeventio.
//!
//! Scope: pure, allocation-free decision kernels that already exist in
//! TypeScript and consume live sensor input:
//!
//!   * heart_rate.rs     — cardiac window (`heartRateWindow.ts:62-93`)
//!   * mandown.rs        — multi-sensor evidence level (`manDownCorrelation.ts:149-199`)
//!   * fall_detection.rs — accelerometer fall-detection state machine (`useAccelerometer.ts`)
//!
//! This crate is a REFERENCE implementation, NOT a replacement: the TypeScript
//! modules stay the shipped path and the fallback, and the parity tests
//! (`scripts/__tests__/decision-wasm-*.test.cjs`) pin the two together.
//!
//! Status codes (shared by every export):
pub const OK: u32 = 0;
pub const INVALID_INPUT: u32 = 1;
pub const BUFFER_TOO_SMALL: u32 = 2;

/// ABI revision reported by `abi_version`. Bump on any signature change.
pub const ABI_VERSION: u32 = 1;

/// Hard cap for a heart-rate window (readings).
pub const MAX_HR_WINDOW: usize = 1024;

/// Hard cap for readings handed to the man-down kernel on a single call.
pub const MAX_EVIDENCE_READINGS: usize = 4096;

/// Hard cap for accelerometer samples handed to `eval_fall_detection`.
pub const MAX_FALL_SAMPLES: usize = 4096;

/// Per-allocation element cap (keeps a hostile length from exhausting the
/// 2 MiB module ceiling declared in `.cargo/config.toml`).
pub const MAX_ALLOC_ELEMS: usize = 131_072;

pub mod fall_detection;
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
