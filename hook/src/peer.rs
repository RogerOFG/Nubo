//! Who may serve Nubo's pipe: the rule itself, apart from the Win32 calls that
//! read it (win.rs), so it is unit-tested on every platform.
//!
//! The same account is not enough on Windows: a sandboxed or low-integrity
//! program of the same user (a browser tab's process, something run from a
//! download) can create `\\.\pipe\nubo-<sid>` first and would then be asked to
//! approve every permission. So the server must also run at an integrity level
//! no lower than ours. Anything that can't be read counts as a no: the terminal
//! asks, as if Nubo were closed.

// Off Windows only the tests use this; the named levels document the scale.
#![allow(dead_code)]

/// Windows mandatory integrity levels: the last part of a token's integrity
/// SID (`S-1-16-<level>`).
pub const INTEGRITY_UNTRUSTED: u32 = 0x0000;
pub const INTEGRITY_LOW: u32 = 0x1000;
pub const INTEGRITY_MEDIUM: u32 = 0x2000;
pub const INTEGRITY_HIGH: u32 = 0x3000;
pub const INTEGRITY_SYSTEM: u32 = 0x4000;

/// One end of the pipe, as far as it could be read.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Peer<'a> {
    /// The account, as `S-1-5-21-…`.
    pub sid: Option<&'a str>,
    /// The integrity level (see the constants above).
    pub integrity: Option<u32>,
}

/// True when `server` may hear our events and answer for us: the same account
/// as `us`, at an integrity level at least ours.
pub fn server_trusted(us: &Peer, server: &Peer) -> bool {
    let same_user = matches!((us.sid, server.sid), (Some(a), Some(b)) if !a.is_empty() && a == b);
    let high_enough = matches!((us.integrity, server.integrity), (Some(ours), Some(theirs)) if theirs >= ours);
    same_user && high_enough
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "S-1-5-21-1111111111-2222222222-3333333333-1001";
    const OTHER: &str = "S-1-5-21-1111111111-2222222222-3333333333-1002";

    fn peer(sid: Option<&str>, integrity: Option<u32>) -> Peer<'_> {
        Peer { sid, integrity }
    }

    #[test]
    fn nubo_at_our_level_or_above_is_trusted() {
        let hook = peer(Some(ME), Some(INTEGRITY_MEDIUM));
        assert!(server_trusted(&hook, &peer(Some(ME), Some(INTEGRITY_MEDIUM))));
        assert!(server_trusted(&hook, &peer(Some(ME), Some(INTEGRITY_HIGH))));
        // Medium Plus (0x2100) is above Medium.
        assert!(server_trusted(&hook, &peer(Some(ME), Some(INTEGRITY_MEDIUM + 0x100))));
    }

    #[test]
    fn a_lower_level_of_the_same_user_is_refused() {
        let hook = peer(Some(ME), Some(INTEGRITY_MEDIUM));
        assert!(!server_trusted(&hook, &peer(Some(ME), Some(INTEGRITY_LOW))));
        assert!(!server_trusted(&hook, &peer(Some(ME), Some(INTEGRITY_UNTRUSTED))));
        // Claude Code run as administrator: a Nubo at Medium doesn't answer for it.
        let elevated = peer(Some(ME), Some(INTEGRITY_HIGH));
        assert!(!server_trusted(&elevated, &peer(Some(ME), Some(INTEGRITY_MEDIUM))));
        assert!(server_trusted(&elevated, &peer(Some(ME), Some(INTEGRITY_SYSTEM))));
    }

    #[test]
    fn another_user_or_anything_unread_is_refused() {
        let hook = peer(Some(ME), Some(INTEGRITY_MEDIUM));
        assert!(!server_trusted(&hook, &peer(Some(OTHER), Some(INTEGRITY_HIGH))));
        assert!(!server_trusted(&hook, &peer(None, Some(INTEGRITY_MEDIUM))));
        assert!(!server_trusted(&hook, &peer(Some(ME), None)));
        assert!(!server_trusted(&peer(Some(ME), None), &peer(Some(ME), Some(INTEGRITY_MEDIUM))));
        assert!(!server_trusted(&peer(None, Some(INTEGRITY_MEDIUM)), &peer(None, Some(INTEGRITY_MEDIUM))));
        assert!(!server_trusted(&peer(Some(""), Some(INTEGRITY_MEDIUM)), &peer(Some(""), Some(INTEGRITY_MEDIUM))));
        assert!(!server_trusted(&Peer::default(), &Peer::default()));
    }
}
