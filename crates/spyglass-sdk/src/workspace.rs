use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use spyglass_core::WorkspaceConfig;
use spyglass_core::dependencies::DependencyInventory;
use spyglass_core::evolution::churn::GitHistoryUnavailableReason;
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::lenses::rules::CheckOutcome;
use spyglass_core::workspace::ingest::WorkspaceReport;

use crate::SdkError;
use crate::bindings::WorkspaceSummary;
use crate::envelopes::{DatasetManifestV5, RulesEnvelope, SemanticsModuleIndexV5};
use crate::model::{AnalyzeOptions, SpyglassSdk, WorkspaceModel};
use crate::surface_envelope::SurfaceReportV35;
use crate::vfs::{DatasetSink, GitHistoryInput, MemoryFs, WorkspaceSource, normalize_rel_path};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshotInput {
    pub root: String,
    #[serde(default)]
    pub files: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<WorkspaceConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git: Option<GitHistoryInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub git_unavailable_reason: Option<GitHistoryUnavailableReason>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub options: Option<AnalyzeOptions>,
}

fn snapshot_to_state(
    snapshot: WorkspaceSnapshotInput,
) -> Result<(MemoryFs, Option<AnalyzeOptions>), SdkError> {
    let mut fs = MemoryFs::new(snapshot.root);
    for (path, content) in snapshot.files {
        fs.put_file(path, content)?;
    }
    if let Some(config) = snapshot.config {
        fs.set_config(config);
    }
    if let Some(git) = snapshot.git {
        fs.set_git_history(git);
    } else if let Some(reason) = snapshot.git_unavailable_reason {
        fs.set_git_unavailable_reason(reason);
    }
    Ok((fs, snapshot.options))
}

#[derive(Debug, Clone)]
pub struct Workspace {
    fs: MemoryFs,
    options: AnalyzeOptions,
    revision: u64,
    cached: Option<WorkspaceModel>,
}

impl Workspace {
    #[must_use]
    pub fn new(root: impl Into<String>) -> Self {
        Self::from_memory_fs(MemoryFs::new(root))
    }

    #[must_use]
    pub fn from_memory_fs(fs: MemoryFs) -> Self {
        Self {
            fs,
            options: AnalyzeOptions::default(),
            revision: 0,
            cached: None,
        }
    }

    pub fn from_snapshot(snapshot: WorkspaceSnapshotInput) -> Result<Self, SdkError> {
        let (fs, options) = snapshot_to_state(snapshot)?;
        let mut ws = Self::from_memory_fs(fs);
        if let Some(opts) = options {
            ws.options = opts;
        }
        Ok(ws)
    }

    pub fn from_source(source: &dyn WorkspaceSource) -> Result<Self, SdkError> {
        Ok(Self::from_memory_fs(MemoryFs::hydrate_from(source)?))
    }

    fn mark_dirty(&mut self) {
        self.revision += 1;
        self.cached = None;
    }

    pub fn hydrate_from(&mut self, source: &dyn WorkspaceSource) -> Result<(), SdkError> {
        let fs = MemoryFs::hydrate_from(source)?;
        self.fs = fs;
        self.mark_dirty();
        Ok(())
    }

    pub fn load_snapshot(&mut self, snapshot: WorkspaceSnapshotInput) -> Result<(), SdkError> {
        let (fs, options) = snapshot_to_state(snapshot)?;
        self.fs = fs;
        self.options = options.unwrap_or_default();
        self.mark_dirty();
        Ok(())
    }

    pub fn set_root(&mut self, root: impl Into<String>) {
        self.fs.set_root(root);
        self.mark_dirty();
    }

    pub fn put_file(
        &mut self,
        path: impl AsRef<str>,
        content: impl Into<String>,
    ) -> Result<String, SdkError> {
        let norm = self.fs.put_file(path, content)?;
        self.mark_dirty();
        Ok(norm)
    }

    pub fn put_files<I, P, C>(&mut self, files: I) -> Result<usize, SdkError>
    where
        I: IntoIterator<Item = (P, C)>,
        P: AsRef<str>,
        C: Into<String>,
    {
        let mut validated = Vec::new();
        for (path, content) in files {
            let raw = path.as_ref();
            let norm = normalize_rel_path(raw).ok_or_else(|| SdkError::InvalidPath {
                path: raw.to_owned(),
            })?;
            validated.push((norm, content.into()));
        }
        let count = validated.len();
        if count > 0 {
            for (norm, content) in validated {
                self.fs.put_normalized(norm, content);
            }
            self.mark_dirty();
        }
        Ok(count)
    }

    pub fn remove_file(&mut self, path: impl AsRef<str>) -> Result<bool, SdkError> {
        let existed = self.fs.remove_file(path)?;
        if existed {
            self.mark_dirty();
        }
        Ok(existed)
    }

    pub fn remove_files<I, P>(&mut self, paths: I) -> Result<usize, SdkError>
    where
        I: IntoIterator<Item = P>,
        P: AsRef<str>,
    {
        let mut validated = Vec::new();
        for path in paths {
            let raw = path.as_ref();
            let norm = normalize_rel_path(raw).ok_or_else(|| SdkError::InvalidPath {
                path: raw.to_owned(),
            })?;
            validated.push(norm);
        }
        let mut removed = 0;
        for norm in validated {
            if self.fs.remove_normalized(&norm) {
                removed += 1;
            }
        }
        if removed > 0 {
            self.mark_dirty();
        }
        Ok(removed)
    }

    pub fn set_config(&mut self, config: WorkspaceConfig) {
        self.fs.set_config(config);
        self.mark_dirty();
    }

    pub fn clear_config(&mut self) {
        self.fs.clear_config();
        self.mark_dirty();
    }

    pub fn set_git_history(&mut self, history: GitHistoryInput) {
        self.fs.set_git_history(history);
        self.mark_dirty();
    }

    pub fn clear_git_history(&mut self) {
        self.fs.clear_git_history();
        self.mark_dirty();
    }

    pub fn set_git_unavailable_reason(&mut self, reason: GitHistoryUnavailableReason) {
        self.fs.set_git_unavailable_reason(reason);
        self.mark_dirty();
    }

    pub fn set_options(&mut self, options: AnalyzeOptions) {
        self.options = options;
        self.mark_dirty();
    }

    pub fn invalidate(&mut self) {
        self.cached = None;
    }

    #[must_use]
    pub fn root(&self) -> &str {
        self.fs.root()
    }

    #[must_use]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    #[must_use]
    pub const fn is_dirty(&self) -> bool {
        self.cached.is_none()
    }

    #[must_use]
    pub fn file_count(&self) -> usize {
        self.fs.files().len()
    }

    #[must_use]
    pub fn list_files(&self) -> Vec<String> {
        self.fs.files().keys().cloned().collect()
    }

    #[must_use]
    pub fn read_file(&self, path: &str) -> Option<&str> {
        self.fs.read_file(path)
    }

    #[must_use]
    pub fn options(&self) -> &AnalyzeOptions {
        &self.options
    }

    #[must_use]
    pub fn source(&self) -> &MemoryFs {
        &self.fs
    }

    #[must_use]
    pub fn cached_model(&self) -> Option<&WorkspaceModel> {
        self.cached.as_ref()
    }

    pub fn analyze(&mut self) -> Result<&WorkspaceModel, SdkError> {
        self.analyze_with_progress(|_, _| {})
    }

    pub fn analyze_with_progress<F>(&mut self, on_progress: F) -> Result<&WorkspaceModel, SdkError>
    where
        F: FnMut(&str, Option<&str>),
    {
        if self.cached.is_none() {
            let model =
                SpyglassSdk::new().analyze_with_progress(&self.fs, &self.options, on_progress)?;
            self.cached = Some(model);
        }
        self.cached
            .as_ref()
            .ok_or_else(|| SdkError::SemanticEngine("cached workspace model missing".to_owned()))
    }

    pub fn model(&mut self) -> Result<&WorkspaceModel, SdkError> {
        self.analyze()
    }

    pub fn summary(&mut self) -> Result<WorkspaceSummary, SdkError> {
        Ok(WorkspaceSummary::from_model(self.analyze()?))
    }

    pub fn check(&mut self) -> Result<CheckOutcome, SdkError> {
        Ok(self.analyze()?.check())
    }

    pub fn rules_lens(&mut self) -> Result<&RulesEnvelope, SdkError> {
        Ok(self.analyze()?.rules_lens())
    }

    pub fn manifest(&mut self) -> Result<&DatasetManifestV5, SdkError> {
        Ok(self.analyze()?.manifest())
    }

    pub fn modules_index(&mut self) -> Result<&SemanticsModuleIndexV5, SdkError> {
        Ok(self.analyze()?.modules_index())
    }

    pub fn dependency_inventory(&mut self) -> Result<&DependencyInventory, SdkError> {
        Ok(self.analyze()?.dependency_inventory())
    }

    pub fn surface(&mut self, package: &str) -> Result<&SurfaceReportV35, SdkError> {
        self.analyze()?
            .surface(package)
            .ok_or_else(|| SdkError::UnknownPackage {
                package: package.to_owned(),
            })
    }

    pub fn internals(&mut self, package: &str) -> Result<&PackageInternals, SdkError> {
        self.analyze()?
            .internals(package)
            .ok_or_else(|| SdkError::UnknownPackage {
                package: package.to_owned(),
            })
    }

    pub fn lens(&mut self, lens: &str) -> Result<serde_json::Value, SdkError> {
        self.analyze()?.lens_json(lens)
    }

    pub fn workspace_report(&mut self) -> Result<&WorkspaceReport, SdkError> {
        Ok(&self.analyze()?.workspace_report)
    }

    pub fn projection(&mut self, name: &str) -> Result<serde_json::Value, SdkError> {
        self.analyze()?.projection_json(name)
    }

    pub fn to_virtual_files(&mut self) -> Result<BTreeMap<String, String>, SdkError> {
        self.analyze()?.to_virtual_files()
    }

    pub fn list_virtual_files(&mut self) -> Result<Vec<String>, SdkError> {
        Ok(self.analyze()?.list_virtual_files())
    }

    pub fn read_virtual_file(&mut self, path: &str) -> Result<Option<String>, SdkError> {
        self.analyze()?.read_virtual_file(path)
    }

    pub fn write_to_sink(&mut self, sink: &mut dyn DatasetSink) -> Result<(), SdkError> {
        self.analyze()?.write_to_sink(sink)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vfs::MemoryDatasetSink;

    fn sample_snapshot() -> WorkspaceSnapshotInput {
        let mut files = BTreeMap::new();
        files.insert(
            "package.json".to_owned(),
            r#"{"name":"demo","private":true,"workspaces":["packages/*"]}"#.to_owned(),
        );
        files.insert(
            "tsconfig.json".to_owned(),
            r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ES2022"}}"#
                .to_owned(),
        );
        files.insert(
            "packages/core/package.json".to_owned(),
            r#"{"name":"@demo/core","private":true,"exports":{".":"./src/index.ts"}}"#.to_owned(),
        );
        files.insert(
            "packages/core/src/index.ts".to_owned(),
            "export function greet(name: string): string { return name; }\n".to_owned(),
        );
        WorkspaceSnapshotInput {
            root: "/demo".to_owned(),
            files,
            config: None,
            git: None,
            git_unavailable_reason: None,
            options: None,
        }
    }

    #[test]
    fn workspace_revision_cache_and_queries() {
        let mut ws = Workspace::from_snapshot(sample_snapshot()).unwrap();
        assert_eq!(ws.root(), "/demo");
        assert_eq!(ws.revision(), 0);
        assert!(ws.is_dirty());
        assert_eq!(ws.file_count(), 4);
        assert!(ws.cached_model().is_none());

        let summary = ws.summary().unwrap();
        assert_eq!(summary.packages, vec!["@demo/core".to_owned()]);
        assert!(!ws.is_dirty());
        assert!(ws.cached_model().is_some());

        assert!(ws.surface("@demo/core").is_ok());
        assert!(ws.surface("packages/core").is_ok());
        assert!(ws.internals("@demo/core").is_ok());
        assert!(matches!(
            ws.surface("@demo/missing"),
            Err(SdkError::UnknownPackage { .. })
        ));
        assert_eq!(ws.check().unwrap(), CheckOutcome::Clean);
        assert!(ws.lens("package-sizes").is_ok());
        assert!(ws.projection("overview").is_ok());
        assert_eq!(ws.manifest().unwrap().counts.packages, 1);
        let module_count = ws.modules_index().unwrap().modules.len();
        assert!(module_count > 0);
        assert_eq!(summary.modules, module_count);

        let mut sink = MemoryDatasetSink::new();
        ws.write_to_sink(&mut sink).unwrap();
        assert!(sink.get("manifest.json").is_some());

        let rev_before = ws.revision();
        ws.put_file("packages/core/src/extra.ts", "export const x = 1;\n")
            .unwrap();
        assert_eq!(ws.revision(), rev_before + 1);
        assert!(ws.is_dirty());
        assert!(ws.cached_model().is_none());

        let rev_batch = ws.revision();
        assert!(matches!(
            ws.put_files([("packages/core/src/ok.ts", "1"), ("../escape.ts", "2")]),
            Err(SdkError::InvalidPath { .. })
        ));
        assert_eq!(ws.revision(), rev_batch);
        assert!(ws.read_file("packages/core/src/ok.ts").is_none());

        assert!(ws.remove_file("packages/core/src/extra.ts").unwrap());
        assert_eq!(ws.revision(), rev_batch + 1);
    }

    #[test]
    fn load_snapshot_resets_options_to_default_when_omitted() {
        let mut ws = Workspace::from_snapshot(sample_snapshot()).unwrap();
        ws.set_options(AnalyzeOptions {
            include_internals: false,
            analyzed_at: Some("2026-06-01T00:00:00.000Z".to_owned()),
            ..AnalyzeOptions::default()
        });
        assert!(!ws.options().include_internals);
        assert_eq!(
            ws.options().analyzed_at.as_deref(),
            Some("2026-06-01T00:00:00.000Z")
        );

        let mut next = sample_snapshot();
        next.options = None;
        ws.load_snapshot(next).unwrap();
        assert_eq!(ws.options(), &AnalyzeOptions::default());
    }

    #[test]
    fn set_git_unavailable_reason_clears_previous_git_history() {
        let mut ws = Workspace::from_snapshot(sample_snapshot()).unwrap();
        ws.set_git_history(GitHistoryInput {
            log: "commit 1111111111111111111111111111111111111111\t2026-01-01T00:00:00Z\nM\tpackages/core/src/index.ts\n"
                .to_owned(),
            shallow: false,
            tracked_files: Some(vec!["packages/core/src/index.ts".to_owned()]),
        });
        let first_surface =
            serde_json::to_value(ws.analyze().unwrap().surface("@demo/core").unwrap()).unwrap();
        assert_eq!(first_surface["churn"]["available"], serde_json::json!(true));

        ws.set_git_unavailable_reason(GitHistoryUnavailableReason::NotGitRepository);
        let second_surface =
            serde_json::to_value(ws.analyze().unwrap().surface("@demo/core").unwrap()).unwrap();
        assert_eq!(
            second_surface["churn"]["available"],
            serde_json::json!(false)
        );
        assert_eq!(
            second_surface["churn"]["reason"],
            serde_json::json!("not-git-repository")
        );
    }
}
