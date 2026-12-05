use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use spyglass_core::WorkspaceConfig;
use spyglass_core::evolution::churn::GitHistoryUnavailableReason;

use crate::SdkError;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitHistoryInput {
    pub log: String,
    #[serde(default)]
    pub shallow: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tracked_files: Option<Vec<String>>,
}

fn normalize_tracked_files<I, S>(files: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    files
        .into_iter()
        .filter_map(|path| normalize_rel_path(path.as_ref()))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect()
}

pub const DEFAULT_CONFIG_PATH: &str = ".foundry/spyglass/config.json";

#[must_use]
pub fn encode_package_file(id: &str) -> String {
    id.replace('/', "__")
}

#[must_use]
pub fn normalize_rel_path(raw: &str) -> Option<String> {
    let replaced: Cow<'_, str> = if raw.contains('\\') {
        Cow::Owned(raw.replace('\\', "/"))
    } else {
        Cow::Borrowed(raw)
    };
    let mut parts: Vec<&str> = Vec::new();
    for segment in replaced.split('/') {
        match segment {
            "" | "." => {}
            ".." => return None,
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

#[must_use]
pub fn normalize_root_path(raw: &str) -> String {
    let replaced = raw.replace('\\', "/");
    let trimmed = replaced.trim_end_matches('/');
    if trimmed.is_empty() {
        "/".to_owned()
    } else if trimmed.starts_with('/') {
        trimmed.to_owned()
    } else {
        format!("/{trimmed}")
    }
}

pub trait WorkspaceSource {
    fn root(&self) -> &str;

    fn list_files(&self) -> Result<Vec<String>, SdkError>;

    fn read_text(&self, rel_path: &str) -> Result<Option<String>, SdkError>;

    fn git_history(&self) -> Result<Option<GitHistoryInput>, SdkError> {
        Ok(None)
    }

    fn git_history_unavailable_reason(&self) -> GitHistoryUnavailableReason {
        GitHistoryUnavailableReason::NotCollected
    }

    fn config_override(&self) -> Option<WorkspaceConfig> {
        None
    }

    fn config(&self) -> Result<WorkspaceConfig, SdkError>;
}

#[derive(Debug, Clone)]
pub struct MemoryFs {
    root: String,
    files: BTreeMap<String, String>,
    git_history: Option<GitHistoryInput>,
    git_unavailable_reason: GitHistoryUnavailableReason,
    config: WorkspaceConfig,
    config_explicit: bool,
}

impl MemoryFs {
    #[must_use]
    pub fn new(root: impl Into<String>) -> Self {
        Self {
            root: normalize_root_path(&root.into()),
            files: BTreeMap::new(),
            git_history: None,
            git_unavailable_reason: GitHistoryUnavailableReason::NotCollected,
            config: WorkspaceConfig::default(),
            config_explicit: false,
        }
    }

    pub fn hydrate_from(source: &dyn WorkspaceSource) -> Result<Self, SdkError> {
        let mut fs = Self::new(source.root());
        for path in source.list_files()? {
            if let Some(content) = source.read_text(&path)? {
                fs.put_file(&path, content)?;
            }
        }
        if !fs.files.contains_key(DEFAULT_CONFIG_PATH)
            && let Some(content) = source.read_text(DEFAULT_CONFIG_PATH)?
        {
            fs.put_file(DEFAULT_CONFIG_PATH, content)?;
        }
        if let Some(config) = source.config_override() {
            fs.set_config(config);
        }
        if let Some(history) = source.git_history()? {
            fs.set_git_history(history);
        } else {
            fs.set_git_unavailable_reason(source.git_history_unavailable_reason());
        }
        Ok(fs)
    }

    #[must_use]
    pub fn with_file(mut self, path: impl AsRef<str>, content: impl Into<String>) -> Self {
        if let Some(norm) = normalize_rel_path(path.as_ref()) {
            self.files.insert(norm, content.into());
        }
        self
    }

    #[must_use]
    pub fn with_files<I, P, C>(mut self, files: I) -> Self
    where
        I: IntoIterator<Item = (P, C)>,
        P: AsRef<str>,
        C: Into<String>,
    {
        for (path, content) in files {
            if let Some(norm) = normalize_rel_path(path.as_ref()) {
                self.files.insert(norm, content.into());
            }
        }
        self
    }

    #[must_use]
    pub fn with_git_log(mut self, raw: impl Into<String>) -> Self {
        let entry = self
            .git_history
            .get_or_insert_with(GitHistoryInput::default);
        entry.log = raw.into();
        self.git_unavailable_reason = GitHistoryUnavailableReason::NotCollected;
        self
    }

    #[must_use]
    pub fn with_git_shallow(mut self, shallow: bool) -> Self {
        let entry = self
            .git_history
            .get_or_insert_with(GitHistoryInput::default);
        entry.shallow = shallow;
        self.git_unavailable_reason = GitHistoryUnavailableReason::NotCollected;
        self
    }

    #[must_use]
    pub fn with_git_tracked_files<I, S>(mut self, files: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let entry = self
            .git_history
            .get_or_insert_with(GitHistoryInput::default);
        entry.tracked_files = Some(normalize_tracked_files(files));
        self.git_unavailable_reason = GitHistoryUnavailableReason::NotCollected;
        self
    }

    #[must_use]
    pub fn with_git_history(mut self, history: GitHistoryInput) -> Self {
        self.set_git_history(history);
        self
    }

    #[must_use]
    pub fn with_git_unavailable_reason(mut self, reason: GitHistoryUnavailableReason) -> Self {
        self.set_git_unavailable_reason(reason);
        self
    }

    #[must_use]
    pub fn with_config(mut self, config: WorkspaceConfig) -> Self {
        self.set_config(config);
        self
    }

    pub fn set_root(&mut self, root: impl Into<String>) {
        self.root = normalize_root_path(&root.into());
    }

    pub fn put_file(
        &mut self,
        path: impl AsRef<str>,
        content: impl Into<String>,
    ) -> Result<String, SdkError> {
        let raw = path.as_ref();
        let norm = normalize_rel_path(raw).ok_or_else(|| SdkError::InvalidPath {
            path: raw.to_owned(),
        })?;
        self.files.insert(norm.clone(), content.into());
        Ok(norm)
    }

    pub(crate) fn put_normalized(&mut self, norm: String, content: String) {
        self.files.insert(norm, content);
    }

    pub fn remove_file(&mut self, path: impl AsRef<str>) -> Result<bool, SdkError> {
        let raw = path.as_ref();
        let norm = normalize_rel_path(raw).ok_or_else(|| SdkError::InvalidPath {
            path: raw.to_owned(),
        })?;
        Ok(self.files.remove(&norm).is_some())
    }

    pub(crate) fn remove_normalized(&mut self, norm: &str) -> bool {
        self.files.remove(norm).is_some()
    }

    pub fn clear_files(&mut self) {
        self.files.clear();
    }

    pub fn set_config(&mut self, config: WorkspaceConfig) {
        self.config = config;
        self.config_explicit = true;
    }

    pub fn clear_config(&mut self) {
        self.config = WorkspaceConfig::default();
        self.config_explicit = false;
    }

    #[must_use]
    pub const fn has_explicit_config(&self) -> bool {
        self.config_explicit
    }

    pub fn set_git_history(&mut self, mut history: GitHistoryInput) {
        history.tracked_files = history.tracked_files.map(normalize_tracked_files);
        self.git_history = Some(history);
        self.git_unavailable_reason = GitHistoryUnavailableReason::NotCollected;
    }

    pub fn clear_git_history(&mut self) {
        self.git_history = None;
        self.git_unavailable_reason = GitHistoryUnavailableReason::NotCollected;
    }

    pub fn set_git_unavailable_reason(&mut self, reason: GitHistoryUnavailableReason) {
        self.git_history = None;
        self.git_unavailable_reason = reason;
    }

    #[must_use]
    pub fn read_file(&self, path: &str) -> Option<&str> {
        let norm = normalize_rel_path(path)?;
        self.files.get(&norm).map(String::as_str)
    }

    #[must_use]
    pub fn files(&self) -> &BTreeMap<String, String> {
        &self.files
    }
}

impl WorkspaceSource for MemoryFs {
    fn root(&self) -> &str {
        &self.root
    }

    fn list_files(&self) -> Result<Vec<String>, SdkError> {
        Ok(self.files.keys().cloned().collect())
    }

    fn read_text(&self, rel_path: &str) -> Result<Option<String>, SdkError> {
        let Some(norm) = normalize_rel_path(rel_path) else {
            return Ok(None);
        };
        Ok(self.files.get(&norm).cloned())
    }

    fn git_history(&self) -> Result<Option<GitHistoryInput>, SdkError> {
        Ok(self.git_history.clone())
    }

    fn git_history_unavailable_reason(&self) -> GitHistoryUnavailableReason {
        self.git_unavailable_reason
    }

    fn config_override(&self) -> Option<WorkspaceConfig> {
        self.config_explicit.then(|| self.config.clone())
    }

    fn config(&self) -> Result<WorkspaceConfig, SdkError> {
        if self.config_explicit {
            return Ok(self.config.clone());
        }
        if let Some(raw) = self.files.get(DEFAULT_CONFIG_PATH) {
            let parsed: WorkspaceConfig =
                serde_json::from_str(raw).map_err(|source| SdkError::InvalidConfig {
                    path: DEFAULT_CONFIG_PATH.to_owned(),
                    message: source.to_string(),
                })?;
            return Ok(parsed);
        }
        Ok(self.config.clone())
    }
}

pub trait DatasetSink {
    fn write_file(&mut self, rel_path: &str, content: &str) -> Result<(), SdkError>;
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct MemoryDatasetSink {
    files: BTreeMap<String, String>,
}

impl MemoryDatasetSink {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn files(&self) -> &BTreeMap<String, String> {
        &self.files
    }

    #[must_use]
    pub fn into_files(self) -> BTreeMap<String, String> {
        self.files
    }

    #[must_use]
    pub fn get(&self, rel_path: &str) -> Option<&str> {
        let norm = normalize_rel_path(rel_path)?;
        self.files.get(&norm).map(String::as_str)
    }
}

impl DatasetSink for MemoryDatasetSink {
    fn write_file(&mut self, rel_path: &str, content: &str) -> Result<(), SdkError> {
        let norm = normalize_rel_path(rel_path).ok_or_else(|| SdkError::InvalidPath {
            path: rel_path.to_owned(),
        })?;
        self.files.insert(norm, content.to_owned());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_fs_mutations_git_history_and_hydrate_from() {
        let mut fs = MemoryFs::new("repo/")
            .with_file("./src/a.ts", "export const a = 1;")
            .with_git_shallow(true)
            .with_git_tracked_files(["./src/b.ts", "src/a.ts", "src/a.ts", "../escape.ts"]);

        assert_eq!(fs.root(), "/repo");
        assert_eq!(fs.read_file("src/a.ts"), Some("export const a = 1;"));
        let initial_git = fs.git_history().unwrap().unwrap();
        assert!(initial_git.shallow);
        assert_eq!(
            initial_git.tracked_files,
            Some(vec!["src/a.ts".to_owned(), "src/b.ts".to_owned()])
        );

        assert_eq!(
            fs.put_file("./src/b.ts", "export const b = 2;").unwrap(),
            "src/b.ts"
        );
        assert!(matches!(
            fs.put_file("../bad.ts", "x"),
            Err(SdkError::InvalidPath { .. })
        ));
        assert!(fs.remove_file("src/b.ts").unwrap());
        assert!(!fs.remove_file("src/missing.ts").unwrap());

        let mut cfg = WorkspaceConfig::default();
        cfg.exclude.push("dist".to_owned());
        fs.set_config(cfg);
        assert!(fs.has_explicit_config());
        assert_eq!(fs.config().unwrap().exclude, vec!["dist".to_owned()]);

        fs.set_git_history(GitHistoryInput {
            log: "raw-log".to_owned(),
            shallow: true,
            tracked_files: Some(vec!["./src/a.ts".to_owned(), "src/a.ts".to_owned()]),
        });

        let hydrated = MemoryFs::hydrate_from(&fs).unwrap();
        assert_eq!(hydrated.root(), "/repo");
        assert_eq!(hydrated.read_file("src/a.ts"), Some("export const a = 1;"));
        assert!(hydrated.has_explicit_config());
        assert_eq!(hydrated.config().unwrap().exclude, vec!["dist".to_owned()]);
        let hydrated_git = hydrated.git_history().unwrap().unwrap();
        assert_eq!(hydrated_git.log, "raw-log");
        assert!(hydrated_git.shallow);
        assert_eq!(
            hydrated_git.tracked_files,
            Some(vec!["src/a.ts".to_owned()])
        );

        fs.clear_config();
        assert!(!fs.has_explicit_config());
        fs.clear_git_history();
        assert_eq!(fs.git_history().unwrap(), None);
        fs.set_root("/renamed/");
        assert_eq!(fs.root(), "/renamed");
        fs.clear_files();
        assert!(fs.files().is_empty());
    }

    #[test]
    fn hydrate_from_preserves_config_file_provenance_for_subsequent_mutations() {
        let source = MemoryFs::new("/repo")
            .with_file(DEFAULT_CONFIG_PATH, r#"{"exclude":["packages/legacy"]}"#);
        assert!(!source.has_explicit_config());

        let mut hydrated =
            MemoryFs::hydrate_from(&source).expect("hydrate from file-backed config");
        assert!(!hydrated.has_explicit_config());
        assert_eq!(
            hydrated.config().expect("initial config").exclude,
            vec!["packages/legacy".to_owned()]
        );

        hydrated
            .put_file(DEFAULT_CONFIG_PATH, r#"{"exclude":["packages/updated"]}"#)
            .expect("update config file");
        assert_eq!(
            hydrated.config().expect("mutated config").exclude,
            vec!["packages/updated".to_owned()]
        );

        hydrated
            .put_file(DEFAULT_CONFIG_PATH, "{ not valid json")
            .expect("write invalid config");
        assert!(matches!(
            hydrated.config(),
            Err(SdkError::InvalidConfig { .. })
        ));
    }
}
