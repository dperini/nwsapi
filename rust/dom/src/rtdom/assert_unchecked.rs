//! `assert_unchecked!` macro - OXC-STYLE OPTIMIZATION
//!
//! Port of `oxc_data_structures::assert_unchecked`
//!
//! This macro uses `core::hint::assert_unchecked` in release builds to tell the compiler
//! it can ASSUME the condition is true, which allows eliminating bounds checks and other
//! safety checks that the compiler cannot prove are unnecessary.

/// Make a soundness promise to the compiler that this condition always holds.
///
/// In debug builds: Performs a standard `assert!`
/// In release builds: Uses `core::hint::assert_unchecked` to hint to compiler
///
/// # SAFETY
/// It is undefined behavior if the condition evaluates to `false`.
///
/// # Examples
/// ```
/// use nwsapi::assert_unchecked;
///
/// /// Read byte from slice without bounds check.
/// ///
/// /// # SAFETY
/// /// Caller must ensure `index < slice.len()`.
/// unsafe fn get_byte_unchecked(slice: &[u8], index: usize) -> u8 {
///     // SAFETY: Caller guarantees index is in bounds
///     unsafe {
///         assert_unchecked!(index < slice.len());
///     }
///     // Compiler elides bounds check here thanks to assert_unchecked!
///     slice[index]
/// }
/// ```
#[macro_export]
macro_rules! assert_unchecked {
    ($cond:expr) => {
        $crate::assert_unchecked!($cond,)
    };
    ($cond:expr, $($arg:tt)*) => {{
        #[cfg(debug_assertions)]
        {
            // In debug: require unsafe and perform regular assert
            const unsafe fn __needs_unsafe() {}
            __needs_unsafe();
            assert!($cond, $($arg)*);
        }
        #[cfg(not(debug_assertions))]
        {
            // In release: tell compiler to assume condition is true
            // This allows eliminating bounds checks and other safety checks.
            // `core::hint` (not `std::hint`) keeps this working for the
            // wasm32-unknown-unknown / no_std targets too.
            core::hint::assert_unchecked($cond);
        }
    }};
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_assert_unchecked_pass() {
        // SAFETY: Both conditions are statically true (`2 + 2 == 4` and `true`).
        unsafe {
            assert_unchecked!(2 + 2 == 4);
            assert_unchecked!(true, "This should pass");
        }
    }

    #[cfg(debug_assertions)]
    #[test]
    #[should_panic(expected = "assertion failed")]
    fn test_assert_unchecked_fail_debug() {
        // SAFETY: Compiled only under `#[cfg(debug_assertions)]`, where `assert_unchecked!`
        // expands to a standard panicking `assert!(false)` without invoking UB.
        unsafe {
            assert_unchecked!(false);
        }
    }
}
