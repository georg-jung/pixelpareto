//! Bounded parser for TIFF-structured metadata (TIFF files, Exif blocks).
//! PLACEHOLDER: implemented by the metadata work package.

use super::SourceMetadata;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ByteOrder {
    LittleEndian,
    BigEndian,
}

/// One directory entry with its value bytes in the source byte order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IfdEntry {
    pub tag: u16,
    pub field_type: u16,
    pub count: u32,
    pub value: Vec<u8>,
}

/// A directory: entries in file order.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ifd {
    pub entries: Vec<IfdEntry>,
}

pub fn read_tiff_metadata(file: &[u8]) -> crate::Result<SourceMetadata> {
    let _ = file;
    Ok(SourceMetadata::default())
}

pub fn orientation(ifd0: &Ifd) -> u16 {
    let _ = ifd0;
    1
}
