//! Local Read's bounded video path. Inspect container structure, not codecs;
//! never search for a marker inside arbitrary frame or metadata bytes.
use super::{root_label, ToolRoot};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use std::{fs::File, io::Read, path::Path};

// Mirrors MAX_INLINE_MEDIA_BYTES in shared/inline-attachments.ts.
const MAX_BYTES: u64 = 8 * 1024 * 1024;

pub(super) fn read(
    path: &Path,
    display: &str,
    root: ToolRoot,
    size: u64,
    extension: &str,
) -> Result<Value, (String, String)> {
    if !matches!(root, ToolRoot::Workspace | ToolRoot::Scratch) {
        return Err((
            "TOOL_BINARY_CONTENT".into(),
            "Read only inlines video from the workspace or session scratch directory".into(),
        ));
    }
    let too_large = || {
        (
            "TOOL_FAILED".into(),
            format!("{display} exceeds the {MAX_BYTES} byte inline video limit"),
        )
    };
    if size > MAX_BYTES {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(size as usize);
    File::open(path)
        .and_then(|file| file.take(MAX_BYTES + 1).read_to_end(&mut bytes))
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                (
                    "FILE_NOT_FOUND".into(),
                    format!("File not found: {display}"),
                )
            } else {
                ("TOOL_FAILED".into(), format!("read failed: {error}"))
            }
        })?;
    let size = bytes.len();
    if size as u64 > MAX_BYTES {
        return Err(too_large());
    }
    let mime = match extension {
        "mp4" if mp4_video(&bytes) == Some(true) => "video/mp4",
        "webm" if webm_video(&bytes) == Some(true) => "video/webm",
        _ => {
            return Err((
                "TOOL_BINARY_CONTENT".into(),
                format!("{display} does not look like a valid {extension} video"),
            ));
        }
    };
    Ok(json!({
        "path": display, "root": root_label(root), "fileBytes": size,
        "text": format!("Video file {display} ({size} bytes, {mime})."),
        "videos": [{ "mimeType": mime, "data": STANDARD.encode(&bytes) }],
    }))
}

// Every step consumes a header and bounds the payload by its parent. Descent
// only follows fixed, known container paths, never a file-supplied depth.
fn take<'a>(input: &mut &'a [u8], len: usize) -> Option<&'a [u8]> {
    let (value, rest) = input.split_at_checked(len)?;
    *input = rest;
    Some(value)
}

fn uint(bytes: &[u8]) -> Option<u64> {
    if !(1..=8).contains(&bytes.len()) {
        return None;
    }
    Some(bytes.iter().fold(0, |n, b| (n << 8) | u64::from(*b)))
}

fn mp4_box<'a>(input: &mut &'a [u8]) -> Option<(&'a [u8], &'a [u8])> {
    let size = uint(take(input, 4)?)?;
    let kind = take(input, 4)?;
    let length = match size {
        0 => input.len(), // Box extends to EOF.
        1 => usize::try_from(uint(take(input, 8)?)?.checked_sub(16)?).ok()?,
        _ => usize::try_from(size.checked_sub(8)?).ok()?,
    };
    Some((kind, take(input, length)?))
}

fn video_handler(mut input: &[u8], path: &[&[u8; 4]]) -> Option<bool> {
    let Some((name, rest)) = path.split_first() else {
        return Some(input.get(8..12)? == b"vide");
    };
    let mut found = false;
    while !input.is_empty() {
        let (kind, payload) = mp4_box(&mut input)?;
        if kind == *name {
            found |= video_handler(payload, rest)?;
        }
    }
    Some(found)
}

fn mp4_video(mut input: &[u8]) -> Option<bool> {
    let (kind, ftyp) = mp4_box(&mut input)?;
    if kind != b"ftyp" || ftyp.len() < 8 || ftyp.len() % 4 != 0 {
        return None;
    }
    let mp4_brand = ftyp.chunks_exact(4).enumerate().any(|(index, brand)| {
        index != 1 // minor version
            && matches!(brand, b"isom" | b"mp41" | b"mp42" | b"avc1" | b"dash" | b"M4V " | [b'i', b's', b'o', b'2'..=b'9'])
    });
    let (mut video, mut data) = (false, false);
    while !input.is_empty() {
        let (kind, payload) = mp4_box(&mut input)?;
        match kind {
            b"moov" => video |= video_handler(payload, &[b"trak", b"mdia", b"hdlr"])?,
            b"mdat" => data |= !payload.is_empty(),
            _ => {}
        }
    }
    Some(mp4_brand && video && data)
}

const SEGMENT: u64 = 0x18538067;
const CLUSTER: u64 = 0x1f43b675;

// EBML element IDs retain the marker bit; sizes and block track numbers do not.
fn vint(input: &mut &[u8], id: bool) -> Option<(u64, usize)> {
    let width = input.first()?.leading_zeros() as usize + 1;
    if width > if id { 4 } else { 8 } {
        return None;
    }
    let value = uint(take(input, width)?)?;
    let bits = 7 * width;
    Some((if id { value } else { value ^ (1 << bits) }, bits))
}

fn element<'a>(input: &mut &'a [u8]) -> Option<(u64, &'a [u8])> {
    let (id, _) = vint(input, true)?;
    let (size, bits) = vint(input, false)?;
    let length = if size == (1 << bits) - 1 {
        // Streaming WebM commonly leaves the segment or final cluster open.
        if !matches!(id, SEGMENT | CLUSTER) {
            return None;
        }
        input.len()
    } else {
        usize::try_from(size).ok()?
    };
    Some((id, take(input, length)?))
}

fn webm_video(mut input: &[u8]) -> Option<bool> {
    let (0x1a45dfa3, mut header) = element(&mut input)? else {
        return None;
    };
    let mut webm = false;
    while !header.is_empty() {
        let (id, payload) = element(&mut header)?;
        if id == 0x4282 {
            webm = payload == b"webm";
        }
    }
    let (SEGMENT, mut segment) = element(&mut input)? else {
        return None;
    };
    if !webm || !input.is_empty() {
        return None;
    }
    let mut video_track = None;
    let mut frame = false;
    while !segment.is_empty() {
        let (id, mut body) = element(&mut segment)?;
        match id {
            0x1654ae6b => {
                while !body.is_empty() {
                    let (0xae, mut entry) = element(&mut body)? else {
                        continue;
                    };
                    let (mut number, mut video) = (1, false);
                    while !entry.is_empty() {
                        let (id, value) = element(&mut entry)?;
                        match id {
                            0xd7 => number = uint(value)?,
                            0x83 => video = uint(value)? == 1,
                            _ => {}
                        }
                    }
                    if video && number != 0 {
                        video_track = Some(number);
                    }
                }
            }
            CLUSTER => {
                while !body.is_empty() {
                    let (id, mut value) = element(&mut body)?;
                    match id {
                        0xa3 => frame |= video_block(value, video_track)?, // SimpleBlock
                        0xa0 => {
                            while !value.is_empty() {
                                let (0xa1, block) = element(&mut value)? else {
                                    continue;
                                };
                                frame |= video_block(block, video_track)?;
                            }
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }
    Some(frame)
}

fn video_block(mut block: &[u8], video_track: Option<u64>) -> Option<bool> {
    let (track, _) = vint(&mut block, false)?;
    // Relative timecode (2), flags (1), then at least one byte of frame data.
    Some(Some(track) == video_track && block.len() > 3)
}
