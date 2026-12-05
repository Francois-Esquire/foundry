use std::borrow::Cow;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct GitIgnorer {
    root: PathBuf,
    rules: HashMap<String, Option<Vec<IgnoreRule>>>,
    decided: HashMap<String, bool>,
}

impl GitIgnorer {
    #[must_use]
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            rules: HashMap::new(),
            decided: HashMap::new(),
        }
    }

    pub fn is_ignored(&mut self, rel_path: &str, is_dir: bool) -> bool {
        let is_dir = is_dir || rel_path.ends_with('/');
        let normalized = normalize_path(rel_path);
        let trimmed = normalized.as_ref();
        if trimmed.is_empty() {
            return false;
        }

        let cache_key = if is_dir {
            format!("{trimmed}/")
        } else {
            trimmed.to_owned()
        };
        if let Some(&known) = self.decided.get(&cache_key) {
            return known;
        }

        let parent = match trimmed.rfind('/') {
            Some(idx) => &trimmed[..idx],
            None => "",
        };
        if !parent.is_empty() && self.is_ignored(parent, true) {
            self.decided.insert(cache_key, true);
            return true;
        }

        let mut verdict = false;
        let mut dir = parent;
        loop {
            let local_path = if dir.is_empty() {
                trimmed
            } else {
                &trimmed[dir.len() + 1..]
            };
            let outcome = self
                .load_rules_for_dir(dir)
                .and_then(|rules| evaluate_rules(rules, local_path, is_dir));
            if let Some(ignored) = outcome {
                verdict = ignored;
                break;
            }
            if dir.is_empty() {
                break;
            }
            dir = match dir.rfind('/') {
                Some(up) => &dir[..up],
                None => "",
            };
        }

        self.decided.insert(cache_key, verdict);
        verdict
    }

    fn load_rules_for_dir(&mut self, dir: &str) -> Option<&[IgnoreRule]> {
        if !self.rules.contains_key(dir) {
            let mut combined = Vec::new();
            if dir.is_empty() {
                read_git_info_excludes(&self.root, &mut combined);
                let root_ignore = self.root.join(".gitignore");
                read_rules_if_file(&root_ignore, &mut combined);
            } else {
                let ignore_path = self.root.join(dir).join(".gitignore");
                read_rules_if_file(&ignore_path, &mut combined);
            }
            let loaded = if combined.is_empty() {
                None
            } else {
                Some(combined)
            };
            self.rules.insert(dir.to_owned(), loaded);
        }
        self.rules.get(dir).and_then(Option::as_deref)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct IgnoreRule {
    negated: bool,
    dir_only: bool,
    anchored: bool,
    segments: Vec<Segment>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Segment {
    DoubleStar,

    Glob(Vec<Token>),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    Literal(char),
    AnyChar,
    Star,
    CharClass {
        negated: bool,
        items: Vec<ClassItem>,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PosixClass {
    Alnum,
    Alpha,
    Ascii,
    Blank,
    Cntrl,
    Digit,
    Graph,
    Lower,
    Print,
    Punct,
    Space,
    Upper,
    Word,
    Xdigit,
}

impl PosixClass {
    fn matches(self, ch: char) -> bool {
        match self {
            Self::Alnum => ch.is_ascii_alphanumeric(),
            Self::Alpha => ch.is_ascii_alphabetic(),
            Self::Ascii => ch.is_ascii(),
            Self::Blank => matches!(ch, ' ' | '\t'),
            Self::Cntrl => ch.is_ascii_control(),
            Self::Digit => ch.is_ascii_digit(),
            Self::Graph => ch.is_ascii_graphic(),
            Self::Lower => ch.is_ascii_lowercase(),
            Self::Print => ch.is_ascii_graphic() || ch == ' ',
            Self::Punct => ch.is_ascii_punctuation(),
            Self::Space => matches!(ch, ' ' | '\t' | '\n' | '\r' | '\x0B' | '\x0C'),
            Self::Upper => ch.is_ascii_uppercase(),
            Self::Word => ch.is_ascii_alphanumeric() || ch == '_',
            Self::Xdigit => ch.is_ascii_hexdigit(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ClassItem {
    Single(char),
    Range(char, char),
    Posix(PosixClass),
}

impl IgnoreRule {
    fn matches(&self, local_path: &str, is_dir: bool) -> bool {
        if self.dir_only && !is_dir {
            return false;
        }
        if !self.anchored {
            let basename = local_path.rsplit('/').next().unwrap_or(local_path);
            if let [Segment::Glob(tokens)] = self.segments.as_slice() {
                return match_segment_tokens(tokens, basename);
            }
            return match_segments(&self.segments, &[basename]);
        }
        if let [Segment::Glob(tokens)] = self.segments.as_slice() {
            return !local_path.contains('/') && match_segment_tokens(tokens, local_path);
        }
        let path_segments: Vec<&str> = local_path.split('/').collect();
        match_segments(&self.segments, &path_segments)
    }
}

fn resolve_git_path(base: &Path, target: &str) -> PathBuf {
    let path = Path::new(target);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        base.join(path)
    }
}

fn read_git_info_excludes(root: &Path, out: &mut Vec<IgnoreRule>) {
    let dot_git = root.join(".git");
    if dot_git.is_dir() {
        read_rules_if_file(&dot_git.join("info").join("exclude"), out);
        return;
    }
    if !dot_git.is_file() {
        return;
    }
    let Ok(raw) = fs::read_to_string(&dot_git) else {
        return;
    };
    let Some(first_line) = raw.lines().next() else {
        return;
    };
    let Some(rest) = first_line.trim().strip_prefix("gitdir:") else {
        return;
    };
    let gitdir_str = rest.trim();
    if gitdir_str.is_empty() {
        return;
    }
    let gitdir = resolve_git_path(root, gitdir_str);

    if let Ok(common_raw) = fs::read_to_string(gitdir.join("commondir")) {
        let common_str = common_raw.trim();
        if !common_str.is_empty() {
            let commondir = resolve_git_path(&gitdir, common_str);
            read_rules_if_file(&commondir.join("info").join("exclude"), out);
            return;
        }
    }

    read_rules_if_file(&gitdir.join("info").join("exclude"), out);
}

fn read_rules_if_file(path: &Path, out: &mut Vec<IgnoreRule>) {
    if !path.is_file() {
        return;
    }
    if let Ok(raw) = fs::read_to_string(path) {
        out.extend(parse_gitignore(&raw));
    }
}

fn evaluate_rules(rules: &[IgnoreRule], local_path: &str, is_dir: bool) -> Option<bool> {
    let mut outcome = None;
    for rule in rules {
        if rule.matches(local_path, is_dir) {
            outcome = Some(!rule.negated);
        }
    }
    outcome
}

fn normalize_path(rel_path: &str) -> Cow<'_, str> {
    if rel_path.contains('\\') {
        let replaced = rel_path.replace('\\', "/");
        let mut path = replaced.as_str();
        while let Some(rest) = path.strip_prefix("./") {
            path = rest;
        }
        Cow::Owned(path.trim_matches('/').to_owned())
    } else {
        let mut path = rel_path;
        while let Some(rest) = path.strip_prefix("./") {
            path = rest;
        }
        Cow::Borrowed(path.trim_matches('/'))
    }
}

fn parse_gitignore(content: &str) -> Vec<IgnoreRule> {
    let body = content.strip_prefix('\u{FEFF}').unwrap_or(content);
    body.lines().filter_map(parse_rule).collect()
}

fn parse_rule(line: &str) -> Option<IgnoreRule> {
    if line.is_empty() || line.starts_with('#') {
        return None;
    }

    let trimmed = trim_trailing_unescaped_spaces(line);
    if trimmed.is_empty() {
        return None;
    }

    let (negated, rest) = match trimmed.strip_prefix('!') {
        Some(after) => (true, after),
        None => (false, trimmed),
    };
    if rest.is_empty() {
        return None;
    }

    let (dir_only, rest) = match rest.strip_suffix('/') {
        Some(before) => (true, before),
        None => (false, rest),
    };
    if rest.is_empty() {
        return None;
    }

    let anchored = rest.contains('/');
    let pattern = rest.strip_prefix('/').unwrap_or(rest);
    if pattern.is_empty() {
        return None;
    }

    let mut segments = Vec::new();
    for part in pattern.split('/') {
        if part.is_empty() {
            return None;
        }
        if part == "**" {
            if !matches!(segments.last(), Some(Segment::DoubleStar)) {
                segments.push(Segment::DoubleStar);
            }
        } else {
            segments.push(Segment::Glob(parse_segment(part)));
        }
    }
    if segments.is_empty() {
        return None;
    }

    if matches!(segments.last(), Some(Segment::DoubleStar)) {
        segments.pop();
        segments.push(Segment::Glob(vec![Token::Star]));
        segments.push(Segment::DoubleStar);
    }

    Some(IgnoreRule {
        negated,
        dir_only,
        anchored,
        segments,
    })
}

fn trim_trailing_unescaped_spaces(s: &str) -> &str {
    let bytes = s.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1] == b' ' {
        let mut backslashes = 0usize;
        let mut idx = end - 1;
        while idx > 0 && bytes[idx - 1] == b'\\' {
            backslashes += 1;
            idx -= 1;
        }
        if backslashes % 2 == 1 {
            break;
        }
        end -= 1;
    }
    &s[..end]
}

fn parse_segment(segment: &str) -> Vec<Token> {
    let chars: Vec<char> = segment.chars().collect();
    let mut tokens = Vec::new();
    let mut idx = 0;
    while idx < chars.len() {
        match chars[idx] {
            '\\' => {
                if idx + 1 < chars.len() {
                    tokens.push(Token::Literal(chars[idx + 1]));
                    idx += 2;
                } else {
                    tokens.push(Token::Literal('\\'));
                    idx += 1;
                }
            }
            '*' => {
                if tokens.last() != Some(&Token::Star) {
                    tokens.push(Token::Star);
                }
                idx += 1;
            }
            '?' => {
                tokens.push(Token::AnyChar);
                idx += 1;
            }
            '[' => {
                if let Some((class_tok, next_idx)) = parse_char_class(&chars, idx) {
                    tokens.push(class_tok);
                    idx = next_idx;
                } else {
                    tokens.push(Token::Literal('['));
                    idx += 1;
                }
            }
            ch => {
                tokens.push(Token::Literal(ch));
                idx += 1;
            }
        }
    }
    tokens
}

fn parse_char_class(chars: &[char], start: usize) -> Option<(Token, usize)> {
    let mut idx = start + 1;
    if idx >= chars.len() {
        return None;
    }
    let negated = if chars[idx] == '!' || chars[idx] == '^' {
        idx += 1;
        true
    } else {
        false
    };
    let first_item_idx = idx;
    let mut items = Vec::new();
    while idx < chars.len() {
        if chars[idx] == ']' && idx > first_item_idx {
            return Some((Token::CharClass { negated, items }, idx + 1));
        }
        if let Some((posix, next_idx)) = parse_posix_class(chars, idx) {
            items.push(ClassItem::Posix(posix));
            idx = next_idx;
            continue;
        }
        let (ch, next_idx) = parse_class_char(chars, idx);
        idx = next_idx;
        if idx + 1 < chars.len() && chars[idx] == '-' && chars[idx + 1] != ']' {
            idx += 1;
            let (end_ch, after_end) = parse_class_char(chars, idx);
            idx = after_end;
            items.push(ClassItem::Range(ch, end_ch));
        } else {
            items.push(ClassItem::Single(ch));
        }
    }
    None
}

fn parse_posix_class(chars: &[char], idx: usize) -> Option<(PosixClass, usize)> {
    if chars.get(idx) != Some(&'[') || chars.get(idx + 1) != Some(&':') {
        return None;
    }
    let name_start = idx + 2;
    let mut end = name_start;
    while end + 1 < chars.len() {
        if chars[end] == ':' && chars[end + 1] == ']' {
            let name: String = chars[name_start..end].iter().collect();
            let class = match name.as_str() {
                "alnum" => PosixClass::Alnum,
                "alpha" => PosixClass::Alpha,
                "ascii" => PosixClass::Ascii,
                "blank" => PosixClass::Blank,
                "cntrl" => PosixClass::Cntrl,
                "digit" => PosixClass::Digit,
                "graph" => PosixClass::Graph,
                "lower" => PosixClass::Lower,
                "print" => PosixClass::Print,
                "punct" => PosixClass::Punct,
                "space" => PosixClass::Space,
                "upper" => PosixClass::Upper,
                "word" => PosixClass::Word,
                "xdigit" => PosixClass::Xdigit,
                _ => return None,
            };
            return Some((class, end + 2));
        }
        if !chars[end].is_ascii_lowercase() {
            return None;
        }
        end += 1;
    }
    None
}

fn parse_class_char(chars: &[char], idx: usize) -> (char, usize) {
    if chars[idx] == '\\' && idx + 1 < chars.len() {
        (chars[idx + 1], idx + 2)
    } else {
        (chars[idx], idx + 1)
    }
}

fn match_segments(pattern: &[Segment], path: &[&str]) -> bool {
    let mut p_idx = 0usize;
    let mut s_idx = 0usize;
    let mut star_p: Option<usize> = None;
    let mut star_s: usize = 0;

    while s_idx < path.len() {
        match pattern.get(p_idx) {
            Some(Segment::DoubleStar) => {
                star_p = Some(p_idx);
                star_s = s_idx;
                p_idx += 1;
            }
            Some(Segment::Glob(tokens)) if match_segment_tokens(tokens, path[s_idx]) => {
                p_idx += 1;
                s_idx += 1;
            }
            _ => {
                if let Some(sp) = star_p {
                    star_s += 1;
                    s_idx = star_s;
                    p_idx = sp + 1;
                } else {
                    return false;
                }
            }
        }
    }

    while matches!(pattern.get(p_idx), Some(Segment::DoubleStar)) {
        p_idx += 1;
    }
    p_idx == pattern.len()
}

fn next_char(text: &str, byte_idx: usize) -> Option<(char, usize)> {
    let ch = text[byte_idx..].chars().next()?;
    Some((ch, byte_idx + ch.len_utf8()))
}

fn matches_char_class(negated: bool, items: &[ClassItem], ch: char) -> bool {
    let matched = items.iter().any(|item| match *item {
        ClassItem::Single(c) => ch.eq_ignore_ascii_case(&c),
        ClassItem::Range(start, end) => {
            (start..=end).contains(&ch)
                || (ch.is_ascii_alphabetic()
                    && ((start..=end).contains(&ch.to_ascii_lowercase())
                        || (start..=end).contains(&ch.to_ascii_uppercase())))
        }
        ClassItem::Posix(posix) => posix.matches(ch),
    });
    if negated { !matched } else { matched }
}

fn match_segment_tokens(tokens: &[Token], text: &str) -> bool {
    let mut t_idx = 0usize;
    let mut b_idx = 0usize;
    let mut star_t: Option<usize> = None;
    let mut star_b: usize = 0;

    while b_idx < text.len() {
        if let Some(tok) = tokens.get(t_idx) {
            match tok {
                Token::Star => {
                    star_t = Some(t_idx);
                    star_b = b_idx;
                    t_idx += 1;
                    continue;
                }
                Token::Literal(expected) => {
                    let Some((ch, next_b)) = next_char(text, b_idx) else {
                        break;
                    };
                    if ch.eq_ignore_ascii_case(expected) {
                        t_idx += 1;
                        b_idx = next_b;
                        continue;
                    }
                }
                Token::AnyChar => {
                    let Some((_, next_b)) = next_char(text, b_idx) else {
                        break;
                    };
                    t_idx += 1;
                    b_idx = next_b;
                    continue;
                }
                Token::CharClass { negated, items } => {
                    let Some((ch, next_b)) = next_char(text, b_idx) else {
                        break;
                    };
                    if matches_char_class(*negated, items, ch) {
                        t_idx += 1;
                        b_idx = next_b;
                        continue;
                    }
                }
            }
        }
        if let Some(st) = star_t {
            let Some((_, next_star_b)) = next_char(text, star_b) else {
                return false;
            };
            star_b = next_star_b;
            b_idx = star_b;
            t_idx = st + 1;
        } else {
            return false;
        }
    }

    while matches!(tokens.get(t_idx), Some(Token::Star)) {
        t_idx += 1;
    }
    t_idx == tokens.len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::TempDirGuard;

    #[test]
    fn root_gitignore_patterns_globs_and_negation() {
        let temp = TempDirGuard::new("root");
        temp.write(
            ".gitignore",
            "# comment line\r\n\
             \r\n\
             *.log   \r\n\
             !important.log\r\n\
             target/\r\n\
             .worktrees/\r\n\
             /root-only.ts\r\n\
             **/solo.ts\r\n\
             **/generated/**\r\n\
             a/**/b\r\n\
             [a-c]?.ts\r\n\
             [!0-9].txt\r\n\
             \\#literal-hash\r\n\
             \\!literal-bang\r\n\
             trailing\\   \r\n\
             .agents/*\r\n\
             !.agents/plugins\r\n\
             !.agents/plugins/**\r\n",
        );

        let mut ignorer = GitIgnorer::new(temp.path.clone());

        assert!(ignorer.is_ignored("debug.log", false));
        assert!(ignorer.is_ignored("packages/a/debug.log", false));
        assert!(!ignorer.is_ignored("important.log", false));
        assert!(!ignorer.is_ignored("packages/a/important.log", false));

        assert!(ignorer.is_ignored("target", true));
        assert!(ignorer.is_ignored("target/debug/app", false));
        assert!(ignorer.is_ignored("crates/foo/target", true));
        assert!(!ignorer.is_ignored("target", false));
        assert!(ignorer.is_ignored(".worktrees", true));
        assert!(ignorer.is_ignored(".worktrees/feat/src/index.ts", false));

        assert!(ignorer.is_ignored("root-only.ts", false));
        assert!(!ignorer.is_ignored("packages/core/root-only.ts", false));

        assert!(ignorer.is_ignored("solo.ts", false));
        assert!(ignorer.is_ignored("packages/a/solo.ts", false));
        assert!(ignorer.is_ignored("packages/a/b/solo.ts", false));

        assert!(!ignorer.is_ignored("generated", true));
        assert!(ignorer.is_ignored("generated/schema.ts", false));
        assert!(!ignorer.is_ignored("packages/a/generated", true));
        assert!(ignorer.is_ignored("packages/a/generated/sub", true));
        assert!(ignorer.is_ignored("packages/a/generated/sub/file.ts", false));

        assert!(ignorer.is_ignored("a/b", false));
        assert!(ignorer.is_ignored("a/x/b", false));
        assert!(ignorer.is_ignored("a/x/y/b", false));
        assert!(!ignorer.is_ignored("z/a/b", false));

        assert!(ignorer.is_ignored("a1.ts", false));
        assert!(ignorer.is_ignored("dir/cz.ts", false));
        assert!(!ignorer.is_ignored("d1.ts", false));
        assert!(!ignorer.is_ignored("a12.ts", false));
        assert!(ignorer.is_ignored("x.txt", false));
        assert!(!ignorer.is_ignored("5.txt", false));

        assert!(ignorer.is_ignored("#literal-hash", false));
        assert!(ignorer.is_ignored("!literal-bang", false));
        assert!(ignorer.is_ignored("trailing ", false));
        assert!(!ignorer.is_ignored("trailing", false));
        assert!(!ignorer.is_ignored("# comment line", false));

        assert!(!ignorer.is_ignored(".agents", true));
        assert!(ignorer.is_ignored(".agents/skills", true));
        assert!(ignorer.is_ignored(".agents/skills/foo.md", false));
        assert!(!ignorer.is_ignored(".agents/plugins", true));
        assert!(!ignorer.is_ignored(".agents/plugins/demo", true));
        assert!(!ignorer.is_ignored(".agents/plugins/demo/index.ts", false));
    }

    #[test]
    fn nested_gitignore_overrides_parent_rules() {
        let temp = TempDirGuard::new("nested");
        temp.write(".gitignore", "*.log\n*.generated.ts\n");
        temp.write(
            "apps/web/.gitignore",
            "!keep.log\n/local-only.tmp\ncache/\n",
        );
        temp.write("apps/web/sub/.gitignore", "!schema.generated.ts\n");

        let mut ignorer = GitIgnorer::new(temp.path.clone());

        assert!(!ignorer.is_ignored("apps/web/keep.log", false));
        assert!(ignorer.is_ignored("apps/web/other.log", false));
        assert!(ignorer.is_ignored("keep.log", false));

        assert!(!ignorer.is_ignored("apps/web/sub/schema.generated.ts", false));
        assert!(ignorer.is_ignored("apps/web/schema.generated.ts", false));

        assert!(ignorer.is_ignored("apps/web/local-only.tmp", false));
        assert!(!ignorer.is_ignored("apps/web/sub/local-only.tmp", false));

        assert!(ignorer.is_ignored("apps/web/cache", true));
        assert!(ignorer.is_ignored("apps/web/cache/entry.json", false));
        assert!(!ignorer.is_ignored("cache", true));
    }

    #[test]
    fn ignored_ancestor_directory_cannot_be_re_included() {
        let temp = TempDirGuard::new("ancestor");
        temp.write(".gitignore", "build/\n!build/keep.ts\n");

        let mut ignorer = GitIgnorer::new(temp.path.clone());
        assert!(ignorer.is_ignored("build", true));
        assert!(ignorer.is_ignored("build/keep.ts", false));
    }

    #[test]
    fn git_info_exclude_is_loaded_and_overridable_by_root_gitignore() {
        let temp = TempDirGuard::new("exclude");
        temp.write(".git/info/exclude", "*.secret\nscratch/\n");
        temp.write(".gitignore", "!allowed.secret\n");

        let mut ignorer = GitIgnorer::new(temp.path.clone());
        assert!(ignorer.is_ignored("api.secret", false));
        assert!(ignorer.is_ignored("scratch", true));
        assert!(ignorer.is_ignored("scratch/notes.md", false));
        assert!(!ignorer.is_ignored("allowed.secret", false));
    }

    #[test]
    fn posix_character_classes_match_and_negate() {
        let temp = TempDirGuard::new("posix");
        temp.write(
            ".gitignore",
            "[[:digit:]].ts\n\
             [[:alpha:]]*.js\n\
             [![:digit:]].txt\n\
             [^[:alpha:]].md\n\
             [[:xdigit:]][[:xdigit:]].hex\n\
             [[:word:]].w\n",
        );

        let mut ignorer = GitIgnorer::new(temp.path.clone());

        assert!(ignorer.is_ignored("1.ts", false));
        assert!(!ignorer.is_ignored("a.ts", false));

        assert!(ignorer.is_ignored("a.js", false));
        assert!(ignorer.is_ignored("abc123.js", false));
        assert!(!ignorer.is_ignored("1.js", false));

        assert!(ignorer.is_ignored("a.txt", false));
        assert!(!ignorer.is_ignored("1.txt", false));

        assert!(ignorer.is_ignored("1.md", false));
        assert!(!ignorer.is_ignored("a.md", false));

        assert!(ignorer.is_ignored("aF.hex", false));
        assert!(!ignorer.is_ignored("g0.hex", false));

        assert!(ignorer.is_ignored("_.w", false));
        assert!(!ignorer.is_ignored("-.w", false));
    }

    #[test]
    fn linked_worktree_git_file_resolves_only_commondir_info_exclude() {
        let temp = TempDirGuard::new("worktree");
        temp.write("main-git/info/exclude", "*.secret\nfrom-common/\n");
        temp.write("main-git/worktrees/wt1/commondir", "../..\n");
        temp.write(
            "main-git/worktrees/wt1/info/exclude",
            "!wt-override.secret\n*.wt-local\n",
        );
        temp.write("wt/.git", "gitdir: ../main-git/worktrees/wt1\n");
        temp.write("wt/.gitignore", "!root-override.secret\n");

        let mut ignorer = GitIgnorer::new(temp.path.join("wt"));
        assert!(ignorer.is_ignored("api.secret", false));
        assert!(ignorer.is_ignored("from-common", true));
        assert!(ignorer.is_ignored("from-common/file.ts", false));
        assert!(ignorer.is_ignored("wt-override.secret", false));
        assert!(!ignorer.is_ignored("notes.wt-local", false));
        assert!(!ignorer.is_ignored("root-override.secret", false));
    }

    #[test]
    fn ascii_case_folding_applies_to_literals_and_char_classes() {
        let temp = TempDirGuard::new("case-fold");
        temp.write(".gitignore", "*.LOG\nBuild/\n[a-c]?.ts\n[X].txt\n");

        let mut ignorer = GitIgnorer::new(temp.path.clone());
        assert!(ignorer.is_ignored("debug.log", false));
        assert!(ignorer.is_ignored("DEBUG.Log", false));
        assert!(ignorer.is_ignored("build", true));
        assert!(ignorer.is_ignored("BUILD/out.js", false));
        assert!(ignorer.is_ignored("A1.ts", false));
        assert!(ignorer.is_ignored("x.txt", false));
        assert!(!ignorer.is_ignored("D1.ts", false));
    }
}
