pub mod gitignore;

use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

use foundry_paths::FoundryPaths;
use spyglass_core::WorkspaceConfig;
use spyglass_core::discovery::{EXCLUDED_DIRS, GENERATED_DIRS};
use spyglass_core::evolution::churn::GitHistoryUnavailableReason;
use spyglass_core::hash::sha256_prefix12;
use spyglass_sdk::{
    DEFAULT_CONFIG_PATH, DatasetSink, GitHistoryInput, SdkError, Workspace, WorkspaceSource,
    normalize_rel_path, normalize_root_path,
};

pub use gitignore::GitIgnorer;

pub fn open_workspace(root: impl Into<PathBuf>) -> Result<Workspace, SdkError> {
    let fs = NativeFs::new(root)?;
    Workspace::from_source(&fs)
}

#[derive(Debug, Clone)]
pub struct NativeFs {
    root_path: PathBuf,
    root_posix: String,
    collect_git_log: bool,
    config_override: Option<WorkspaceConfig>,
}

impl NativeFs {
    pub fn new(root: impl Into<PathBuf>) -> Result<Self, SdkError> {
        let raw = root.into();
        let canonical = fs::canonicalize(&raw).map_err(|err| SdkError::Io {
            path: raw.display().to_string(),
            message: err.to_string(),
        })?;
        if !canonical.is_dir() {
            return Err(SdkError::Io {
                path: canonical.display().to_string(),
                message: "workspace root is not a directory".to_owned(),
            });
        }
        let root_posix = normalize_root_path(&canonical.to_string_lossy());
        Ok(Self {
            root_path: canonical,
            root_posix,
            collect_git_log: true,
            config_override: None,
        })
    }

    #[must_use]
    pub fn with_git_log(mut self, enabled: bool) -> Self {
        self.collect_git_log = enabled;
        self
    }

    #[must_use]
    pub fn with_config(mut self, config: WorkspaceConfig) -> Self {
        self.config_override = Some(config);
        self
    }

    #[must_use]
    pub fn root_path(&self) -> &Path {
        &self.root_path
    }

    pub fn state_dir(&self) -> Result<PathBuf, SdkError> {
        let paths = FoundryPaths::resolve().map_err(|err| SdkError::Io {
            path: self.root_posix.clone(),
            message: err.to_string(),
        })?;
        Ok(self.state_dir_in(&paths))
    }

    #[must_use]
    pub fn state_dir_in(&self, paths: &FoundryPaths) -> PathBuf {
        let id = sha256_prefix12(self.root_posix.as_bytes());
        paths.spyglass.join(id)
    }

    fn walk_dir(
        &self,
        dir: &Path,
        rel_prefix: &str,
        ignorer: &mut GitIgnorer,
        out: &mut Vec<String>,
    ) -> Result<(), SdkError> {
        let entries = fs::read_dir(dir).map_err(|err| SdkError::Io {
            path: dir.display().to_string(),
            message: err.to_string(),
        })?;
        let mut children: Vec<(String, PathBuf, bool)> = Vec::new();
        for entry in entries {
            let entry = entry.map_err(|err| SdkError::Io {
                path: dir.display().to_string(),
                message: err.to_string(),
            })?;
            let file_type = entry.file_type().map_err(|err| SdkError::Io {
                path: entry.path().display().to_string(),
                message: err.to_string(),
            })?;
            if file_type.is_symlink() {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_dir = file_type.is_dir();
            if is_dir && should_skip_dir(&name) {
                continue;
            }
            children.push((name, entry.path(), is_dir));
        }

        for (name, path, is_dir) in children {
            let rel = if rel_prefix.is_empty() {
                name
            } else {
                format!("{rel_prefix}/{name}")
            };
            if ignorer.is_ignored(&rel, is_dir) {
                continue;
            }
            if is_dir {
                self.walk_dir(&path, &rel, ignorer, out)?;
            } else {
                out.push(rel);
            }
        }
        Ok(())
    }

    fn run_git(&self, args: &[&str]) -> Option<String> {
        let output = Command::new("git")
            .arg("-C")
            .arg(&self.root_path)
            .args(args)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        Some(String::from_utf8_lossy(&output.stdout).into_owned())
    }

    fn probe_git_work_tree(&self) -> Result<(), GitHistoryUnavailableReason> {
        if !self.collect_git_log {
            return Err(GitHistoryUnavailableReason::NotCollected);
        }
        match Command::new("git")
            .arg("-C")
            .arg(&self.root_path)
            .args(["rev-parse", "--is-inside-work-tree"])
            .output()
        {
            Ok(output)
                if output.status.success()
                    && String::from_utf8_lossy(&output.stdout).trim() == "true" =>
            {
                Ok(())
            }
            Ok(_) => Err(GitHistoryUnavailableReason::NotGitRepository),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                Err(GitHistoryUnavailableReason::GitUnavailable)
            }
            Err(_) => Err(GitHistoryUnavailableReason::NotGitRepository),
        }
    }
}

fn should_skip_dir(name: &str) -> bool {
    name == ".git" || EXCLUDED_DIRS.contains(&name) || GENERATED_DIRS.contains(&name)
}

fn is_safe_segment(segment: &str) -> bool {
    if segment.is_empty() || segment == "." || segment == ".." || segment.contains('\\') {
        return false;
    }
    let mut comps = Path::new(segment).components();
    matches!(
        (comps.next(), comps.next()),
        (Some(Component::Normal(_)), None)
    )
}

fn resolve_contained_regular_file(
    root_canon: &Path,
    norm_rel: &str,
) -> Result<Option<PathBuf>, SdkError> {
    if norm_rel.is_empty() || norm_rel.contains('\\') {
        return Ok(None);
    }
    let segments: Vec<&str> = norm_rel.split('/').collect();
    if segments.is_empty() || segments.iter().any(|seg| !is_safe_segment(seg)) {
        return Ok(None);
    }
    let last_idx = segments.len().saturating_sub(1);
    let mut cur = root_canon.to_path_buf();
    for (idx, segment) in segments.iter().enumerate() {
        cur.push(segment);
        let meta = match fs::symlink_metadata(&cur) {
            Ok(meta) => meta,
            Err(err)
                if err.kind() == std::io::ErrorKind::NotFound
                    || err.kind() == std::io::ErrorKind::NotADirectory =>
            {
                return Ok(None);
            }
            Err(err) => {
                return Err(SdkError::Io {
                    path: cur.display().to_string(),
                    message: err.to_string(),
                });
            }
        };
        if meta.file_type().is_symlink() {
            return Ok(None);
        }
        if idx < last_idx {
            if !meta.is_dir() {
                return Ok(None);
            }
        } else if !meta.is_file() {
            return Ok(None);
        }
    }
    let canon = match fs::canonicalize(&cur) {
        Ok(path) => path,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(SdkError::Io {
                path: cur.display().to_string(),
                message: err.to_string(),
            });
        }
    };
    if !canon.starts_with(root_canon) {
        return Ok(None);
    }
    Ok(Some(canon))
}

fn validate_sink_rel_path(rel_path: &str) -> Result<String, SdkError> {
    let invalid = || SdkError::InvalidPath {
        path: rel_path.to_owned(),
    };
    if rel_path.is_empty()
        || rel_path.starts_with('/')
        || rel_path.starts_with('\\')
        || Path::new(rel_path).is_absolute()
    {
        return Err(invalid());
    }
    if rel_path.split(['/', '\\']).any(str::is_empty) {
        return Err(invalid());
    }
    let norm = normalize_rel_path(rel_path).ok_or_else(invalid)?;
    if norm.split('/').any(|seg| !is_safe_segment(seg)) {
        return Err(invalid());
    }
    Ok(norm)
}

impl WorkspaceSource for NativeFs {
    fn root(&self) -> &str {
        &self.root_posix
    }

    fn list_files(&self) -> Result<Vec<String>, SdkError> {
        let mut files = Vec::new();
        let mut ignorer = GitIgnorer::new(self.root_path.clone());
        self.walk_dir(&self.root_path, "", &mut ignorer, &mut files)?;
        files.sort();
        Ok(files)
    }

    fn read_text(&self, rel_path: &str) -> Result<Option<String>, SdkError> {
        let Some(norm) = normalize_rel_path(rel_path) else {
            return Ok(None);
        };
        let Some(canon) = resolve_contained_regular_file(&self.root_path, &norm)? else {
            return Ok(None);
        };
        match fs::read_to_string(&canon) {
            Ok(text) => Ok(Some(text)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) if err.kind() == std::io::ErrorKind::InvalidData => Ok(None),
            Err(err) => Err(SdkError::Io {
                path: canon.display().to_string(),
                message: err.to_string(),
            }),
        }
    }

    fn git_history(&self) -> Result<Option<GitHistoryInput>, SdkError> {
        if self.probe_git_work_tree().is_err() {
            return Ok(None);
        }
        let log = self
            .run_git(&[
                "log",
                "-z",
                "--numstat",
                "-M",
                "--relative",
                "--format=%x01%H%x00%cI%x00%aN",
                "--",
                ".",
            ])
            .unwrap_or_default();
        let shallow = self
            .run_git(&["rev-parse", "--is-shallow-repository"])
            .is_some_and(|out| out.trim() == "true");
        let tracked_files = self.run_git(&["ls-files", "-z"]).map(|raw| {
            raw.split('\0')
                .filter(|file| !file.is_empty())
                .map(str::to_owned)
                .collect()
        });
        Ok(Some(GitHistoryInput {
            log,
            shallow,
            tracked_files,
        }))
    }

    fn git_history_unavailable_reason(&self) -> GitHistoryUnavailableReason {
        match self.probe_git_work_tree() {
            Ok(()) => GitHistoryUnavailableReason::NotCollected,
            Err(reason) => reason,
        }
    }

    fn config_override(&self) -> Option<WorkspaceConfig> {
        self.config_override.clone()
    }

    fn config(&self) -> Result<WorkspaceConfig, SdkError> {
        if let Some(config) = &self.config_override {
            return Ok(config.clone());
        }
        if let Some(canon) = resolve_contained_regular_file(&self.root_path, DEFAULT_CONFIG_PATH)? {
            let raw = fs::read_to_string(&canon).map_err(|err| SdkError::Io {
                path: canon.display().to_string(),
                message: err.to_string(),
            })?;
            let parsed: WorkspaceConfig =
                serde_json::from_str(&raw).map_err(|err| SdkError::InvalidConfig {
                    path: DEFAULT_CONFIG_PATH.to_owned(),
                    message: err.to_string(),
                })?;
            return Ok(parsed);
        }
        Ok(WorkspaceConfig::default())
    }
}

#[derive(Debug, Clone)]
pub struct NativeDatasetSink {
    out_dir: PathBuf,
}

impl NativeDatasetSink {
    #[must_use]
    pub fn new(out_dir: impl Into<PathBuf>) -> Self {
        Self {
            out_dir: out_dir.into(),
        }
    }

    #[must_use]
    pub fn out_dir(&self) -> &Path {
        &self.out_dir
    }
}

impl DatasetSink for NativeDatasetSink {
    fn write_file(&mut self, rel_path: &str, content: &str) -> Result<(), SdkError> {
        let norm = validate_sink_rel_path(rel_path)?;
        let segments: Vec<&str> = norm.split('/').collect();
        let Some((file_name, parent_segments)) = segments.split_last() else {
            return Err(SdkError::InvalidPath {
                path: rel_path.to_owned(),
            });
        };

        match fs::symlink_metadata(&self.out_dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(SdkError::Io {
                        path: self.out_dir.display().to_string(),
                        message: "output directory must not be a symlink".to_owned(),
                    });
                }
                if !meta.is_dir() {
                    return Err(SdkError::Io {
                        path: self.out_dir.display().to_string(),
                        message: "output path is not a directory".to_owned(),
                    });
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                fs::create_dir_all(&self.out_dir).map_err(|create_err| SdkError::Io {
                    path: self.out_dir.display().to_string(),
                    message: create_err.to_string(),
                })?;
            }
            Err(err) => {
                return Err(SdkError::Io {
                    path: self.out_dir.display().to_string(),
                    message: err.to_string(),
                });
            }
        }

        let canon_out = fs::canonicalize(&self.out_dir).map_err(|err| SdkError::Io {
            path: self.out_dir.display().to_string(),
            message: err.to_string(),
        })?;

        let mut parent = canon_out.clone();
        for segment in parent_segments {
            parent.push(segment);
            match fs::symlink_metadata(&parent) {
                Ok(meta) => {
                    if meta.file_type().is_symlink() {
                        return Err(SdkError::Io {
                            path: parent.display().to_string(),
                            message: "refusing to traverse symlinked output subdirectory"
                                .to_owned(),
                        });
                    }
                    if !meta.is_dir() {
                        return Err(SdkError::Io {
                            path: parent.display().to_string(),
                            message: "output subdirectory path is not a directory".to_owned(),
                        });
                    }
                }
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    fs::create_dir(&parent).map_err(|create_err| SdkError::Io {
                        path: parent.display().to_string(),
                        message: create_err.to_string(),
                    })?;
                }
                Err(err) => {
                    return Err(SdkError::Io {
                        path: parent.display().to_string(),
                        message: err.to_string(),
                    });
                }
            }
        }

        let canon_parent = fs::canonicalize(&parent).map_err(|err| SdkError::Io {
            path: parent.display().to_string(),
            message: err.to_string(),
        })?;
        if !canon_parent.starts_with(&canon_out) {
            return Err(SdkError::Io {
                path: canon_parent.display().to_string(),
                message: "output parent escaped output directory".to_owned(),
            });
        }

        let target = canon_parent.join(file_name);
        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(SdkError::Io {
                        path: target.display().to_string(),
                        message: "refusing to write through symlinked output file".to_owned(),
                    });
                }
                if meta.is_dir() {
                    return Err(SdkError::Io {
                        path: target.display().to_string(),
                        message: "output file path is a directory".to_owned(),
                    });
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(SdkError::Io {
                    path: target.display().to_string(),
                    message: err.to_string(),
                });
            }
        }

        fs::write(&target, content).map_err(|err| SdkError::Io {
            path: target.display().to_string(),
            message: err.to_string(),
        })?;
        Ok(())
    }
}

#[cfg(test)]
pub(crate) struct TempDirGuard {
    pub(crate) path: PathBuf,
}

#[cfg(test)]
impl TempDirGuard {
    pub(crate) fn new(prefix: &str) -> Self {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT_ID: AtomicU64 = AtomicU64::new(0);
        let seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("system clock after UNIX_EPOCH")
            .as_nanos();
        let path = std::env::temp_dir().join(format!(
            "spyglass-fs-{prefix}-{}-{unique}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp fixture dir");
        Self { path }
    }

    pub(crate) fn write(&self, rel: &str, content: &str) {
        let full = self.path.join(rel);
        if let Some(parent) = full.parent() {
            fs::create_dir_all(parent).expect("create fixture parent dir");
        }
        fs::write(&full, content).expect("write fixture file");
    }
}

#[cfg(test)]
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use spyglass_core::config::domains::DomainDeclaration;
    use spyglass_core::config::rules::{Rule, RuleEffect, RuleOperator};
    use spyglass_sdk::AnalyzeOptions;

    use super::*;

    #[test]
    fn native_fs_hydration_matches_manual_workspace_byte_for_byte() {
        let temp = TempDirGuard::new("parity");

        let config = WorkspaceConfig {
            domains: vec![DomainDeclaration {
                name: "commerce".to_owned(),
                facets: vec!["packages/core".to_owned(), "packages/app".to_owned()],
                domains: vec![],
                reason: Some("core commerce domain".to_owned()),
                weight: None,
            }],
            exclude: vec![],
            history: Default::default(),
            rules: vec![Rule {
                effect: RuleEffect::Require,
                operator: RuleOperator::Internalize,
                subject: "packages/core/src/index.ts#unusedHelper".to_owned(),
            }],
        };
        let config_json = serde_json::to_string_pretty(&config).expect("serialize config");

        let mut fixture_files = BTreeMap::new();
        fixture_files.insert(DEFAULT_CONFIG_PATH.to_owned(), config_json);
        fixture_files.insert(
            "package.json".to_owned(),
            r#"{
  "name": "native-parity-monorepo",
  "private": true,
  "workspaces": ["packages/*"]
}
"#
            .to_owned(),
        );
        fixture_files.insert(
            "tsconfig.json".to_owned(),
            r#"{
  "compilerOptions": {
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "target": "ES2022",
    "strict": false
  }
}
"#
            .to_owned(),
        );
        fixture_files.insert(
            "packages/core/package.json".to_owned(),
            r#"{
  "name": "@acme/core",
  "private": true,
  "exports": {
    ".": "./src/index.ts"
  }
}
"#
            .to_owned(),
        );
        fixture_files.insert(
            "packages/core/src/order.ts".to_owned(),
            r#"export interface Order {
  id: string;
  total: number;
}

export function formatOrder(order: Order): string {
  return `${order.id}:${order.total}`;
}
"#
            .to_owned(),
        );
        fixture_files.insert(
            "packages/core/src/index.ts".to_owned(),
            r#"export type { Order } from "./order";
export { formatOrder } from "./order";
export function unusedHelper(flag: boolean): number {
  return flag ? 1 : 0;
}
"#
            .to_owned(),
        );
        fixture_files.insert(
            "packages/app/package.json".to_owned(),
            r#"{
  "name": "@acme/app",
  "private": true,
  "exports": {
    ".": "./src/index.ts"
  }
}
"#
            .to_owned(),
        );
        fixture_files.insert(
            "packages/app/src/index.ts".to_owned(),
            r#"import { formatOrder, type Order } from "@acme/core";

export function renderOrder(order: Order): string {
  return formatOrder(order);
}
"#
            .to_owned(),
        );

        for (rel_path, content) in &fixture_files {
            let full_path = temp.path.join(rel_path);
            if let Some(parent) = full_path.parent() {
                fs::create_dir_all(parent).expect("create fixture parent dir");
            }
            fs::write(&full_path, content).expect("write fixture file");
        }

        let options = AnalyzeOptions {
            analyzed_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
            ..AnalyzeOptions::default()
        };

        let native_fs = NativeFs::new(&temp.path)
            .expect("open native fs")
            .with_git_log(false);
        let mut native_ws = Workspace::from_source(&native_fs).expect("hydrate native workspace");
        native_ws.set_options(options.clone());

        let mut manual_ws = Workspace::new(native_ws.root());
        for (rel_path, content) in &fixture_files {
            manual_ws
                .put_file(rel_path, content.clone())
                .expect("put fixture file");
        }
        manual_ws.set_config(config);
        manual_ws.set_options(options);

        let native_files = native_ws
            .to_virtual_files()
            .expect("native workspace virtual files");
        let manual_files = manual_ws
            .to_virtual_files()
            .expect("manual workspace virtual files");

        assert!(
            native_files.len() >= 25,
            "expected complete dataset tree, got {} files",
            native_files.len()
        );
        assert_eq!(
            native_files.keys().collect::<Vec<_>>(),
            manual_files.keys().collect::<Vec<_>>(),
            "dataset file paths differ between native hydration and manual workspace"
        );
        for (path, native_bytes) in &native_files {
            let manual_bytes = manual_files
                .get(path)
                .unwrap_or_else(|| panic!("missing manual dataset file {path}"));
            assert_eq!(
                native_bytes.as_bytes(),
                manual_bytes.as_bytes(),
                "byte-for-byte mismatch in dataset file '{path}'"
            );
        }
    }

    #[test]
    fn native_fs_list_files_respects_gitignore_without_hardcoding_worktrees_or_target() {
        let temp = TempDirGuard::new("gitignore-walk");

        let write = |rel: &str, content: &str| {
            let full = temp.path.join(rel);
            if let Some(parent) = full.parent() {
                fs::create_dir_all(parent).expect("create fixture parent dir");
            }
            fs::write(&full, content).expect("write fixture file");
        };

        write(
            ".gitignore",
            "*.log\n\
             !important.log\n\
             ignored-dir/\n\
             .worktrees/\n\
             /target/\n\
             /root-only.ts\n\
             **/generated/**\n\
             .agents/*\n\
             !.agents/plugins\n\
             !.agents/plugins/**\n",
        );
        write("apps/web/.gitignore", "!web-keep.log\n");

        write(
            ".worktrees/feat-x/packages/core/src/index.ts",
            "export {};\n",
        );
        write("target/debug/build.rs", "fn main() {}\n");
        write("ignored-dir/nested/deep.ts", "export {};\n");
        write("root-only.ts", "export {};\n");
        write("debug.log", "ignored\n");
        write("apps/web/drop.log", "ignored\n");
        write("packages/core/generated/schema.ts", "export {};\n");
        write(".agents/skills/ignored.md", "# ignored\n");

        write("important.log", "keep\n");
        write("apps/web/web-keep.log", "keep\n");
        write("packages/core/root-only.ts", "export const ok = true;\n");
        write("packages/core/src/index.ts", "export const x = 1;\n");
        write("packages/core/src/target/index.ts", "export const t = 1;\n");
        write(".agents/plugins/demo/index.ts", "export const p = 1;\n");

        let native = NativeFs::new(&temp.path)
            .expect("open NativeFs")
            .with_git_log(false);
        let listed = native.list_files().expect("list_files");

        let expected = vec![
            ".agents/plugins/demo/index.ts".to_owned(),
            ".gitignore".to_owned(),
            "apps/web/.gitignore".to_owned(),
            "apps/web/web-keep.log".to_owned(),
            "important.log".to_owned(),
            "packages/core/root-only.ts".to_owned(),
            "packages/core/src/index.ts".to_owned(),
            "packages/core/src/target/index.ts".to_owned(),
        ];
        assert_eq!(listed, expected);
    }

    #[test]
    fn native_fs_state_dir_in_and_root_validation() {
        let temp = TempDirGuard::new("state-dir");
        let fs = NativeFs::new(&temp.path).expect("open valid dir");
        let paths = FoundryPaths::from_root("/tmp/foundry-root");
        let expected_id = sha256_prefix12(fs.root().as_bytes());
        assert_eq!(fs.state_dir_in(&paths), paths.spyglass.join(expected_id));

        let missing = temp.path.join("does-not-exist");
        assert!(matches!(NativeFs::new(&missing), Err(SdkError::Io { .. })));

        temp.write("file.txt", "hello");
        assert!(matches!(
            NativeFs::new(temp.path.join("file.txt")),
            Err(SdkError::Io { .. })
        ));
    }

    #[test]
    fn open_workspace_preserves_config_file_provenance_for_put_file() {
        let temp = TempDirGuard::new("config-provenance");
        temp.write(DEFAULT_CONFIG_PATH, r#"{"exclude":["packages/legacy"]}"#);
        temp.write(
            "package.json",
            r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
        );

        let mut ws = open_workspace(&temp.path).expect("open workspace");
        assert!(!ws.source().has_explicit_config());
        assert_eq!(
            ws.source().config().expect("initial config").exclude,
            vec!["packages/legacy".to_owned()]
        );

        ws.put_file(DEFAULT_CONFIG_PATH, r#"{"exclude":["packages/updated"]}"#)
            .expect("update config file");
        assert_eq!(
            ws.source().config().expect("updated config").exclude,
            vec!["packages/updated".to_owned()]
        );
    }

    #[cfg(unix)]
    #[test]
    fn native_fs_rejects_reads_and_config_through_symlinked_parent_directories() {
        use std::os::unix::fs::symlink;

        let outside = TempDirGuard::new("outside");
        outside.write("secret.txt", "outside secret");
        outside.write(
            "spyglass/config.json",
            r#"{"exclude":["packages/from-outside"]}"#,
        );
        outside.write("base.tsconfig.json", "{ not valid json");

        let workspace = TempDirGuard::new("symlink-read-guard");
        workspace.write("inside.txt", "inside ok");
        workspace.write(
            "package.json",
            r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
        );
        workspace.write(
            "tsconfig.json",
            r#"{"extends":"./linked-dir/base.tsconfig.json","compilerOptions":{"strict":false}}"#,
        );
        workspace.write(
            "packages/a/package.json",
            r#"{"name":"@t/a","private":true,"exports":{".":"./src/index.ts"}}"#,
        );
        workspace.write("packages/a/src/index.ts", "export const a = 1;\n");

        symlink(&outside.path, workspace.path.join("linked-dir")).expect("symlink parent dir");
        symlink(&outside.path, workspace.path.join(".foundry")).expect("symlink .foundry dir");
        symlink(
            outside.path.join("secret.txt"),
            workspace.path.join("leaf-link.txt"),
        )
        .expect("symlink leaf file");

        let native = NativeFs::new(&workspace.path)
            .expect("open workspace")
            .with_git_log(false);

        assert_eq!(
            native.read_text("inside.txt").expect("read inside file"),
            Some("inside ok".to_owned())
        );
        assert_eq!(
            native
                .read_text("linked-dir/secret.txt")
                .expect("read through symlinked parent"),
            None
        );
        assert_eq!(
            native
                .read_text("linked-dir/base.tsconfig.json")
                .expect("read tsconfig through symlinked parent"),
            None
        );
        assert_eq!(
            native
                .read_text("leaf-link.txt")
                .expect("read symlinked leaf"),
            None
        );
        assert_eq!(
            native.config().expect("config through symlinked .foundry"),
            WorkspaceConfig::default()
        );

        let model = spyglass_sdk::SpyglassSdk::new()
            .analyze(
                &native,
                &AnalyzeOptions {
                    analyzed_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
                    ..AnalyzeOptions::default()
                },
            )
            .expect("analyze without following symlinked tsconfig extends");
        assert_eq!(model.workspace_report.packages.packages.len(), 1);
    }

    #[test]
    fn native_dataset_sink_writes_nested_files_and_rejects_invalid_paths() {
        let temp = TempDirGuard::new("sink-basic");
        let out_dir = temp.path.join("dataset");
        let mut sink = NativeDatasetSink::new(&out_dir);

        sink.write_file("modules/edges/pkg.json", "{\"ok\":true}")
            .expect("write nested dataset file");
        assert_eq!(
            fs::read_to_string(out_dir.join("modules/edges/pkg.json")).expect("read written file"),
            "{\"ok\":true}"
        );

        for bad in [
            "",
            "/abs.json",
            "\\abs.json",
            "../escape.json",
            "a//b.json",
            "a/",
        ] {
            assert!(
                matches!(sink.write_file(bad, "x"), Err(SdkError::InvalidPath { .. })),
                "expected InvalidPath for '{bad}'"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn native_dataset_sink_rejects_symlinks_at_root_parent_and_target() {
        use std::os::unix::fs::symlink;

        let outside = TempDirGuard::new("sink-outside");
        outside.write("keep.json", "original");

        let base = TempDirGuard::new("sink-symlinks");

        let symlink_out_dir = base.path.join("linked-out");
        symlink(&outside.path, &symlink_out_dir).expect("symlink out_dir");
        let mut linked_root_sink = NativeDatasetSink::new(&symlink_out_dir);
        assert!(matches!(
            linked_root_sink.write_file("workspace.json", "overwrite"),
            Err(SdkError::Io { .. })
        ));
        assert!(!outside.path.join("workspace.json").exists());

        let real_out = base.path.join("real-out");
        fs::create_dir_all(&real_out).expect("create real_out");
        symlink(&outside.path, real_out.join("modules")).expect("symlink parent subdir");
        let mut sink = NativeDatasetSink::new(&real_out);
        assert!(matches!(
            sink.write_file("modules/index.json", "overwrite"),
            Err(SdkError::Io { .. })
        ));
        assert!(!outside.path.join("index.json").exists());

        symlink(
            outside.path.join("keep.json"),
            real_out.join("workspace.json"),
        )
        .expect("symlink target file");
        assert!(matches!(
            sink.write_file("workspace.json", "overwrite"),
            Err(SdkError::Io { .. })
        ));
        assert_eq!(
            fs::read_to_string(outside.path.join("keep.json")).expect("read outside keep.json"),
            "original"
        );
    }

    #[test]
    fn native_fs_reports_not_git_repository_for_non_git_dir_and_not_collected_when_disabled() {
        let temp = TempDirGuard::new("git-reason");
        temp.write(
            "package.json",
            r#"{"name":"git-reason-ws","private":true,"workspaces":["packages/*"]}"#,
        );
        temp.write(
            "tsconfig.json",
            r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ES2022"}}"#,
        );
        temp.write(
            "packages/a/package.json",
            r#"{"name":"@acme/a","private":true,"exports":{".":"./src/index.ts"}}"#,
        );
        temp.write("packages/a/src/index.ts", "export const value = 1;\n");

        let default_fs = NativeFs::new(&temp.path).expect("open default native fs");
        assert_eq!(
            default_fs.git_history_unavailable_reason(),
            GitHistoryUnavailableReason::NotGitRepository
        );
        assert!(default_fs.git_history().expect("git_history").is_none());

        let disabled_fs = NativeFs::new(&temp.path)
            .expect("open disabled native fs")
            .with_git_log(false);
        assert_eq!(
            disabled_fs.git_history_unavailable_reason(),
            GitHistoryUnavailableReason::NotCollected
        );
        assert!(disabled_fs.git_history().expect("git_history").is_none());

        let mut ws_default = open_workspace(&temp.path).expect("open workspace");
        ws_default.set_options(AnalyzeOptions {
            analyzed_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
            ..AnalyzeOptions::default()
        });
        let files_default = ws_default.to_virtual_files().expect("virtual files");
        let pkg_json: serde_json::Value = serde_json::from_str(
            files_default
                .get("packages/@acme__a.json")
                .expect("package json"),
        )
        .expect("parse package json");
        for field in [
            "churn",
            "changeCoupling",
            "changeRadius",
            "hotspots",
            "evolutionaryPressure",
        ] {
            assert_eq!(
                pkg_json[field]["reason"],
                serde_json::Value::String("not-git-repository".to_owned()),
                "field {field} should report not-git-repository"
            );
        }

        let mut ws_disabled =
            Workspace::from_source(&disabled_fs).expect("hydrate disabled workspace");
        ws_disabled.set_options(AnalyzeOptions {
            analyzed_at: Some("2026-01-01T00:00:00.000Z".to_owned()),
            ..AnalyzeOptions::default()
        });
        let files_disabled = ws_disabled.to_virtual_files().expect("virtual files");
        let pkg_disabled_json: serde_json::Value = serde_json::from_str(
            files_disabled
                .get("packages/@acme__a.json")
                .expect("package json"),
        )
        .expect("parse disabled package json");
        for field in [
            "churn",
            "changeCoupling",
            "changeRadius",
            "hotspots",
            "evolutionaryPressure",
        ] {
            assert_eq!(
                pkg_disabled_json[field]["reason"],
                serde_json::Value::String("not-collected".to_owned()),
                "field {field} should report not-collected"
            );
        }
    }
}
