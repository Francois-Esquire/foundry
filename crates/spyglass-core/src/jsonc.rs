use std::fmt;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsoncError {
    UnterminatedBlockComment,
    InvalidUtf8,
}

impl fmt::Display for JsoncError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnterminatedBlockComment => f.write_str("unterminated block comment in JSONC"),
            Self::InvalidUtf8 => f.write_str("invalid UTF-8 in JSONC"),
        }
    }
}

impl std::error::Error for JsoncError {}

pub fn strip_jsonc(raw: &str) -> Result<String, JsoncError> {
    let raw = raw.strip_prefix('\u{FEFF}').unwrap_or(raw);
    let bytes = raw.as_bytes();
    let mut no_comments = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    let mut in_string = false;
    let mut escaped = false;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            no_comments.push(b);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            no_comments.push(b);
            i += 1;
            continue;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'/') {
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' {
                i += 1;
            }
            continue;
        }
        if b == b'/' && bytes.get(i + 1) == Some(&b'*') {
            i += 2;
            let mut closed = false;
            while i + 1 < bytes.len() {
                if bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    i += 2;
                    closed = true;
                    break;
                }
                i += 1;
            }
            if !closed {
                return Err(JsoncError::UnterminatedBlockComment);
            }
            no_comments.push(b' ');
            continue;
        }
        no_comments.push(b);
        i += 1;
    }

    let mut out = Vec::with_capacity(no_comments.len());
    i = 0;
    in_string = false;
    escaped = false;
    while i < no_comments.len() {
        let b = no_comments[i];
        if in_string {
            out.push(b);
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            out.push(b);
            i += 1;
            continue;
        }
        if b == b',' {
            let mut look = i + 1;
            while look < no_comments.len() && no_comments[look].is_ascii_whitespace() {
                look += 1;
            }
            let prev = out.iter().rev().copied().find(|c| !c.is_ascii_whitespace());
            if matches!(no_comments.get(look), Some(b'}' | b']'))
                && !matches!(prev, None | Some(b'{' | b'[' | b','))
            {
                i += 1;
                continue;
            }
        }
        out.push(b);
        i += 1;
    }

    String::from_utf8(out).map_err(|_| JsoncError::InvalidUtf8)
}
