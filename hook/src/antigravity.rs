//! Extract just the final public reply from Antigravity's local Stop transcript.
use serde_json::{Map, Value};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const TAIL_BYTES: u64 = 256 * 1024;
const VARIANTS: &[&str] = &["antigravity", "antigravity-cli", "antigravity-ide"];

pub struct StopTranscript {
    path: String,
    conversation: String,
    prompt: Option<String>,
}

impl StopTranscript {
    pub fn take(map: &mut Map<String, Value>, event: &str) -> Option<Self> {
        let path = map.remove("transcriptPath");
        if event != "Stop" {
            return None;
        }
        let prompt = map.remove("lastUserInput");
        if map.get("fullyIdle").and_then(Value::as_bool) == Some(false)
            || matches!(
                map.get("terminationReason").and_then(Value::as_str),
                Some("ERROR" | "USER_CANCELED")
            )
            || ["last_assistant_message", "message"]
                .into_iter()
                .any(|key| {
                    map.get(key)
                        .and_then(Value::as_str)
                        .is_some_and(|s| !s.trim().is_empty())
                })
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
            path: path?.as_str()?.into(),
            conversation: conversation.into(),
            prompt: prompt.and_then(|value| value.as_str().map(str::to_owned)),
        })
    }

    fn expected_path(&self, home: &Path) -> Option<PathBuf> {
        let path = Path::new(&self.path);
        let expanded = path.strip_prefix("~").map(|rest| home.join(rest)).ok();
        let supplied = expanded.as_deref().unwrap_or(path);
        VARIANTS.iter().find_map(|variant| {
            let expected = home
                .join(".gemini")
                .join(variant)
                .join("brain")
                .join(&self.conversation)
                .join(".system_generated")
                .join("logs")
                .join("transcript.jsonl");
            (expected == supplied).then_some(expected)
        })
    }

    pub fn final_reply(&self) -> Option<String> {
        let home = std::env::home_dir()?;
        let expected = self.expected_path(&home)?;
        let resolved = expected.canonicalize().ok()?;
        // Match the session's own log under the canonical home, including when
        // a transcript or its parent directories were replaced with a link.
        if resolved
            != home
                .canonicalize()
                .ok()?
                .join(expected.strip_prefix(&home).ok()?)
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
        last_turn_reply(bytes, self.prompt.as_deref())
    }
}

fn last_turn_reply(bytes: &[u8], prompt: Option<&str>) -> Option<String> {
    let prompt = prompt.map(str::trim).filter(|text| !text.is_empty());
    let mut current_turn = false;
    let mut reply = None;
    for line in bytes.split(|&byte| byte == b'\n') {
        let Ok(step) = serde_json::from_slice::<Value>(line) else {
            continue;
        };
        match step["type"].as_str() {
            Some("USER_INPUT") => {
                current_turn = prompt.is_none_or(|prompt| {
                    step["content"]
                        .as_str()
                        .is_some_and(|content| content.contains(prompt))
                });
                reply = None;
            }
            Some("PLANNER_RESPONSE")
                if current_turn && step["source"] == "MODEL" && step["status"] == "DONE" =>
            {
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

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const CONVERSATION: &str = "ec33ebf9-0cba-4100-8142-c61503f6c587";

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
