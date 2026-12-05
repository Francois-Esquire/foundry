pub mod bindings;
pub mod bridge;
pub mod discovery;
pub mod envelopes;
pub mod model;
pub mod registry;
pub mod surface_envelope;
pub mod vfs;
pub mod workspace;

use thiserror::Error;

pub use bindings::{SdkSession, SessionRequest, SessionResponse, WorkspaceSummary};
pub use bridge::{
    SurfaceBuildContext, build_git_history_with_reason, build_git_history_with_shallow,
    build_surface_report_for_package, build_workspace_module_graph, compute_package_gravity,
    to_ingest_surface_report, to_package_local_report,
};
pub use discovery::{
    DiscoveredPackage, WorkspaceDiscovery, discover_workspace, matches_workspace_patterns,
    path_within_package,
};
pub use envelopes::{
    DEPENDENCY_INVENTORY_FILE, DatasetEnvelopesInputV5, DatasetEnvelopesV5, DatasetManifestOptions,
    DatasetManifestV5, LensEnvelopes, RuleMissing, RulesEnvelope, SemanticsModuleEdgeShardV5,
    SemanticsModuleIndexV5, SemanticsModuleShardV5, build_dataset_envelopes_v5,
    build_dataset_manifest_v5, build_lens_envelopes,
};
pub use model::{AnalyzeOptions, SpyglassSdk, WorkspaceModel};
pub use registry::{WorkspaceDescriptor, Workspaces};
pub use spyglass_core::dependencies::DependencyInventory;
pub use surface_envelope::{
    SurfaceCoreFieldsV35, SurfaceCoreInputV35, SurfaceReportV35, build_surface_core_v35,
};
pub use vfs::{
    DEFAULT_CONFIG_PATH, DatasetSink, GitHistoryInput, MemoryDatasetSink, MemoryFs,
    WorkspaceSource, encode_package_file, normalize_rel_path, normalize_root_path,
};
pub use workspace::{Workspace, WorkspaceSnapshotInput};

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum SdkError {
    #[error("I/O error at '{path}': {message}")]
    Io { path: String, message: String },
    #[error("invalid workspace path '{path}'")]
    InvalidPath { path: String },
    #[error("invalid Spyglass configuration at '{path}': {message}")]
    InvalidConfig { path: String, message: String },
    #[error("semantic engine failure: {0}")]
    SemanticEngine(String),
    #[error("unknown lens '{lens}'")]
    UnknownLens { lens: String },
    #[error("unknown projection '{projection}'")]
    UnknownProjection { projection: String },
    #[error("unknown package '{package}'")]
    UnknownPackage { package: String },
    #[error("unknown workspace '{workspace_id}'")]
    UnknownWorkspace { workspace_id: String },
    #[error("invalid workspace id '{workspace_id}'")]
    InvalidWorkspaceId { workspace_id: String },
    #[error("workspace '{workspace_id}' already exists")]
    WorkspaceAlreadyExists { workspace_id: String },
    #[error("serialization failure: {0}")]
    Serialization(String),
}

#[cfg(test)]
mod tests {
    use spyglass_core::WorkspaceConfig;
    use spyglass_core::config::domains::DomainDeclaration;
    use spyglass_core::config::rules::{Rule, RuleEffect, RuleOperator};
    use spyglass_core::lenses::rules::CheckOutcome;

    use super::*;

    fn multi_package_memory_fs() -> MemoryFs {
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

        MemoryFs::new("/virtual-repo")
            .with_config(config)
            .with_file(
                "package.json",
                r#"{
                  "name": "virtual-monorepo",
                  "private": true,
                  "workspaces": ["packages/*"]
                }"#,
            )
            .with_file(
                "tsconfig.json",
                r#"{
                  "compilerOptions": {
                    "module": "ESNext",
                    "moduleResolution": "Bundler",
                    "target": "ES2022",
                    "strict": false
                  }
                }"#,
            )
            .with_file(
                "packages/core/package.json",
                r#"{
                  "name": "@acme/core",
                  "private": true,
                  "exports": {
                    ".": "./src/index.ts"
                  }
                }"#,
            )
            .with_file(
                "packages/core/src/order.ts",
                r#"
export interface Order {
  id: string;
  total: number;
}

export function formatOrder(order: Order): string {
  return `${order.id}:${order.total}`;
}
"#,
            )
            .with_file(
                "packages/core/src/index.ts",
                r#"
export type { Order } from "./order";
export { formatOrder } from "./order";
export function unusedHelper(flag: boolean): number {
  return flag ? 1 : 0;
}
"#,
            )
            .with_file(
                "packages/app/package.json",
                r#"{
                  "name": "@acme/app",
                  "private": true,
                  "exports": {
                    ".": "./src/index.ts"
                  }
                }"#,
            )
            .with_file(
                "packages/app/src/index.ts",
                r#"
import { formatOrder, type Order } from "@acme/core";

export function renderOrder(order: Order): string {
  return formatOrder(order);
}
"#,
            )
    }

    #[test]
    fn end_to_end_virtual_workspace_sdk_model_lenses_and_json_bindings() {
        let fs = multi_package_memory_fs();
        let sdk = SpyglassSdk::new();
        let model = sdk
            .analyze(&fs, &AnalyzeOptions::default())
            .expect("analyze virtual workspace");

        assert_eq!(model.packages.len(), 2);
        let core_surface = model.surface("@acme/core").expect("@acme/core surface");
        assert_eq!(core_surface.schema_version, 35);
        assert_eq!(core_surface.target.name.as_deref(), Some("@acme/core"));
        assert!(core_surface.summary.package_public_symbols >= 2);
        assert_eq!(core_surface.dependencies.consumer_packages, 1);

        let app_surface = model.surface("@acme/app").expect("@acme/app surface");
        assert_eq!(app_surface.dependencies.dependency_packages, 1);

        let core_internals = model.internals("@acme/core").expect("@acme/core internals");
        assert!(core_internals.topology.modules.len() >= 2);

        assert_eq!(model.envelopes.lenses.package_sizes.packages.len(), 2);
        assert_eq!(model.envelopes.lenses.import_traffic.pairs.len(), 1);
        assert_eq!(
            model.envelopes.lenses.import_traffic.pairs[0].from,
            "@acme/app"
        );
        assert_eq!(
            model.envelopes.lenses.import_traffic.pairs[0].to,
            "@acme/core"
        );
        assert!(!model.envelopes.lenses.nesting.folders.is_empty());
        assert_eq!(model.check(), CheckOutcome::Violations);
        assert_eq!(model.rules_lens().violations.len(), 1);

        let virtual_files = model.to_virtual_files().expect("virtual files");
        for expected in [
            "manifest.json",
            "dependencies/inventory.json",
            "workspace.json",
            "concepts/index.json",
            "packages/@acme__core.json",
            "packages/@acme__app.json",
            "packages/@acme__core.projection.json",
            "packages/@acme__app.projection.json",
            "internals/@acme__core.json",
            "internals/@acme__app.json",
            "projections/manifest.json",
            "projections/overview.json",
            "projections/package-roles.json",
            "projections/directions.json",
            "projections/boundaries.json",
            "projections/dependency-graph.json",
            "projections/implementation-flow.json",
            "projections/behavior-flow.json",
            "projections/patterns.json",
            "lenses/domains.json",
            "lenses/file-roles.json",
            "lenses/frequent-change.json",
            "lenses/import-traffic.json",
            "lenses/nesting.json",
            "lenses/package-sizes.json",
            "lenses/placement.json",
            "lenses/proximity.json",
            "lenses/responsibility-groups.json",
            "lenses/rules.json",
            "modules/index.json",
            "modules/@acme__core.json",
            "modules/@acme__app.json",
            "modules/edges/@acme__core.json",
            "modules/edges/@acme__app.json",
        ] {
            assert!(
                virtual_files.contains_key(expected),
                "missing virtual dataset file {expected}"
            );
        }

        let mut sink = MemoryDatasetSink::new();
        model
            .write_to_sink(&mut sink)
            .expect("write to memory sink");
        assert_eq!(sink.files(), &virtual_files);

        let mut session = SdkSession::new();
        let create_req = serde_json::json!({
            "op": "createWorkspace",
            "workspaceId": "ws-1",
            "root": "/virtual-repo",
            "snapshot": {
                "root": "/virtual-repo",
                "files": fs.files()
            }
        });
        let create_resp: SessionResponse =
            serde_json::from_str(&session.dispatch_json(&create_req.to_string()))
                .expect("createWorkspace response");
        assert!(matches!(
            create_resp,
            SessionResponse::CreateWorkspace { .. }
        ));

        let analyze_resp: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "analyze", "workspaceId": "ws-1" }).to_string(),
        ))
        .expect("analyze response");
        match analyze_resp {
            SessionResponse::Analyze { summary, .. } => {
                assert_eq!(summary.packages.len(), 2);
                assert_eq!(summary.modules, model.modules_index().modules.len());
                assert_eq!(summary.check_outcome, CheckOutcome::Clean);
            }
            other => panic!("unexpected response: {other:?}"),
        }

        let lens_resp: SessionResponse = serde_json::from_str(
            &session.dispatch_json(
                &serde_json::json!({
                    "op": "queryLens",
                    "workspaceId": "ws-1",
                    "lens": "import-traffic"
                })
                .to_string(),
            ),
        )
        .expect("lens response");
        assert!(matches!(lens_resp, SessionResponse::QueryLens { .. }));

        let ws_resp: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "queryWorkspace", "workspaceId": "ws-1" }).to_string(),
        ))
        .expect("workspace response");
        assert!(matches!(ws_resp, SessionResponse::QueryWorkspace { .. }));

        let proj_resp: SessionResponse = serde_json::from_str(
            &session.dispatch_json(
                &serde_json::json!({
                    "op": "queryProjection",
                    "workspaceId": "ws-1",
                    "projection": "overview"
                })
                .to_string(),
            ),
        )
        .expect("projection response");
        assert!(matches!(proj_resp, SessionResponse::QueryProjection { .. }));

        let inv_resp: SessionResponse = serde_json::from_str(
            &session.dispatch_json(
                &serde_json::json!({
                    "op": "queryDependencyInventory",
                    "workspaceId": "ws-1"
                })
                .to_string(),
            ),
        )
        .expect("dependency inventory response");
        assert!(matches!(
            inv_resp,
            SessionResponse::QueryDependencyInventory {
                inventory: Some(_),
                ..
            }
        ));
    }

    #[test]
    fn stateful_workspace_caches_queries_and_invalidates_on_mutations() {
        let seed_fs = multi_package_memory_fs();
        let config = seed_fs.config().expect("seed config");

        let mut ws = Workspace::new("/virtual-repo");
        ws.put_files(
            seed_fs
                .files()
                .iter()
                .map(|(k, v)| (k.as_str(), v.as_str())),
        )
        .expect("put seed files");
        ws.set_config(config);

        assert!(ws.is_dirty());
        let rev_before = ws.revision();

        assert_eq!(ws.check().expect("initial check"), CheckOutcome::Violations);
        assert!(!ws.is_dirty());
        assert_eq!(ws.revision(), rev_before);

        let rules_1 = ws.lens("rules").expect("rules lens 1");
        let surface_1 = ws.surface("@acme/core").expect("surface 1").clone();
        let internals_1 = ws.internals("@acme/core").expect("internals 1").clone();
        assert!(!ws.is_dirty());
        assert_eq!(ws.revision(), rev_before);

        assert_eq!(ws.check().expect("cached check"), CheckOutcome::Violations);
        let rules_2 = ws.lens("rules").expect("rules lens 2");
        let surface_2 = ws.surface("@acme/core").expect("surface 2").clone();
        let internals_2 = ws.internals("@acme/core").expect("internals 2").clone();
        assert_eq!(rules_1, rules_2);
        assert_eq!(surface_1, surface_2);
        assert_eq!(internals_1, internals_2);
        assert!(!ws.is_dirty());
        assert_eq!(ws.revision(), rev_before);

        ws.put_file(
            "packages/core/src/index.ts",
            r#"
export type { Order } from "./order";
export { formatOrder } from "./order";
function unusedHelper(flag: boolean): number {
  return flag ? 1 : 0;
}
void unusedHelper;
"#,
        )
        .expect("update index.ts");

        assert!(ws.is_dirty());
        assert_eq!(ws.revision(), rev_before + 1);

        assert_eq!(
            ws.check().expect("post-mutation check"),
            CheckOutcome::Clean
        );
        assert!(!ws.is_dirty());
        assert_eq!(ws.revision(), rev_before + 1);
        assert!(ws.rules_lens().expect("rules lens").violations.is_empty());
    }

    #[test]
    fn sdk_session_isolates_multiple_workspaces_over_json_abi() {
        let mut session = SdkSession::new();
        let alpha_fs = multi_package_memory_fs();
        let alpha_config = alpha_fs.config().expect("alpha config");

        let create_alpha_req = serde_json::json!({
            "op": "createWorkspace",
            "workspaceId": "ws-alpha",
            "root": "/alpha-repo",
            "snapshot": {
                "root": "/alpha-repo",
                "files": alpha_fs.files(),
                "config": alpha_config,
                "options": {
                    "analyzedAt": "2026-01-01T00:00:00.000Z"
                }
            }
        });
        let create_alpha_resp: SessionResponse =
            serde_json::from_str(&session.dispatch_json(&create_alpha_req.to_string()))
                .expect("create ws-alpha response");
        assert!(matches!(
            create_alpha_resp,
            SessionResponse::CreateWorkspace { ref descriptor }
                if descriptor.id == "ws-alpha" && descriptor.root == "/alpha-repo" && descriptor.dirty
        ));

        let create_beta_req = serde_json::json!({
            "op": "createWorkspace",
            "workspaceId": "ws-beta",
            "root": "/beta-repo"
        });
        let create_beta_resp: SessionResponse =
            serde_json::from_str(&session.dispatch_json(&create_beta_req.to_string()))
                .expect("create ws-beta response");
        assert!(matches!(
            create_beta_resp,
            SessionResponse::CreateWorkspace { ref descriptor }
                if descriptor.id == "ws-beta" && descriptor.file_count == 0
        ));

        let put_beta_req = serde_json::json!({
            "op": "putFiles",
            "workspaceId": "ws-beta",
            "files": {
                "package.json": r#"{"name":"beta-monorepo","private":true,"workspaces":["packages/*"]}"#,
                "tsconfig.json": r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ES2022"}}"#,
                "packages/lib/package.json": r#"{"name":"@beta/lib","private":true,"exports":{".":"./src/index.ts"}}"#,
                "packages/lib/src/index.ts": "export function double(n: number): number { return n * 2; }\n"
            }
        });
        let put_beta_resp: SessionResponse =
            serde_json::from_str(&session.dispatch_json(&put_beta_req.to_string()))
                .expect("putFiles ws-beta response");
        let beta_rev_initial = match put_beta_resp {
            SessionResponse::PutFiles { descriptor, count } => {
                assert_eq!(count, 4);
                assert_eq!(descriptor.file_count, 4);
                descriptor.revision
            }
            other => panic!("unexpected putFiles response: {other:?}"),
        };

        let list_resp: SessionResponse = serde_json::from_str(
            &session.dispatch_json(&serde_json::json!({ "op": "listWorkspaces" }).to_string()),
        )
        .expect("listWorkspaces response");
        match list_resp {
            SessionResponse::ListWorkspaces { workspaces } => {
                assert_eq!(workspaces.len(), 2);
                assert_eq!(workspaces[0].id, "ws-alpha");
                assert_eq!(workspaces[1].id, "ws-beta");
            }
            other => panic!("unexpected listWorkspaces response: {other:?}"),
        }

        let alpha_check: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "check", "workspaceId": "ws-alpha" }).to_string(),
        ))
        .expect("alpha check");
        assert!(matches!(
            alpha_check,
            SessionResponse::Check {
                check_outcome: CheckOutcome::Violations,
                exit_code: 3,
                ..
            }
        ));

        let beta_check: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "check", "workspaceId": "ws-beta" }).to_string(),
        ))
        .expect("beta check");
        assert!(matches!(
            beta_check,
            SessionResponse::Check {
                check_outcome: CheckOutcome::Clean,
                exit_code: 0,
                ..
            }
        ));

        let alpha_lens: SessionResponse = serde_json::from_str(
            &session.dispatch_json(
                &serde_json::json!({
                    "op": "queryLens",
                    "workspaceId": "ws-alpha",
                    "lens": "rules"
                })
                .to_string(),
            ),
        )
        .expect("alpha queryLens");
        assert!(
            matches!(alpha_lens, SessionResponse::QueryLens { ref lens, .. } if lens == "rules")
        );

        let alpha_surface: SessionResponse = serde_json::from_str(
            &session.dispatch_json(
                &serde_json::json!({
                    "op": "querySurface",
                    "workspaceId": "ws-alpha",
                    "package": "@acme/core"
                })
                .to_string(),
            ),
        )
        .expect("alpha querySurface");
        assert!(matches!(
            alpha_surface,
            SessionResponse::QuerySurface { .. }
        ));

        let alpha_manifest: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "queryManifest", "workspaceId": "ws-alpha" }).to_string(),
        ))
        .expect("alpha queryManifest");
        match alpha_manifest {
            SessionResponse::QueryManifest { manifest, .. } => {
                assert_eq!(manifest.counts.packages, 2);
            }
            other => panic!("unexpected alpha manifest: {other:?}"),
        }

        let beta_export_before = match serde_json::from_str::<SessionResponse>(
            &session.dispatch_json(
                &serde_json::json!({ "op": "exportVirtualFiles", "workspaceId": "ws-beta" })
                    .to_string(),
            ),
        )
        .expect("beta export before")
        {
            SessionResponse::ExportVirtualFiles {
                files, revision, ..
            } => {
                assert_eq!(revision, beta_rev_initial);
                assert!(files.contains_key("packages/@beta__lib.json"));
                assert!(!files.contains_key("packages/@acme__core.json"));
                files
            }
            other => panic!("unexpected beta export: {other:?}"),
        };

        let fix_alpha_req = serde_json::json!({
            "op": "putFiles",
            "workspaceId": "ws-alpha",
            "files": {
                "packages/core/src/index.ts": "export type { Order } from \"./order\";\nexport { formatOrder } from \"./order\";\n"
            }
        });
        let fix_alpha_resp: SessionResponse =
            serde_json::from_str(&session.dispatch_json(&fix_alpha_req.to_string()))
                .expect("fix ws-alpha");
        assert!(matches!(
            fix_alpha_resp,
            SessionResponse::PutFiles { ref descriptor, count: 1 } if descriptor.revision == 1
        ));

        let alpha_check_after: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "check", "workspaceId": "ws-alpha" }).to_string(),
        ))
        .expect("alpha check after");
        assert!(matches!(
            alpha_check_after,
            SessionResponse::Check {
                check_outcome: CheckOutcome::Clean,
                revision: 1,
                ..
            }
        ));

        let beta_desc = session
            .workspaces()
            .descriptors()
            .into_iter()
            .find(|d| d.id == "ws-beta")
            .expect("ws-beta descriptor");
        assert_eq!(beta_desc.revision, beta_rev_initial);
        assert!(!beta_desc.dirty);

        let beta_export_after = match serde_json::from_str::<SessionResponse>(
            &session.dispatch_json(
                &serde_json::json!({ "op": "exportVirtualFiles", "workspaceId": "ws-beta" })
                    .to_string(),
            ),
        )
        .expect("beta export after")
        {
            SessionResponse::ExportVirtualFiles { files, .. } => files,
            other => panic!("unexpected beta export after: {other:?}"),
        };
        assert_eq!(beta_export_before, beta_export_after);

        let unknown_ws: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "check", "workspaceId": "ws-missing" }).to_string(),
        ))
        .expect("unknown ws");
        assert!(matches!(
            unknown_ws,
            SessionResponse::Error { ref error } if error.contains("ws-missing")
        ));

        let unknown_pkg: SessionResponse = serde_json::from_str(
            &session.dispatch_json(
                &serde_json::json!({
                    "op": "querySurface",
                    "workspaceId": "ws-alpha",
                    "package": "@beta/lib"
                })
                .to_string(),
            ),
        )
        .expect("unknown pkg");
        assert!(matches!(
            unknown_pkg,
            SessionResponse::Error { ref error } if error.contains("@beta/lib")
        ));

        let remove_resp: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "removeWorkspace", "workspaceId": "ws-alpha" }).to_string(),
        ))
        .expect("remove ws-alpha");
        assert!(matches!(
            remove_resp,
            SessionResponse::RemoveWorkspace { ref workspace_id } if workspace_id == "ws-alpha"
        ));

        let after_remove: SessionResponse = serde_json::from_str(&session.dispatch_json(
            &serde_json::json!({ "op": "check", "workspaceId": "ws-alpha" }).to_string(),
        ))
        .expect("removed ws check");
        assert!(matches!(after_remove, SessionResponse::Error { .. }));

        let remaining: SessionResponse = serde_json::from_str(
            &session.dispatch_json(&serde_json::json!({ "op": "listWorkspaces" }).to_string()),
        )
        .expect("list remaining");
        match remaining {
            SessionResponse::ListWorkspaces { workspaces } => {
                assert_eq!(workspaces.len(), 1);
                assert_eq!(workspaces[0].id, "ws-beta");
            }
            other => panic!("unexpected remaining workspaces: {other:?}"),
        }
    }

    #[test]
    fn git_history_unavailable_reason_propagates_through_memory_fs_hydration_and_surface_envelope()
    {
        use spyglass_core::evolution::churn::GitHistoryUnavailableReason;

        struct NonGitSource {
            inner: MemoryFs,
        }

        impl WorkspaceSource for NonGitSource {
            fn root(&self) -> &str {
                self.inner.root()
            }

            fn list_files(&self) -> Result<Vec<String>, SdkError> {
                self.inner.list_files()
            }

            fn read_text(&self, rel_path: &str) -> Result<Option<String>, SdkError> {
                self.inner.read_text(rel_path)
            }

            fn git_history(&self) -> Result<Option<GitHistoryInput>, SdkError> {
                Ok(None)
            }

            fn git_history_unavailable_reason(&self) -> GitHistoryUnavailableReason {
                GitHistoryUnavailableReason::NotGitRepository
            }

            fn config_override(&self) -> Option<WorkspaceConfig> {
                self.inner.config_override()
            }

            fn config(&self) -> Result<WorkspaceConfig, SdkError> {
                self.inner.config()
            }
        }

        let sdk = SpyglassSdk::new();
        let direct_fs = multi_package_memory_fs()
            .with_git_unavailable_reason(GitHistoryUnavailableReason::NotGitRepository);
        let direct_model = sdk
            .analyze(&direct_fs, &AnalyzeOptions::default())
            .expect("analyze direct memory fs");
        let direct_surface = direct_model
            .surface("@acme/core")
            .expect("direct @acme/core surface");
        let direct_json = serde_json::to_value(direct_surface).expect("serialize direct surface");
        assert_eq!(
            direct_json["churn"]["reason"],
            serde_json::json!("not-git-repository")
        );
        assert_eq!(
            direct_json["hotspots"]["reason"],
            serde_json::json!("not-git-repository")
        );

        let custom_source = NonGitSource {
            inner: multi_package_memory_fs(),
        };
        let hydrated_fs =
            MemoryFs::hydrate_from(&custom_source).expect("hydrate from non-git source");
        assert_eq!(
            hydrated_fs.git_history_unavailable_reason(),
            GitHistoryUnavailableReason::NotGitRepository
        );
        let hydrated_model = sdk
            .analyze(&hydrated_fs, &AnalyzeOptions::default())
            .expect("analyze hydrated memory fs");
        let hydrated_surface = hydrated_model
            .surface("@acme/core")
            .expect("hydrated @acme/core surface");
        let hydrated_json =
            serde_json::to_value(hydrated_surface).expect("serialize hydrated surface");
        assert_eq!(
            hydrated_json["churn"]["reason"],
            serde_json::json!("not-git-repository")
        );
        assert_eq!(
            hydrated_json["hotspots"]["reason"],
            serde_json::json!("not-git-repository")
        );

        let mut reset_fs = direct_fs;
        reset_fs.set_git_history(GitHistoryInput::default());
        assert_eq!(
            reset_fs.git_history_unavailable_reason(),
            GitHistoryUnavailableReason::NotCollected
        );
        reset_fs.set_git_unavailable_reason(GitHistoryUnavailableReason::GitUnavailable);
        assert_eq!(
            reset_fs.git_history_unavailable_reason(),
            GitHistoryUnavailableReason::GitUnavailable
        );
        reset_fs.clear_git_history();
        assert_eq!(
            reset_fs.git_history_unavailable_reason(),
            GitHistoryUnavailableReason::NotCollected
        );
    }
}
