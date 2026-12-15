//! PixelPareto core: converts photographic TIFF/PNG files to perceptually
//! optimized, universally compatible JPEGs with their metadata.
//!
//! Pipeline (see docs/pipeline.md):
//! `decode` → `orientation` → `color` → `encode` → `metadata` → (`metrics`).
//! [`convert`] runs the whole pipeline for one file held in memory. Batch
//! orchestration lives in the callers (CLI, web worker pool).

pub mod color;
pub mod decode;
pub mod encode;
pub mod error;
pub mod metadata;
pub mod metrics;
pub mod naming;
pub mod orientation;
pub mod pipeline;
pub mod preview;
pub mod settings;
pub mod synth;
pub mod target;

pub use error::{Error, Result};
pub use pipeline::{Conversion, ConversionReport, convert};
pub use settings::Settings;
