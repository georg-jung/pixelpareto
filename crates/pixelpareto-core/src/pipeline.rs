//! (in progress)
use crate::{Result, Settings};

pub struct Conversion {
    pub jpeg: Vec<u8>,
    pub report: ConversionReport,
}

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct ConversionReport {}

pub fn convert(input: &[u8], settings: &Settings) -> Result<Conversion> {
    let _ = (input, settings);
    todo!()
}
