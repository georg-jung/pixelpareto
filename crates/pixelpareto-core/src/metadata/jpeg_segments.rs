//! JPEG marker segment insertion.
//! PLACEHOLDER: implemented by the metadata work package.

use super::PreparedMetadata;

pub fn inject(
    jpeg: &[u8],
    prepared: &PreparedMetadata,
    icc: Option<&[u8]>,
) -> crate::Result<Vec<u8>> {
    let _ = (prepared, icc);
    Ok(jpeg.to_vec())
}
