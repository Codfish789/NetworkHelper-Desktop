use std::fmt::Write as _;
use std::time::{SystemTime, UNIX_EPOCH};

/// Returns true when a structured log field key represents sensitive credentials or tokens.
pub fn is_sensitive_field_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if matches!(
        lower.as_str(),
        "secret_configured"
            | "secretconfigured"
            | "secret_source"
            | "secretsource"
            | "public_key"
            | "publickey"
            | "ed25519_public_key"
            | "ed25519publickey"
    ) {
        return false;
    }
    const SENSITIVE_TERMS: &[&str] = &[
        "secret", "token", "auth", "password", "passwd", "key", "ticket", "cookie",
    ];
    SENSITIVE_TERMS.iter().any(|term| lower.contains(term))
}

/// Escapes CR/LF, ESC (`\x1b`), and other ASCII control characters to prevent log forging
/// and terminal ANSI escape sequence injection.
pub fn sanitize_log_text(input: &str) -> String {
    if !input
        .bytes()
        .any(|b| b == b'\r' || b == b'\n' || b == 0x1b || b == 0x7f || (b < 0x20 && b != b'\t'))
    {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len() + 16);
    for ch in input.chars() {
        match ch {
            '\r' => out.push_str("\\r"),
            '\n' => out.push_str("\\n"),
            '\x1b' => out.push_str("\\x1b"),
            '\t' => out.push('\t'),
            c if (c as u32) < 0x20 || c == '\x7f' => {
                let _ = write!(&mut out, "\\x{:02x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

/// Redacts `Bearer <token>`, `Basic <b64>`, JSON & Debug-escaped JSON sensitive values,
/// query/kv tokens (`secret=`, `token=`, `ticket=`, `password=`, `authorization=`),
/// and Rust Debug struct fields (`secret: Some("...")`) before storing or persisting logs.
pub fn scrub_secrets(input: &str) -> String {
    let s1 = scrub_auth_scheme_tokens(input, b"bearer");
    let s2 = scrub_auth_scheme_tokens(&s1, b"basic");
    let s3 = scrub_json_secret_values(&s2, false);
    let s4 = scrub_json_secret_values(&s3, true);
    let s5 = scrub_debug_struct_secret_fields(&s4);
    scrub_kv_secret_values(&s5)
}

fn scrub_auth_scheme_tokens(input: &str, scheme: &[u8]) -> String {
    let bytes = input.as_bytes();
    let slen = scheme.len();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i + slen < bytes.len() {
        let prev_boundary = i == 0 || !bytes[i - 1].is_ascii_alphanumeric();
        if prev_boundary
            && bytes[i..i + slen].eq_ignore_ascii_case(scheme)
            && matches!(bytes[i + slen], b' ' | b'\t')
        {
            let mut ws_end = i + slen;
            while ws_end < bytes.len() && matches!(bytes[ws_end], b' ' | b'\t') {
                ws_end += 1;
            }
            let mut tok_end = ws_end;
            while tok_end < bytes.len() {
                let b = bytes[tok_end];
                if b.is_ascii_whitespace()
                    || matches!(
                        b,
                        b'"' | b'\'' | b',' | b';' | b')' | b']' | b'}' | b'\\' | b'&'
                    )
                {
                    break;
                }
                tok_end += 1;
            }
            if tok_end > ws_end {
                out.push_str(&input[copy_from..ws_end]);
                out.push_str("[REDACTED]");
                copy_from = tok_end;
                i = tok_end;
                continue;
            }
        }
        i += 1;
    }

    if copy_from == 0 {
        return input.to_string();
    }
    out.push_str(&input[copy_from..]);
    out
}

const SENSITIVE_VALUE_KEYS: &[&[u8]] = &[
    b"secret",
    b"token",
    b"password",
    b"passwd",
    b"authorization",
    b"ticket",
    b"cookie",
    b"apikey",
    b"api_key",
    b"accesstoken",
    b"access_token",
    b"refreshtoken",
    b"refresh_token",
    b"bearertoken",
    b"bearer_token",
    b"controlsecret",
    b"control_secret",
    b"privatekey",
    b"private_key",
    b"clientsecret",
    b"client_secret",
    b"authtoken",
    b"auth_token",
    b"sessiontoken",
    b"session_token",
];

fn scrub_json_secret_values(input: &str, debug_escaped: bool) -> String {
    let bytes = input.as_bytes();
    let q: &[u8] = if debug_escaped { b"\\\"" } else { b"\"" };
    let qlen = q.len();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i + qlen * 2 < bytes.len() {
        if bytes[i..].starts_with(q) {
            let key_start = i + qlen;
            let mut matched_key_end = None;
            for &key in SENSITIVE_VALUE_KEYS {
                let after_key = key_start + key.len();
                if after_key + qlen <= bytes.len()
                    && bytes[key_start..after_key].eq_ignore_ascii_case(key)
                    && bytes[after_key..after_key + qlen] == *q
                {
                    matched_key_end = Some(after_key + qlen);
                    break;
                }
            }
            if let Some(mut j) = matched_key_end {
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b':' {
                    j += 1;
                    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j + qlen <= bytes.len() && bytes[j..j + qlen] == *q {
                        let val_start = j + qlen;
                        let mut val_end = val_start;
                        if debug_escaped {
                            while val_end < bytes.len() {
                                if bytes[val_end..].starts_with(b"\\\\") {
                                    val_end += 2;
                                    continue;
                                }
                                if bytes[val_end..].starts_with(b"\\\"") {
                                    break;
                                }
                                val_end += 1;
                            }
                        } else {
                            let mut escaped = false;
                            while val_end < bytes.len() {
                                let b = bytes[val_end];
                                if escaped {
                                    escaped = false;
                                } else if b == b'\\' {
                                    escaped = true;
                                } else if b == b'"' {
                                    break;
                                }
                                val_end += 1;
                            }
                        }
                        if val_end > val_start {
                            out.push_str(&input[copy_from..val_start]);
                            out.push_str("[REDACTED]");
                            copy_from = val_end;
                            i = val_end.saturating_add(qlen).min(bytes.len());
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if copy_from == 0 {
        return input.to_string();
    }
    out.push_str(&input[copy_from..]);
    out
}

fn scrub_debug_struct_secret_fields(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i < bytes.len() {
        let prev_boundary =
            i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if prev_boundary {
            let mut matched_end = None;
            for &key in SENSITIVE_VALUE_KEYS {
                let end = i + key.len();
                if end < bytes.len() && bytes[i..end].eq_ignore_ascii_case(key) {
                    matched_end = Some(end);
                    break;
                }
            }
            if let Some(mut j) = matched_end {
                while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b':' {
                    j += 1;
                    while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                        j += 1;
                    }
                    if j + 5 <= bytes.len() && &bytes[j..j + 5] == b"Some(" {
                        j += 5;
                        while j < bytes.len() && matches!(bytes[j], b' ' | b'\t') {
                            j += 1;
                        }
                    }
                    if j < bytes.len() && bytes[j] == b'"' {
                        let val_start = j + 1;
                        let mut val_end = val_start;
                        let mut escaped = false;
                        while val_end < bytes.len() {
                            let b = bytes[val_end];
                            if escaped {
                                escaped = false;
                            } else if b == b'\\' {
                                escaped = true;
                            } else if b == b'"' {
                                break;
                            }
                            val_end += 1;
                        }
                        if val_end > val_start {
                            out.push_str(&input[copy_from..val_start]);
                            out.push_str("[REDACTED]");
                            copy_from = val_end;
                            i = val_end.saturating_add(1).min(bytes.len());
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if copy_from == 0 {
        return input.to_string();
    }
    out.push_str(&input[copy_from..]);
    out
}

fn scrub_kv_secret_values(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    let mut copy_from = 0usize;

    while i < bytes.len() {
        let prev_boundary =
            i == 0 || !(bytes[i - 1].is_ascii_alphanumeric() || bytes[i - 1] == b'_');
        if prev_boundary {
            let mut matched_eq = None;
            for &key in SENSITIVE_VALUE_KEYS {
                let end = i + key.len();
                if end < bytes.len()
                    && bytes[i..end].eq_ignore_ascii_case(key)
                    && bytes[end] == b'='
                {
                    matched_eq = Some(end + 1);
                    break;
                }
            }
            if let Some(val_start) = matched_eq {
                if val_start < bytes.len() {
                    if matches!(bytes[val_start], b'"' | b'\'') {
                        let quote = bytes[val_start];
                        let inner_start = val_start + 1;
                        let mut val_end = inner_start;
                        let mut escaped = false;
                        while val_end < bytes.len() {
                            let b = bytes[val_end];
                            if escaped {
                                escaped = false;
                            } else if b == b'\\' {
                                escaped = true;
                            } else if b == quote {
                                break;
                            }
                            val_end += 1;
                        }
                        if val_end > inner_start {
                            out.push_str(&input[copy_from..inner_start]);
                            out.push_str("[REDACTED]");
                            copy_from = val_end;
                            i = val_end.saturating_add(1).min(bytes.len());
                            continue;
                        }
                    } else {
                        let mut val_end = val_start;
                        while val_end < bytes.len() {
                            let b = bytes[val_end];
                            if b.is_ascii_whitespace()
                                || matches!(
                                    b,
                                    b'&' | b';' | b',' | b'"' | b'\'' | b')' | b']' | b'}' | b'#'
                                )
                            {
                                break;
                            }
                            val_end += 1;
                        }
                        if val_end > val_start {
                            out.push_str(&input[copy_from..val_start]);
                            out.push_str("[REDACTED]");
                            copy_from = val_end;
                            i = val_end;
                            continue;
                        }
                    }
                }
            }
        }
        i += 1;
    }

    if copy_from == 0 {
        return input.to_string();
    }
    out.push_str(&input[copy_from..]);
    out
}

/// Formats a `SystemTime` as a UTC RFC 3339 timestamp with millisecond precision (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_utc_timestamp(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    format_unix_millis(dur.as_secs(), dur.subsec_millis())
}

/// Formats Unix seconds and milliseconds as UTC RFC 3339 (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_unix_millis(secs: u64, millis: u32) -> String {
    let days = (secs / 86_400) as i64;
    let secs_of_day = secs % 86_400;
    let hour = secs_of_day / 3_600;
    let min = (secs_of_day % 3_600) / 60;
    let sec = secs_of_day % 60;

    // Civil date from days since 1970-01-01 (Howard Hinnant algorithm).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, m, d, hour, min, sec, millis
    )
}

/// Formats a `SystemTime` as a filename-safe compact UTC timestamp (`YYYYMMDDTHHMMSSmmmZ`).
pub fn format_utc_compact_stamp(now: SystemTime) -> String {
    let dur = now.duration_since(UNIX_EPOCH).unwrap_or_default();
    let rfc = format_unix_millis(dur.as_secs(), dur.subsec_millis());
    rfc.chars().filter(|c| c.is_ascii_alphanumeric()).collect()
}
