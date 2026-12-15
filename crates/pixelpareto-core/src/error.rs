//! Errors with stable machine-readable codes and actionable messages.
//!
//! The `code()` strings are part of the UI contract (the web app groups
//! failures by code); keep them stable.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("Not a supported image file: {0}")]
    UnsupportedFormat(String),

    #[error("Unsupported TIFF variant: {0}")]
    UnsupportedTiff(String),

    #[error("Unsupported color space: {0}")]
    UnsupportedColor(String),

    #[error("The file is damaged or truncated: {0}")]
    Malformed(String),

    #[error("Image is too large: {0}")]
    TooLarge(String),

    #[error("Not enough memory to convert this image ({0}). Try fewer parallel workers.")]
    OutOfMemory(String),

    #[error("Invalid settings: {0}")]
    InvalidSettings(String),

    #[error("Metadata could not be written: {0}")]
    Metadata(String),

    #[error("JPEG encoder error: {0}")]
    Encoder(String),

    #[error("Cancelled")]
    Cancelled,
}

impl Error {
    pub fn code(&self) -> &'static str {
        match self {
            Error::UnsupportedFormat(_) => "unsupported-format",
            Error::UnsupportedTiff(_) => "unsupported-tiff",
            Error::UnsupportedColor(_) => "unsupported-color",
            Error::Malformed(_) => "malformed",
            Error::TooLarge(_) => "too-large",
            Error::OutOfMemory(_) => "out-of-memory",
            Error::InvalidSettings(_) => "invalid-settings",
            Error::Metadata(_) => "metadata",
            Error::Encoder(_) => "encoder",
            Error::Cancelled => "cancelled",
        }
    }
}

pub type Result<T, E = Error> = std::result::Result<T, E>;
