use std::rc::Rc;

use goport_core::ast;
use goport_core::prelude::{Node, NodeFlags, SyntaxKind};
use goport_core::scanner_util::{SkipTriviaOptions, skip_trivia_ex};

#[derive(Clone)]
pub struct FilePositionMap {
    line_starts_utf8: Rc<[usize]>,
    line_starts_utf16: Option<Rc<[usize]>>,
    text_len: usize,
}

impl FilePositionMap {
    pub fn new(text: &str) -> Self {
        let bytes = text.as_bytes();
        let mut line_starts_utf8 = vec![0usize];

        let line_starts_utf16 = if text.is_ascii() {
            let mut i = 0;
            while i < bytes.len() {
                match bytes[i] {
                    b'\r' => {
                        if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                            i += 2;
                        } else {
                            i += 1;
                        }
                        line_starts_utf8.push(i);
                    }
                    b'\n' => {
                        i += 1;
                        line_starts_utf8.push(i);
                    }
                    _ => {
                        i += 1;
                    }
                }
            }
            None
        } else {
            let mut utf16_starts = vec![0usize];
            let mut utf16 = 0usize;
            let mut iter = text.char_indices().peekable();
            while let Some((idx, ch)) = iter.next() {
                utf16 += ch.len_utf16();
                match ch {
                    '\r' => {
                        if let Some(&(_, '\n')) = iter.peek() {
                            iter.next();
                            utf16 += 1;
                            line_starts_utf8.push(idx + 2);
                        } else {
                            line_starts_utf8.push(idx + 1);
                        }
                        utf16_starts.push(utf16);
                    }
                    '\n' | '\u{2028}' | '\u{2029}' => {
                        line_starts_utf8.push(idx + ch.len_utf8());
                        utf16_starts.push(utf16);
                    }
                    _ => {}
                }
            }
            Some(Rc::from(utf16_starts))
        };

        Self {
            line_starts_utf8: Rc::from(line_starts_utf8),
            line_starts_utf16,
            text_len: text.len(),
        }
    }

    fn line_index(&self, clamped: usize) -> usize {
        match self.line_starts_utf8.binary_search(&clamped) {
            Ok(i) => i,
            Err(i) => i.saturating_sub(1),
        }
    }

    pub fn byte_to_utf16(&self, text: &str, byte_pos: usize) -> usize {
        let clamped = byte_pos.min(text.len());
        let Some(line_starts_utf16) = &self.line_starts_utf16 else {
            return clamped;
        };
        let line_idx = self.line_index(clamped);
        let line_start_byte = self.line_starts_utf8[line_idx];
        let line_start_utf16 = line_starts_utf16[line_idx];
        let slice = safe_slice(text, line_start_byte, clamped);
        line_start_utf16 + slice.encode_utf16().count()
    }

    pub fn line_and_column_1based(&self, text: &str, byte_pos: usize) -> (usize, usize) {
        let clamped = byte_pos.min(text.len());
        let line_idx = self.line_index(clamped);
        let line_start_byte = self.line_starts_utf8[line_idx];
        let col_utf16 = if self.line_starts_utf16.is_none() {
            clamped - line_start_byte
        } else {
            safe_slice(text, line_start_byte, clamped)
                .encode_utf16()
                .count()
        };
        (line_idx + 1, col_utf16 + 1)
    }

    pub fn line_1based(&self, byte_pos: usize) -> usize {
        let clamped = byte_pos.min(self.text_len);
        self.line_index(clamped) + 1
    }

    pub fn token_start(&self, text: &str, node: Node) -> usize {
        let raw = usize::try_from(node.pos().max(0))
            .unwrap_or(0)
            .min(text.len());
        if ast::node_is_missing(node) {
            return floor_char_boundary(text, raw);
        }
        let options = if ast::is_js_doc_node(node) || node.kind() == SyntaxKind::JsxText {
            SkipTriviaOptions {
                stop_at_comments: true,
                ..SkipTriviaOptions::default()
            }
        } else {
            SkipTriviaOptions {
                in_js_doc: node.flags().intersects(NodeFlags::JS_DOC),
                ..SkipTriviaOptions::default()
            }
        };
        skip_leading_trivia(text, raw, &options)
    }

    pub fn node_end(&self, node: Node) -> usize {
        usize::try_from(node.end().max(0))
            .unwrap_or(0)
            .min(self.text_len)
    }

    pub fn node_text<'a>(&self, text: &'a str, node: Node) -> &'a str {
        let start = self.token_start(text, node);
        let end = self.node_end(node);
        safe_slice(text, start, end)
    }
}

fn floor_char_boundary(text: &str, idx: usize) -> usize {
    let mut i = idx.min(text.len());
    while i > 0 && !text.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn safe_slice(text: &str, start: usize, end: usize) -> &str {
    let start = floor_char_boundary(text, start);
    let end = floor_char_boundary(text, end);
    if start >= end { "" } else { &text[start..end] }
}

pub(crate) fn skip_leading_trivia(text: &str, pos: usize, options: &SkipTriviaOptions) -> usize {
    let start = floor_char_boundary(text, pos.min(text.len()));
    let (slice, base) = if start == 0 && text.starts_with('\u{FEFF}') {
        (&text[3..], 3)
    } else {
        (text, 0)
    };
    let rel_pos = start.saturating_sub(base);
    let Ok(rel_i32) = i32::try_from(rel_pos) else {
        return start;
    };
    let skipped = skip_trivia_ex(slice, rel_i32, Some(options));
    let rel_out = usize::try_from(skipped.max(0)).unwrap_or(rel_pos);
    (base + rel_out).min(text.len())
}
