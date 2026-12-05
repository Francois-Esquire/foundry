use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::config::policy::HistoryPolicy;
use crate::ordering::share;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitFileChange {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_path: Option<String>,
    pub additions: Option<u64>,
    pub deletions: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub timestamp: String,
    pub author: String,
    pub files: Vec<GitFileChange>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CommitComposition {
    ConfigDominant,
    SourceDominant,
    Mixed,
}

#[must_use]
pub fn parse_git_log(output: &str) -> Vec<GitCommit> {
    let mut commits = Vec::new();
    for chunk in output.split('\x01').skip(1) {
        let tokens: Vec<&str> = chunk.split('\0').collect();
        if tokens.len() < 3 {
            continue;
        }
        let hash = tokens[0].trim().to_owned();
        let timestamp = tokens[1].trim().to_owned();
        let author = tokens[2].to_owned();
        let mut files = Vec::new();
        let mut index = 3usize;
        while index < tokens.len() {
            let entry = tokens[index].strip_prefix('\n').unwrap_or(tokens[index]);
            index += 1;
            if entry.is_empty() {
                continue;
            }
            let mut parts = entry.splitn(3, '\t');
            let (Some(add_raw), Some(del_raw), Some(inline_path)) =
                (parts.next(), parts.next(), parts.next())
            else {
                continue;
            };
            let (Some(additions), Some(deletions)) =
                (parse_numstat_count(add_raw), parse_numstat_count(del_raw))
            else {
                continue;
            };
            if inline_path.is_empty() {
                if index + 1 < tokens.len() {
                    let previous_path = tokens[index].to_owned();
                    let path = tokens[index + 1].to_owned();
                    index += 2;
                    files.push(GitFileChange {
                        path,
                        previous_path: Some(previous_path),
                        additions,
                        deletions,
                    });
                }
            } else {
                files.push(GitFileChange {
                    path: inline_path.to_owned(),
                    previous_path: None,
                    additions,
                    deletions,
                });
            }
        }
        commits.push(GitCommit {
            hash,
            timestamp,
            author,
            files,
        });
    }
    commits
}

fn parse_numstat_count(raw: &str) -> Option<Option<u64>> {
    if raw == "-" {
        Some(None)
    } else if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
        raw.parse::<u64>().ok().map(Some)
    } else {
        None
    }
}

#[must_use]
pub fn resolve_rename_aliases(commits: &[GitCommit]) -> FxHashMap<String, String> {
    let mut aliases: FxHashMap<String, String> = FxHashMap::default();
    for commit in commits {
        for change in &commit.files {
            if let Some(prev) = &change.previous_path {
                let target = aliases
                    .get(&change.path)
                    .cloned()
                    .unwrap_or_else(|| change.path.clone());
                aliases.insert(prev.clone(), target);
            }
        }
    }
    aliases
}

#[must_use]
pub fn classify_commit_composition(
    total_files: usize,
    config_files: usize,
    policy: &HistoryPolicy,
) -> CommitComposition {
    let config_share = share(config_files, total_files);
    if config_share >= policy.config_dominant_min_share {
        CommitComposition::ConfigDominant
    } else if config_share <= policy.source_dominant_max_config_share {
        CommitComposition::SourceDominant
    } else {
        CommitComposition::Mixed
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_log_and_resolves_transitive_renames() {
        let raw = "\x01abc123\x002026-11-01T00:00:00Z\0Alice\0\n3\t1\t\0b.ts\0c.ts\0\x01def456\x002026-10-01T00:00:00Z\0Bob\0\n5\t0\t\0a.ts\0b.ts\0\n-\t-\tlogo.png\0";
        let commits = parse_git_log(raw);
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].files[0].previous_path.as_deref(), Some("b.ts"));
        assert_eq!(commits[0].files[0].path, "c.ts");
        assert_eq!(commits[1].files[1].additions, None);

        let aliases = resolve_rename_aliases(&commits);
        assert_eq!(aliases.get("a.ts").map(String::as_str), Some("c.ts"));
        assert_eq!(aliases.get("b.ts").map(String::as_str), Some("c.ts"));
    }

    #[test]
    fn skips_malformed_numstat_tab_lines() {
        let raw = "\x01abc123\x002026-11-01T00:00:00Z\0Alice\0\nfoo\tbar\tignored.ts\0\n\t1\tempty.ts\0\n4\t2\tvalid.ts\0\n-\t-\tbin.dat\0";
        let commits = parse_git_log(raw);
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].files.len(), 2);
        assert_eq!(commits[0].files[0].path, "valid.ts");
        assert_eq!(commits[0].files[0].additions, Some(4));
        assert_eq!(commits[0].files[0].deletions, Some(2));
        assert_eq!(commits[0].files[1].path, "bin.dat");
        assert_eq!(commits[0].files[1].additions, None);
        assert_eq!(commits[0].files[1].deletions, None);
    }
}
