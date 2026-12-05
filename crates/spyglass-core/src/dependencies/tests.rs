use std::collections::BTreeMap;

use serde_json::json;

use super::{
    DeclaredDependencyKind, DependencyAnalysisAvailability, DependencyEdge, DependencyInventory,
    DependencyNodeKind, DependencyPackageRole, DependencyResolutionSource,
    DependencyResolutionState, DependencyResolutionStatus, DependencyUsageMethod,
    ExternalImportSite, InventoryPackageManifest, SkipReason, SkippedDirectory,
    build_dependency_inventory, enrich_dependency_usage, imported_package,
    resolve_dependency_graph,
};

fn build_workspace_inventory(
    manifests: &[(
        &str,
        DependencyPackageRole,
        DependencyAnalysisAvailability,
        String,
    )],
    skipped: &[SkippedDirectory],
) -> DependencyInventory {
    let entries: Vec<InventoryPackageManifest<'_>> = manifests
        .iter()
        .map(|(path, role, analysis, json)| InventoryPackageManifest {
            path,
            role: *role,
            analysis: *analysis,
            manifest_json: json.as_str(),
        })
        .collect();
    build_dependency_inventory("repo", &entries, skipped)
}

fn find_edge<'a>(
    edges: &'a [DependencyEdge],
    source: &str,
    name: &str,
) -> Option<&'a DependencyEdge> {
    edges
        .iter()
        .find(|edge| edge.source == source && edge.name == name)
}

#[test]
fn inventory_registers_unsupported_and_root_packages_without_leaking_exclusions() {
    let manifests = vec![
        (
            "packages/app",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Available,
            json!({ "name": "app" }).to_string(),
        ),
        (
            "packages/config",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Unsupported,
            json!({ "name": "config", "dependencies": { "zod": "^4" } }).to_string(),
        ),
        (
            "",
            DependencyPackageRole::Root,
            DependencyAnalysisAvailability::Unsupported,
            json!({ "name": "root", "devDependencies": { "tooling": "1.0.0" } }).to_string(),
        ),
    ];
    let skipped = vec![
        SkippedDirectory {
            name: Some("config".to_owned()),
            path: "packages/config".to_owned(),
            reason: SkipReason::AnalysisUnsupported,
        },
        SkippedDirectory {
            name: Some("excluded".to_owned()),
            path: "packages/excluded".to_owned(),
            reason: SkipReason::Excluded,
        },
        SkippedDirectory {
            name: Some("ignored".to_owned()),
            path: "packages/ignored".to_owned(),
            reason: SkipReason::Gitignored,
        },
    ];

    let inventory = build_workspace_inventory(&manifests, &skipped);
    let ids: Vec<&str> = inventory.packages.iter().map(|p| p.id.as_str()).collect();
    assert_eq!(ids, vec!["app", "config", "workspace-root:"]);
    assert_eq!(inventory.skipped.len(), 2);
    assert!(
        inventory
            .skipped
            .iter()
            .all(|s| s.reason != SkipReason::AnalysisUnsupported)
    );
}

#[test]
fn graph_resolves_workspace_fallback_without_lock_and_rejects_corrupt_lock() {
    let manifests = vec![
        (
            "packages/a",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Available,
            json!({ "name": "a", "dependencies": { "b": "workspace:*", "zod": "^4" } }).to_string(),
        ),
        (
            "packages/b",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Unsupported,
            json!({ "name": "b" }).to_string(),
        ),
    ];
    let inventory = build_workspace_inventory(&manifests, &[]);

    let graph = resolve_dependency_graph(None, &inventory);
    assert_eq!(
        graph.resolution.status,
        DependencyResolutionStatus::Unavailable
    );
    assert_eq!(graph.resolution.source, None);
    let b_edge = find_edge(&graph.edges, "a", "b").expect("workspace edge");
    assert_eq!(b_edge.resolution, DependencyResolutionState::Resolved);
    assert_eq!(b_edge.target.as_deref(), Some("b"));
    let zod_edge = find_edge(&graph.edges, "a", "zod").expect("zod edge");
    assert_eq!(zod_edge.resolution, DependencyResolutionState::Unresolved);
    assert!(
        graph
            .nodes
            .iter()
            .all(|node| node.kind == DependencyNodeKind::Workspace)
    );

    for bad in [
        "{ nope",
        r#"{"lockfileVersion":2,"packages":{},"workspaces":{}}"#,
    ] {
        let bad_graph = resolve_dependency_graph(Some(bad), &inventory);
        assert_eq!(
            bad_graph.resolution.status,
            DependencyResolutionStatus::Unavailable
        );
    }
}

#[test]
fn graph_resolves_nested_scoped_cycles_aliases_optional_peers_and_jsonc() {
    let manifests = vec![
        (
            "packages/a",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Available,
            json!({
                "name": "a",
                "dependencies": { "@scope/parent": "1", "alias": "npm:real@2" },
                "peerDependencies": { "absent": "^1" },
                "peerDependenciesMeta": { "absent": { "optional": true } }
            })
            .to_string(),
        ),
        (
            "",
            DependencyPackageRole::Root,
            DependencyAnalysisAvailability::Unsupported,
            json!({ "name": "root", "devDependencies": { "tooling": "1.0.0" } }).to_string(),
        ),
    ];
    let inventory = build_workspace_inventory(&manifests, &[]);
    let lock_json = json!({
        "lockfileVersion": 1,
        "packages": {
            "@scope/child": ["@scope/child@2.0.0", "", {}],
            "@scope/parent": [
                "@scope/parent@1.0.0",
                "",
                { "dependencies": { "@scope/child": "1" } }
            ],
            "@scope/parent/@scope/child": [
                "@scope/child@1.0.0",
                "",
                {
                    "dependencies": { "@scope/parent": "1" },
                    "optionalDependencies": { "optional": "1" },
                    "optionalPeers": ["peer"],
                    "peerDependencies": { "peer": "1" }
                }
            ],
            "a": ["a@workspace:packages/a"],
            "alias": ["real@2.0.0", "", {}],
            "tooling": ["tooling@1.0.0", "", {}]
        },
        "workspaces": {
            "": { "name": "root", "devDependencies": { "tooling": "1.0.0" } },
            "packages/a": {
                "name": "a",
                "dependencies": { "@scope/parent": "1", "alias": "npm:real@2" },
                "peerDependencies": { "absent": "^1" }
            }
        }
    })
    .to_string();
    let jsonc = format!("// comment\n{},}}", &lock_json[..lock_json.len() - 1]);

    let graph = resolve_dependency_graph(Some(&jsonc), &inventory);
    assert_eq!(graph.resolution.status, DependencyResolutionStatus::Partial);
    assert_eq!(
        graph.resolution.source,
        Some(DependencyResolutionSource::BunLock)
    );
    assert_eq!(
        find_edge(&graph.edges, "lock:@scope/parent", "@scope/child")
            .and_then(|e| e.target.as_deref()),
        Some("lock:@scope/parent/@scope/child")
    );
    assert_eq!(
        find_edge(
            &graph.edges,
            "lock:@scope/parent/@scope/child",
            "@scope/parent"
        )
        .and_then(|e| e.target.as_deref()),
        Some("lock:@scope/parent")
    );
    let alias_node = graph
        .nodes
        .iter()
        .find(|n| n.id == "lock:alias")
        .expect("alias node");
    assert_eq!(alias_node.name, "real");
    assert_eq!(alias_node.version.as_deref(), Some("2.0.0"));
    for opt_name in ["optional", "peer", "absent"] {
        let edge = graph
            .edges
            .iter()
            .find(|e| e.name == opt_name)
            .expect("optional edge");
        assert_eq!(edge.optional, Some(true));
        assert_eq!(edge.resolution, DependencyResolutionState::Unresolved);
    }
}

#[test]
fn graph_rejects_stale_workspace_identity_and_changed_ranges_and_preserves_categories() {
    let manifests = vec![
        (
            "packages/a",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Available,
            json!({
                "name": "a",
                "dependencies": { "b": "workspace:*", "zod": "^4" },
                "devDependencies": { "vitest": "^5" },
                "peerDependencies": { "vitest": "^5" }
            })
            .to_string(),
        ),
        (
            "packages/b",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Available,
            json!({ "name": "renamed", "dependencies": { "zod": "4" } }).to_string(),
        ),
    ];
    let inventory = build_workspace_inventory(&manifests, &[]);
    let lock = json!({
        "lockfileVersion": 1,
        "packages": {
            "b": ["b@workspace:packages/b"],
            "hidden": ["hidden@workspace:packages/hidden"],
            "vitest": ["vitest@5.0.0", "", {}],
            "zod": ["zod@3.0.0", "", {}]
        },
        "workspaces": {
            "packages/a": {
                "name": "a",
                "dependencies": { "b": "workspace:*", "zod": "^3" },
                "devDependencies": { "vitest": "^5" },
                "peerDependencies": { "vitest": "^5" }
            },
            "packages/b": {
                "name": "b",
                "dependencies": { "zod": "4" }
            }
        }
    })
    .to_string();

    let graph = resolve_dependency_graph(Some(&lock), &inventory);
    assert!(graph.nodes.iter().all(|n| n.id != "hidden"));
    assert_eq!(
        find_edge(&graph.edges, "a", "b").map(|e| e.resolution),
        Some(DependencyResolutionState::Unresolved)
    );
    assert_eq!(
        find_edge(&graph.edges, "a", "zod").map(|e| e.resolution),
        Some(DependencyResolutionState::Unresolved)
    );
    assert!(
        graph.resolution.issues.iter().any(|msg| msg
            == "Workspace identity differs from bun.lock: packages/b is renamed, locked as b")
    );
    assert!(
        graph
            .resolution
            .issues
            .iter()
            .any(|msg| msg == "Manifest differs from bun.lock: a dependencies.zod")
    );
    let vitest_kinds: Vec<DeclaredDependencyKind> = graph
        .edges
        .iter()
        .filter(|e| e.source == "a" && e.name == "vitest")
        .map(|e| e.kind)
        .collect();
    assert_eq!(
        vitest_kinds,
        vec![
            DeclaredDependencyKind::DevDependencies,
            DeclaredDependencyKind::PeerDependencies
        ]
    );
}

#[test]
fn usage_enrichment_deduplicates_handles_subpaths_and_distinguishes_uncovered_packages() {
    assert_eq!(imported_package("./rel"), None);
    assert_eq!(imported_package("/abs"), None);
    assert_eq!(imported_package("#subpath"), None);
    assert_eq!(imported_package("node:fs"), None);
    assert_eq!(imported_package("zod/v4"), Some("zod".to_owned()));
    assert_eq!(
        imported_package("@scope/pkg/sub/path"),
        Some("@scope/pkg".to_owned())
    );

    let manifests = vec![
        (
            "packages/a",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Available,
            json!({
                "name": "a",
                "dependencies": { "alias": "npm:real@2", "unused": "1", "zod": "4" }
            })
            .to_string(),
        ),
        (
            "packages/b",
            DependencyPackageRole::Workspace,
            DependencyAnalysisAvailability::Available,
            json!({ "name": "b", "dependencies": { "zod": "4" } }).to_string(),
        ),
        (
            "",
            DependencyPackageRole::Root,
            DependencyAnalysisAvailability::Unsupported,
            json!({ "name": "root" }).to_string(),
        ),
    ];
    let mut inventory = build_workspace_inventory(&manifests, &[]);
    inventory.graph = Some(resolve_dependency_graph(None, &inventory));

    let mut imports = BTreeMap::new();
    imports.insert(
        "a".to_owned(),
        vec![
            ExternalImportSite {
                source_module: "a.ts",
                specifier: "zod/v4",
                type_only: false,
            },
            ExternalImportSite {
                source_module: "a.ts",
                specifier: "zod",
                type_only: false,
            },
            ExternalImportSite {
                source_module: "a.ts",
                specifier: "zod",
                type_only: true,
            },
            ExternalImportSite {
                source_module: "types.ts",
                specifier: "zod",
                type_only: true,
            },
            ExternalImportSite {
                source_module: "alias.ts",
                specifier: "alias/sub",
                type_only: false,
            },
            ExternalImportSite {
                source_module: "a.ts",
                specifier: "node:fs",
                type_only: false,
            },
        ],
    );

    let enriched = enrich_dependency_usage(&inventory, &imports);
    let graph = enriched.graph.as_ref().expect("graph");
    let zod = find_edge(&graph.edges, "a", "zod")
        .and_then(|e| e.usage.as_ref())
        .expect("zod usage");
    assert_eq!(zod.importing_files, vec!["a.ts", "types.ts"]);
    assert_eq!(zod.runtime_files, vec!["a.ts"]);
    assert_eq!(zod.type_only_files, vec!["types.ts"]);
    assert_eq!(
        find_edge(&graph.edges, "a", "alias")
            .and_then(|e| e.usage.as_ref())
            .map(|u| u.importing_files.clone()),
        Some(vec!["alias.ts".to_owned()])
    );
    assert_eq!(
        find_edge(&graph.edges, "a", "unused")
            .and_then(|e| e.usage.as_ref())
            .map(|u| u.importing_files.clone()),
        Some(Vec::new())
    );
    assert!(
        find_edge(&graph.edges, "b", "zod")
            .and_then(|e| e.usage.as_ref())
            .is_none()
    );
    let summary = enriched.usage.as_ref().expect("usage summary");
    assert_eq!(summary.analyzed_packages, vec!["a"]);
    assert_eq!(summary.method, DependencyUsageMethod::StaticImports);
    assert_eq!(summary.unavailable_packages, vec!["b", "workspace-root:"]);
}
