use super::execute_tool;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::json;
use std::fs;

// Minimal container structures. No codec, decoder, or real recordings are needed.
const MP4: &[u8] = b"\0\0\0\x14ftypisom\0\0\0\0mp42\
    \0\0\0\x2cmoov\0\0\0\x24trak\0\0\0\x1cmdia\0\0\0\x14hdlr\0\0\0\0\0\0\0\0vide\
    \0\0\0\x09mdat\x01";
const WEBM: &[u8] = b"\x1a\x45\xdf\xa3\x87\x42\x82\x84webm\
    \x18\x53\x80\x67\xff\x16\x54\xae\x6b\x85\xae\x83\x83\x81\x01\
    \x1f\x43\xb6\x75\x87\xa3\x85\x81\x00\x00\x80\x01";

#[tokio::test]
async fn read_video_delivers_one_binary_part_and_no_text_mirror() {
    let dir = tempfile::tempdir().unwrap();
    for (name, bytes, mime) in [
        ("clip.MP4", MP4, "video/mp4"),
        ("clip.webm", WEBM, "video/webm"),
    ] {
        fs::write(dir.path().join(name), bytes).unwrap();
        let result =
            execute_tool(Some(dir.path()), None, "Read", &json!({"path":name}), 5_000).await;
        assert!(result.ok, "{name}: {:?}", result.error_code);
        let value = result.content;
        assert_eq!(value["path"], name);
        assert_eq!(value["fileBytes"], bytes.len());
        assert!(value["text"].as_str().unwrap().contains(name));
        let data = STANDARD.encode(bytes);
        assert_eq!(value["videos"], json!([{"mimeType":mime, "data":data}]));
        assert_eq!(value.to_string().matches(&data).count(), 1);
    }
}

#[tokio::test]
async fn read_video_rejects_spoofed_truncated_and_audio_only_containers() {
    let dir = tempfile::tempdir().unwrap();
    let mut audio_mp4 = MP4.to_vec();
    audio_mp4[60..64].copy_from_slice(b"soun");
    let mut audio_webm = WEBM.to_vec();
    audio_webm[26] = 2;
    let mut bad_box_size = MP4.to_vec();
    bad_box_size[28..32].copy_from_slice(&u32::MAX.to_be_bytes());
    let mut fake_video_handler = MP4.to_vec();
    fake_video_handler[48..52].copy_from_slice(b"free");
    let mut missing_frame = WEBM.to_vec();
    missing_frame[32] = 0xec; // Void instead of SimpleBlock.
    let mut other_format = WEBM.to_vec();
    other_format[8..12].copy_from_slice(b"fake");
    for (name, bytes) in [
        ("fake.mp4", b"plain text".as_slice()),
        ("empty.webm", &[]),
        ("header.mp4", &MP4[..20]),
        ("short.mp4", &MP4[..MP4.len() - 1]),
        ("audio.mp4", &audio_mp4),
        ("audio.webm", &audio_webm),
        ("bad-box.mp4", &bad_box_size),
        ("spoof.mp4", &fake_video_handler),
        ("empty-cluster.webm", &missing_frame),
        ("bad-doc.webm", &other_format),
        ("short.webm", &WEBM[..WEBM.len() - 1]),
        ("wrong.webm", MP4),
        ("wrong.mp4", WEBM),
    ] {
        fs::write(dir.path().join(name), bytes).unwrap();
        let result =
            execute_tool(Some(dir.path()), None, "Read", &json!({"path":name}), 5_000).await;
        assert_eq!(
            result.error_code.as_deref(),
            Some("TOOL_BINARY_CONTENT"),
            "{name}"
        );
    }
}

#[tokio::test]
async fn read_video_enforces_limit_before_inlining() {
    let dir = tempfile::tempdir().unwrap();
    let file = fs::File::create(dir.path().join("large.mp4")).unwrap();
    file.set_len(8 * 1024 * 1024 + 1).unwrap();
    let result = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &json!({"path":"large.mp4"}),
        5_000,
    )
    .await;
    assert_eq!(result.error_code.as_deref(), Some("TOOL_FAILED"));
    assert!(!result.ok);
    assert!(result.content.to_string().contains("8388608"));
}

#[tokio::test]
async fn read_video_respects_the_existing_workspace_scratch_and_denylist_gate() {
    let dir = tempfile::tempdir().unwrap();
    let scratch = tempfile::tempdir().unwrap();
    let path = scratch.path().join("clip.mp4");
    fs::write(&path, MP4).unwrap();
    let args = json!({"path":path});
    let denied = execute_tool(Some(dir.path()), None, "Read", &args, 5_000).await;
    assert_eq!(denied.error_code.as_deref(), Some("PATH_OUTSIDE_WORKSPACE"));
    let allowed = execute_tool(Some(dir.path()), Some(scratch.path()), "Read", &args, 5_000).await;
    assert_eq!(allowed.content["videos"][0]["mimeType"], "video/mp4");
    let external = super::execute_tool_with_path_access(
        Some(dir.path()),
        None,
        "Read",
        &args,
        super::ToolExecutionOptions {
            timeout_ms: None,
            bash_options: None,
            allow_external_paths: true,
            hashline: None,
            visualization_root: None,
            write_scope: None,
        },
    )
    .await;
    assert_eq!(external.error_code.as_deref(), Some("TOOL_BINARY_CONTENT"));
    fs::write(dir.path().join(".env.mp4"), MP4).unwrap();
    let sensitive = execute_tool(
        Some(dir.path()),
        None,
        "Read",
        &json!({"path":".env.mp4"}),
        5_000,
    )
    .await;
    assert_eq!(
        sensitive.error_code.as_deref(),
        Some("WORKSPACE_PATH_DENIED")
    );
}
