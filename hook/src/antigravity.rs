//! Extract just the final public reply from Antigravity's local Stop transcript.
use serde_json::{Map, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const TAIL_BYTES: u64 = 256 * 1024;
const VARIANTS: &[&str] = &["antigravity", "antigravity-cli", "antigravity-ide"];

pub struct StopTranscript {
    path: Option<String>,
    conversation: String,
    prompt: Option<String>,
}

impl StopTranscript {
    pub fn take(map: &mut Map<String, Value>, event: &str) -> Option<Self> {
        let path = map.remove("transcriptPath").or_else(|| map.remove("transcript_path"));
        if event != "Stop" {
            return None;
        }
        let prompt = map.remove("lastUserInput");
        if map.get("fullyIdle").and_then(Value::as_bool) == Some(false)
            || matches!(
                map.get("terminationReason").and_then(Value::as_str),
                Some("ERROR" | "USER_CANCELED")
            )
        {
            return None;
        }
        let conversation = map
            .get("conversationId")
            .or_else(|| map.get("session_id"))?
            .as_str()?;
        if conversation.len() != 36
            || !conversation.bytes().enumerate().all(|(index, byte)| {
                if matches!(index, 8 | 13 | 18 | 23) {
                    byte == b'-'
                } else {
                    byte.is_ascii_hexdigit()
                }
            })
        {
            return None;
        }
        Some(Self {
            path: path.and_then(|path| path.as_str().map(str::to_owned)),
            conversation: conversation.into(),
            prompt: prompt.and_then(|value| value.as_str().map(str::to_owned)),
        })
    }

    fn expected_path(&self, home: &Path) -> Option<PathBuf> {
        let supplied = self.path.as_deref().map(Path::new);
        let expanded = supplied.and_then(|path| path.strip_prefix("~").map(|rest| home.join(rest)).ok());
        let supplied = expanded.as_deref().or(supplied);
        if supplied.is_none() {
            for variant in VARIANTS {
                let logs = home.join(".gemini").join(variant).join("brain").join(&self.conversation).join(".system_generated").join("logs");
                for name in ["transcript.jsonl", "transcript_full.jsonl"] {
                    let path = logs.join(name);
                    if path.is_file() { return Some(path); }
                }
            }
        }
        VARIANTS.iter().find_map(|variant| {
            let logs = home
                .join(".gemini")
                .join(variant)
                .join("brain")
                .join(&self.conversation)
                .join(".system_generated")
                .join("logs");
            ["transcript.jsonl", "transcript_full.jsonl"].into_iter().find_map(|name| {
                let expected = logs.join(name);
                let matches = supplied.is_none() && name == "transcript.jsonl" || supplied.is_some_and(|path|
                    expected == path || expected.canonicalize().ok().zip(path.canonicalize().ok()).is_some_and(|(a,b)| a == b));
                matches.then_some(expected)
            })
        })
    }

    pub fn final_reply(&self) -> Option<String> {
        let home = std::env::home_dir()?;
        let expected = self.expected_path(&home)?;
        // Stop and the transcript writer can run at the same time. Retry only
        // when no final public answer is available; keep normal hooks fast.
        for attempt in 0..4 {
            if let Some(text) = self.read_reply(&home, &expected) { return Some(text); }
            if attempt < 3 { std::thread::sleep(std::time::Duration::from_millis(50)); }
        }
        None
    }

    fn read_reply(&self, home: &Path, expected: &Path) -> Option<String> {
        let resolved = expected.canonicalize().ok()?;
        // Match the session's own log under the canonical home, including when
        // a transcript or its parent directories were replaced with a link.
        if resolved
            != home
                .canonicalize()
                .ok()?
                .join(expected.strip_prefix(home).ok()?)
        {
            return None;
        }
        let mut file = File::open(resolved).ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() {
            return None;
        }
        let offset = metadata.len().saturating_sub(TAIL_BYTES);
        file.seek(SeekFrom::Start(offset)).ok()?;
        let mut bytes = Vec::new();
        file.take(TAIL_BYTES).read_to_end(&mut bytes).ok()?;
        let bytes = if offset == 0 {
            &bytes[..]
        } else {
            &bytes[bytes.iter().position(|&b| b == b'\n')? + 1..]
        };
        last_turn_reply_tail(bytes, self.prompt.as_deref(), offset > 0)
    }
}

#[cfg(test)]
fn last_turn_reply(bytes: &[u8], prompt: Option<&str>) -> Option<String> {
    last_turn_reply_tail(bytes, prompt, false)
}

fn last_turn_reply_tail(bytes: &[u8], prompt: Option<&str>, partial: bool) -> Option<String> {
    let prompt = prompt.map(request_text).filter(|text| !text.is_empty());
    // The input can be farther back than the bounded tail in a long turn.
    // A later USER_INPUT still resets this, so a newer turn never inherits an answer.
    let mut current_turn = partial;
    let mut reply = None;
    for line in bytes.split(|&byte| byte == b'\n') {
        let Ok(step) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        match step["type"].as_str() {
            Some("USER_INPUT") => {
                current_turn = prompt.as_ref().is_none_or(|prompt| {
                    step["content"]
                        .as_str()
                        .is_some_and(|content| request_text(content).contains(prompt))
                });
                reply = None;
            }
            Some("PLANNER_RESPONSE") if current_turn && step["source"] == "MODEL" =>
            {
                // A preceding progress message is not the final answer when a
                // newer planner step is still running or invokes another tool.
                reply = None;
                if step["status"] != "DONE" || step["tool_calls"].as_array().is_some_and(|calls| !calls.is_empty()) { continue; }
                if let Some(text) = step["content"]
                    .as_str()
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                {
                    let mut text = text.to_owned();
                    super::cut(&mut text, super::MAX_FIELD_LEN);
                    reply = Some(text);
                }
            }
            _ => {}
        }
    }
    reply
}

fn request_text(text: &str) -> String {
    // Context metadata (timestamps, IDE state) can differ between the Stop
    // event and the log. Match the actual user request, not that wrapper.
    let text = text.split_once("<USER_REQUEST>").and_then(|(_, rest)| rest.split_once("</USER_REQUEST>").map(|(request, _)| request)).unwrap_or(text);
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CONVERSATION: &str = "ec33ebf9-0cba-4100-8142-c61503f6c587";

    #[test]
    fn a_long_turn_tail_keeps_its_public_reply_but_a_new_input_invalidates_it() {
        let tail = br#"{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Public answer","thinking":"Private reasoning"}"#;
        assert_eq!(last_turn_reply_tail(tail, Some("Earlier input outside the tail"), true).as_deref(), Some("Public answer"));
        assert!(last_turn_reply(tail, Some("Earlier input outside the tail")).is_none());
        let next = [tail.as_slice(), b"\n", br#"{"type":"USER_INPUT","content":"New request"}"#].concat();
        assert!(last_turn_reply_tail(&next, Some("Earlier input outside the tail"), true).is_none());
        let spaced = br#"{"type":"USER_INPUT","content":"<USER_REQUEST>Hello   world</USER_REQUEST>"}
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Reply"}"#;
        assert_eq!(last_turn_reply(spaced, Some("Hello\nworld")).as_deref(), Some("Reply"));
    }

    #[test]
    fn extracts_answers_for_tool_and_text_only_turns() {
        let tool_turn = br#"
{"type":"USER_INPUT","content":"<USER_REQUEST>Improve the map</USER_REQUEST>"}
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":""}
{"type":"GENERIC","source":"MODEL","status":"DONE","content":"Tool output"}
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Fixed the map.","thinking":"Private reasoning"}
"#;
        let text_turn = br#"
{"type":"USER_INPUT","content":"<USER_REQUEST>Could we use Google Maps?</USER_REQUEST>"}
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Yes, the current layers can be kept."}
"#;
        assert_eq!(
            last_turn_reply(tool_turn, Some("Improve the map")).as_deref(),
            Some("Fixed the map.")
        );
        let both = [tool_turn.as_slice(), text_turn.as_slice()].concat();
        assert_eq!(
            last_turn_reply(&both, Some("Could we use Google Maps?")).as_deref(),
            Some("Yes, the current layers can be kept.")
        );
        assert_eq!(last_turn_reply(&both, Some("Improve the map")), None);
        assert_eq!(
            last_turn_reply(tool_turn, Some("Could we use Google Maps?")),
            None
        );
        let unfinished = [
            both.as_slice(),
            br#"{"type":"USER_INPUT","content":"New turn"}"#,
        ]
        .concat();
        assert_eq!(last_turn_reply(&unfinished, Some("New turn")), None);
    }

    #[test]
    fn an_intermediate_planner_message_never_replaces_the_final_answer() {
        let progress = br#"{"type":"USER_INPUT","content":"Fix this"}
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"I will check it."}
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Running checks","tool_calls":[{"name":"run_command"}]}"#;
        assert!(last_turn_reply(progress, Some("Fix this")).is_none());
        let finished = [progress.as_slice(), b"\n", br#"{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Fixed and verified.","thinking":"Never expose this"}"#].concat();
        assert_eq!(last_turn_reply(&finished, Some("Fix this")).as_deref(), Some("Fixed and verified."));
    }

    #[test]
    fn context_metadata_changes_do_not_hide_the_current_reply() {
        let log = br#"{"type":"USER_INPUT","content":"<USER_REQUEST>Fix the map</USER_REQUEST><ADDITIONAL_METADATA>Earlier time</ADDITIONAL_METADATA>"}
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Fixed the map."}"#;
        let prompt = "<USER_REQUEST>Fix the map</USER_REQUEST><ADDITIONAL_METADATA>Later time</ADDITIONAL_METADATA>";
        assert_eq!(last_turn_reply(log, Some(prompt)).as_deref(), Some("Fixed the map."));
        assert!(last_turn_reply(log, Some("A different request")).is_none());
    }

    #[test]
    fn generic_stop_messages_and_missing_paths_still_resolve_the_public_transcript() {
        let home = std::env::temp_dir();
        for field in ["message", "last_assistant_message"] {
            let mut payload = json!({"conversationId":CONVERSATION,"fullyIdle":true, field:"Session finished"}).as_object().unwrap().clone();
            let log = StopTranscript::take(&mut payload, "Stop").unwrap();
            assert_eq!(log.expected_path(&home), Some(home.join(".gemini/antigravity/brain").join(CONVERSATION).join(".system_generated/logs/transcript.jsonl")));
        }
        let full = home.join(".gemini/antigravity/brain").join(CONVERSATION).join(".system_generated/logs/transcript_full.jsonl");
        let mut payload = json!({"conversationId":CONVERSATION,"transcript_path":full}).as_object().unwrap().clone();
        assert_eq!(StopTranscript::take(&mut payload, "Stop").unwrap().expected_path(&home), Some(full));
    }

    #[test]
    fn reads_only_the_public_reply_from_a_real_log_file() {
        let home = std::env::temp_dir().join(format!("nubo-agy-test-{}-{}", std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
        let path = home.join(".gemini/antigravity/brain").join(CONVERSATION).join(".system_generated/logs/transcript.jsonl");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, br#"{"type":"USER_INPUT","content":"Hello"}
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"Public answer","thinking":"Private reasoning"}"#).unwrap();
        let log = StopTranscript { path:None,conversation:CONVERSATION.into(),prompt:Some("Hello".into()) };
        assert_eq!(log.read_reply(&home, &path).as_deref(), Some("Public answer"));
        assert_eq!(home.parent(), Some(std::env::temp_dir().as_path()));
        assert!(home.file_name().unwrap().to_string_lossy().starts_with("nubo-agy-test-"));
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn only_accepts_the_conversations_own_known_log_path() {
        let home = std::env::temp_dir();
        let own = home
            .join(".gemini")
            .join("antigravity")
            .join("brain")
            .join(CONVERSATION)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let payload =
            json!({"conversationId": CONVERSATION, "transcriptPath": own, "fullyIdle": true });
        let mut input = payload.as_object().unwrap().clone();
        let log = StopTranscript::take(&mut input, "Stop").unwrap();
        assert_eq!(log.expected_path(&home), Some(own));
        assert!(!input.contains_key("transcriptPath"));
        let mut other = payload.as_object().unwrap().clone();
        other["transcriptPath"] = json!(home.join("another.jsonl"));
        assert!(StopTranscript::take(&mut other, "Stop")
            .unwrap()
            .expected_path(&home)
            .is_none());
        let mut non_idle = payload.as_object().unwrap().clone();
        non_idle["fullyIdle"] = json!(false);
        assert!(StopTranscript::take(&mut non_idle, "Stop").is_none());
    }
}
