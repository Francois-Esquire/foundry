use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use spyglass_core::WorkspaceConfig;
use spyglass_core::dependencies::DependencyInventory;
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::lenses::rules::CheckOutcome;
use spyglass_core::workspace::ingest::WorkspaceReport;

use crate::SdkError;
use crate::envelopes::{DatasetManifestV5, RulesEnvelope, SemanticsModuleIndexV5};
use crate::model::{AnalyzeOptions, WorkspaceModel};
use crate::registry::{WorkspaceDescriptor, Workspaces, validate_workspace_id};
use crate::surface_envelope::SurfaceReportV35;
use crate::vfs::GitHistoryInput;
use crate::workspace::{Workspace, WorkspaceSnapshotInput};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSummary {
    pub root: String,
    pub packages: Vec<String>,
    pub modules: usize,
    pub diagnostics: usize,
    pub check_outcome: CheckOutcome,
    pub exit_code: i32,
}

impl WorkspaceSummary {
    pub(crate) fn from_model(model: &WorkspaceModel) -> Self {
        let outcome = model.check();
        Self {
            root: model.root.clone(),
            packages: model.packages.iter().map(|p| p.id.clone()).collect(),
            modules: model.envelopes.module_index.modules.len(),
            diagnostics: model.diagnostics.len(),
            check_outcome: outcome,
            exit_code: outcome.exit_code(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum SessionRequest {
    CreateWorkspace {
        workspace_id: String,
        root: String,
        #[serde(default)]
        snapshot: Option<WorkspaceSnapshotInput>,
    },
    RemoveWorkspace {
        workspace_id: String,
    },
    ListWorkspaces,
    LoadSnapshot {
        workspace_id: String,
        snapshot: WorkspaceSnapshotInput,
    },
    PutFiles {
        workspace_id: String,
        files: BTreeMap<String, String>,
    },
    RemoveFiles {
        workspace_id: String,
        paths: Vec<String>,
    },
    SetConfig {
        workspace_id: String,
        config: Option<WorkspaceConfig>,
    },
    SetGitHistory {
        workspace_id: String,
        git: Option<GitHistoryInput>,
    },
    SetOptions {
        workspace_id: String,
        options: AnalyzeOptions,
    },
    Analyze {
        workspace_id: String,
    },
    Check {
        workspace_id: String,
    },
    QueryManifest {
        workspace_id: String,
    },
    QueryModulesIndex {
        workspace_id: String,
    },
    QuerySurface {
        workspace_id: String,
        package: String,
    },
    QueryInternals {
        workspace_id: String,
        package: String,
    },
    QueryLens {
        workspace_id: String,
        lens: String,
    },
    QueryWorkspace {
        workspace_id: String,
    },
    QueryProjection {
        workspace_id: String,
        projection: String,
    },
    QueryDependencyInventory {
        workspace_id: String,
    },
    ExportVirtualFiles {
        workspace_id: String,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SessionResponse {
    CreateWorkspace {
        descriptor: WorkspaceDescriptor,
    },
    RemoveWorkspace {
        workspace_id: String,
    },
    ListWorkspaces {
        workspaces: Vec<WorkspaceDescriptor>,
    },
    LoadSnapshot {
        descriptor: WorkspaceDescriptor,
    },
    PutFiles {
        descriptor: WorkspaceDescriptor,
        count: usize,
    },
    RemoveFiles {
        descriptor: WorkspaceDescriptor,
        count: usize,
    },
    SetConfig {
        descriptor: WorkspaceDescriptor,
    },
    SetGitHistory {
        descriptor: WorkspaceDescriptor,
    },
    SetOptions {
        descriptor: WorkspaceDescriptor,
    },
    Analyze {
        descriptor: WorkspaceDescriptor,
        summary: WorkspaceSummary,
    },
    Check {
        workspace_id: String,
        revision: u64,
        check_outcome: CheckOutcome,
        exit_code: i32,
        rules: Box<RulesEnvelope>,
    },
    QueryManifest {
        workspace_id: String,
        revision: u64,
        manifest: Box<DatasetManifestV5>,
    },
    QueryModulesIndex {
        workspace_id: String,
        revision: u64,
        modules_index: Box<SemanticsModuleIndexV5>,
    },
    QuerySurface {
        workspace_id: String,
        revision: u64,
        package: String,
        report: Box<SurfaceReportV35>,
    },
    QueryInternals {
        workspace_id: String,
        revision: u64,
        package: String,
        internals: Box<PackageInternals>,
    },
    QueryLens {
        workspace_id: String,
        revision: u64,
        lens: String,
        data: serde_json::Value,
    },
    QueryWorkspace {
        workspace_id: String,
        revision: u64,
        report: Box<WorkspaceReport>,
    },
    QueryProjection {
        workspace_id: String,
        revision: u64,
        projection: String,
        data: serde_json::Value,
    },
    QueryDependencyInventory {
        workspace_id: String,
        revision: u64,
        inventory: Option<Box<DependencyInventory>>,
    },
    ExportVirtualFiles {
        workspace_id: String,
        revision: u64,
        files: BTreeMap<String, String>,
    },
    Error {
        error: String,
    },
}

#[derive(Debug, Clone, Default)]
pub struct SdkSession {
    workspaces: Workspaces,
}

impl SdkSession {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub fn workspaces(&self) -> &Workspaces {
        &self.workspaces
    }

    #[must_use]
    pub fn workspaces_mut(&mut self) -> &mut Workspaces {
        &mut self.workspaces
    }

    pub fn dispatch(&mut self, request: SessionRequest) -> SessionResponse {
        match self.dispatch_inner(request) {
            Ok(response) => response,
            Err(err) => SessionResponse::Error {
                error: err.to_string(),
            },
        }
    }

    fn dispatch_inner(&mut self, request: SessionRequest) -> Result<SessionResponse, SdkError> {
        match request {
            SessionRequest::CreateWorkspace {
                workspace_id,
                root,
                snapshot,
            } => {
                let workspace_id = validate_workspace_id(workspace_id)?;
                if self.workspaces.contains(&workspace_id) {
                    return Err(SdkError::WorkspaceAlreadyExists { workspace_id });
                }
                let workspace = match snapshot {
                    Some(mut snap) => {
                        if snap.root.trim().is_empty() {
                            snap.root = root;
                        }
                        Workspace::from_snapshot(snap)?
                    }
                    None => Workspace::new(root),
                };
                let inserted = self.workspaces.insert(workspace_id.clone(), workspace)?;
                Ok(SessionResponse::CreateWorkspace {
                    descriptor: WorkspaceDescriptor::from_workspace(&workspace_id, inserted),
                })
            }
            SessionRequest::RemoveWorkspace { workspace_id } => {
                if self.workspaces.remove(&workspace_id).is_some() {
                    Ok(SessionResponse::RemoveWorkspace { workspace_id })
                } else {
                    Err(SdkError::UnknownWorkspace { workspace_id })
                }
            }
            SessionRequest::ListWorkspaces => Ok(SessionResponse::ListWorkspaces {
                workspaces: self.workspaces.descriptors(),
            }),
            SessionRequest::LoadSnapshot {
                workspace_id,
                snapshot,
            } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                ws.load_snapshot(snapshot)?;
                Ok(SessionResponse::LoadSnapshot {
                    descriptor: WorkspaceDescriptor::from_workspace(&workspace_id, ws),
                })
            }
            SessionRequest::PutFiles {
                workspace_id,
                files,
            } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let count = ws.put_files(files)?;
                Ok(SessionResponse::PutFiles {
                    descriptor: WorkspaceDescriptor::from_workspace(&workspace_id, ws),
                    count,
                })
            }
            SessionRequest::RemoveFiles {
                workspace_id,
                paths,
            } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let count = ws.remove_files(paths)?;
                Ok(SessionResponse::RemoveFiles {
                    descriptor: WorkspaceDescriptor::from_workspace(&workspace_id, ws),
                    count,
                })
            }
            SessionRequest::SetConfig {
                workspace_id,
                config,
            } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                match config {
                    Some(cfg) => ws.set_config(cfg),
                    None => ws.clear_config(),
                }
                Ok(SessionResponse::SetConfig {
                    descriptor: WorkspaceDescriptor::from_workspace(&workspace_id, ws),
                })
            }
            SessionRequest::SetGitHistory { workspace_id, git } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                match git {
                    Some(history) => ws.set_git_history(history),
                    None => ws.clear_git_history(),
                }
                Ok(SessionResponse::SetGitHistory {
                    descriptor: WorkspaceDescriptor::from_workspace(&workspace_id, ws),
                })
            }
            SessionRequest::SetOptions {
                workspace_id,
                options,
            } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                ws.set_options(options);
                Ok(SessionResponse::SetOptions {
                    descriptor: WorkspaceDescriptor::from_workspace(&workspace_id, ws),
                })
            }
            SessionRequest::Analyze { workspace_id } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let summary = ws.summary()?;
                Ok(SessionResponse::Analyze {
                    descriptor: WorkspaceDescriptor::from_workspace(&workspace_id, ws),
                    summary,
                })
            }
            SessionRequest::Check { workspace_id } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let model = ws.analyze()?;
                let check_outcome = model.check();
                let rules = Box::new(model.rules_lens().clone());
                Ok(SessionResponse::Check {
                    workspace_id,
                    revision,
                    check_outcome,
                    exit_code: check_outcome.exit_code(),
                    rules,
                })
            }
            SessionRequest::QueryManifest { workspace_id } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let manifest = Box::new(ws.manifest()?.clone());
                Ok(SessionResponse::QueryManifest {
                    workspace_id,
                    revision,
                    manifest,
                })
            }
            SessionRequest::QueryModulesIndex { workspace_id } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let modules_index = Box::new(ws.modules_index()?.clone());
                Ok(SessionResponse::QueryModulesIndex {
                    workspace_id,
                    revision,
                    modules_index,
                })
            }
            SessionRequest::QuerySurface {
                workspace_id,
                package,
            } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let report = ws.surface(&package)?;
                let pkg_id = report
                    .target
                    .name
                    .clone()
                    .unwrap_or_else(|| report.target.path.clone());
                let report = Box::new(report.clone());
                Ok(SessionResponse::QuerySurface {
                    workspace_id,
                    revision,
                    package: pkg_id,
                    report,
                })
            }
            SessionRequest::QueryInternals {
                workspace_id,
                package,
            } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let internals = ws.internals(&package)?;
                let pkg_id = internals.topology.package.id.clone();
                let internals = Box::new(internals.clone());
                Ok(SessionResponse::QueryInternals {
                    workspace_id,
                    revision,
                    package: pkg_id,
                    internals,
                })
            }
            SessionRequest::QueryLens { workspace_id, lens } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let data = ws.lens(&lens)?;
                Ok(SessionResponse::QueryLens {
                    workspace_id,
                    revision,
                    lens,
                    data,
                })
            }
            SessionRequest::QueryWorkspace { workspace_id } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let report = Box::new(ws.workspace_report()?.clone());
                Ok(SessionResponse::QueryWorkspace {
                    workspace_id,
                    revision,
                    report,
                })
            }
            SessionRequest::QueryProjection {
                workspace_id,
                projection,
            } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let data = ws.projection(&projection)?;
                Ok(SessionResponse::QueryProjection {
                    workspace_id,
                    revision,
                    projection,
                    data,
                })
            }
            SessionRequest::QueryDependencyInventory { workspace_id } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let inventory = ws.dependency_inventory()?.cloned().map(Box::new);
                Ok(SessionResponse::QueryDependencyInventory {
                    workspace_id,
                    revision,
                    inventory,
                })
            }
            SessionRequest::ExportVirtualFiles { workspace_id } => {
                let ws = self.workspaces.require_mut(&workspace_id)?;
                let revision = ws.revision();
                let files = ws.to_virtual_files()?;
                Ok(SessionResponse::ExportVirtualFiles {
                    workspace_id,
                    revision,
                    files,
                })
            }
        }
    }

    #[must_use]
    pub fn dispatch_json(&mut self, request_json: &str) -> String {
        let request: SessionRequest = match serde_json::from_str(request_json) {
            Ok(req) => req,
            Err(err) => {
                let err_resp = SessionResponse::Error {
                    error: format!("invalid session request JSON: {err}"),
                };
                return serde_json::to_string(&err_resp).unwrap_or_else(|_| {
                    r#"{"kind":"error","error":"serialization failure"}"#.to_owned()
                });
            }
        };
        let response = self.dispatch(request);
        serde_json::to_string(&response).unwrap_or_else(|err| {
            let fallback = SessionResponse::Error {
                error: format!("serialize error: {err}"),
            };
            serde_json::to_string(&fallback).unwrap_or_else(|_| {
                r#"{"kind":"error","error":"serialization failure"}"#.to_owned()
            })
        })
    }
}
