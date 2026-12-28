//! Pure-Rust DOM runtime (native Rust API; no wasm-bindgen / napi boundary).
//! Phase-0 of the pivoted port (RUST_PORT_PLAN §7): a Rust consumer drives this
//! in-process — zero JS↔WASM boundary, every read/mutation a plain Rust call.
//!
//! Modules:
//!   * `tree`  — COW tree over the immutable parse buffer + version counter.
//!   * `query` — the selector engine: matching + version-cached
//!     querySelectorAll/getElementBy*, and stylesheet selectors (`parse_for_cascade`,
//!     `match_for_cascade`) for layout cascades.
//!   * `color` — CSS color canonicalization (rgb()/rgba()), pure functions.
//!   * `css_values` — Chrome-compatible CSS value grammars (`zoom`), pure functions.

pub mod assert_unchecked;
#[cfg(feature = "css-cascade")]
pub mod canvas;
#[cfg(feature = "css-cascade")]
pub mod cascade;
#[cfg(feature = "css-cascade")]
pub mod color;
#[cfg(feature = "css-cascade")]
pub mod css_shorthand;
#[cfg(feature = "css-cascade")]
pub mod css_values;
#[cfg(feature = "css-cascade")]
pub mod cssom;
#[cfg(feature = "full-dom")]
pub mod custom_elements;
#[cfg(feature = "full-dom")]
pub mod events;
#[cfg(feature = "full-dom")]
pub mod file;
#[cfg(feature = "full-dom")]
pub mod location;
#[cfg(feature = "full-dom")]
pub mod mutations;
#[cfg(feature = "full-dom")]
pub mod node_ref;
#[cfg_attr(not(feature = "full-dom"), allow(dead_code, unused_imports))]
pub mod query;
#[cfg(feature = "full-dom")]
pub mod serialize;
#[cfg(feature = "full-dom")]
pub mod stubs;
#[cfg(feature = "full-dom")]
pub mod svg;
#[cfg(feature = "full-dom")]
pub mod tree;

#[cfg(not(feature = "full-dom"))]
#[path = "selector_state.rs"]
pub mod selector_state;

#[cfg(all(test, feature = "html-parser"))]
mod conformance;
#[cfg(all(test, feature = "html-parser"))]
mod dump;
#[cfg(all(test, feature = "html-parser", feature = "css-cascade"))]
mod gauntlet;

#[cfg(feature = "full-dom")]
pub use events::{Dom, Event};
#[cfg(feature = "full-dom")]
pub use node_ref::{DocumentExt, NodeRef};
#[cfg(feature = "html-parser")]
pub use tree::SourcePosition;
#[cfg(feature = "full-dom")]
pub use tree::{
    CustomElementState, FormProp, Handle, LocalAttributes, ParseOptions, Siblings, StyleFilter,
    StyleScope, Tree,
};
