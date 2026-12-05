use std::collections::BTreeMap;

use spyglass_core::discovery::{ModuleRole, ModuleRoleKind};
use spyglass_ts::types::{
    BoundaryEntrypointInput, DecisionMetricsFact, FunctionComplexityFact,
    LocalComplexityMetricsFact, ModuleRoleFact, NestingMetricsFact, PackageExportGraphFacts,
    PackageLocalFacts, ParameterMetricsFact,
};

use crate::discovery::DiscoveredPackage;

use super::complexity::summarize_local_complexity_v35;
use super::gravity::build_module_roles_map;
use super::plans_fold::{inventory_fold_files, resolve_posix_relative, tsconfig_references_source};
use super::plans_internalize::normalize_entrypoint_name;
use super::symbols::classify_specifier;
use super::types::{FoldFileKindV35, FoldFileV35};
use spyglass_core::jsonc::strip_jsonc;

#[test]
fn strip_jsonc_and_resolve_project_references() {
    let tsconfig = r#"{
        // comment
        "compilerOptions": { "composite": true, },
        /* block comment */
        "references": [{ "path": "../core", }, { "path": "../café", },],
    }"#;
    let stripped = strip_jsonc(tsconfig).expect("strip JSONC");
    let parsed: serde_json::Value =
        serde_json::from_str(&stripped).expect("parse stripped JSONC with UTF-8");
    assert_eq!(parsed["references"][1]["path"], "../café");
    assert!(tsconfig_references_source(
        tsconfig,
        "packages/app",
        "packages/core"
    ));
    assert!(tsconfig_references_source(
        tsconfig,
        "packages/app",
        "packages/café"
    ));
    assert!(!tsconfig_references_source(
        tsconfig,
        "packages/app",
        "packages/other"
    ));
}

#[test]
fn classifies_specifiers_and_normalizes_entrypoints() {
    let pkg = DiscoveredPackage {
        id: "@s/b".to_owned(),
        name: Some("@s/b".to_owned()),
        path: "packages/b".to_owned(),
        boundary_type: "package".to_owned(),
        explicitly_publishable: false,
        export_subpaths: vec![".".to_owned(), "./utils".to_owned()],
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_owned(),
            file: "packages/b/src/index.ts".to_owned(),
        }],
        files: vec!["packages/b/src/index.ts".to_owned()],
        declared_dependencies: Default::default(),
    };

    assert!(classify_specifier(&pkg, "@s/b"));
    assert!(classify_specifier(&pkg, "@s/b/utils"));
    assert!(!classify_specifier(&pkg, "@s/b/src/internal"));
    assert_eq!(normalize_entrypoint_name(".", pkg.name.as_deref()), "@s/b");
    assert_eq!(
        normalize_entrypoint_name("./utils", pkg.name.as_deref()),
        "@s/b/utils"
    );
}

#[test]
fn summarizes_local_complexity_and_patches_boolean_parameters() {
    let metrics = LocalComplexityMetricsFact {
        decisions: DecisionMetricsFact {
            control_flow: 0,
            total: 1,
            ..DecisionMetricsFact::default()
        },
        nesting: NestingMetricsFact { max: 0 },
        parameters: ParameterMetricsFact {
            boolean: 0,
            total: 1,
            ..ParameterMetricsFact::default()
        },
        statements: 2,
        ..LocalComplexityMetricsFact::default()
    };

    let metrics2 = LocalComplexityMetricsFact {
        statements: 1,
        ..LocalComplexityMetricsFact::default()
    };

    let fns = vec![
        FunctionComplexityFact {
            exported: true,
            file: "apps/a/src/index.ts".to_owned(),
            id: "apps/a/src/index.ts#L1C1#describe".to_owned(),
            kind: "function".to_owned(),
            line: 1,
            metrics,
            name: "describe".to_owned(),
            owner_symbol_id: Some("apps/a/src/index.ts#describe".to_owned()),
            package_public: true,
        },
        FunctionComplexityFact {
            exported: false,
            file: "apps/a/src/index.ts".to_owned(),
            id: "apps/a/src/index.ts#L5C1#helper".to_owned(),
            kind: "function".to_owned(),
            line: 5,
            metrics: metrics2,
            name: "helper".to_owned(),
            owner_symbol_id: None,
            package_public: false,
        },
    ];

    let summary = summarize_local_complexity_v35(&fns);
    assert_eq!(summary.functions_analyzed, 2);
    assert_eq!(summary.decisions.total, 1);
    assert!((summary.decisions.average - 0.5).abs() < 1e-12);
    assert_eq!(summary.decisions.distribution.p50, 0);
    assert_eq!(summary.decisions.distribution.p90, 1);
    assert_eq!(summary.statements.total, 3);
    assert!((summary.statements.average - 1.5).abs() < 1e-12);
    assert_eq!(summary.statements.distribution.p50, 1);
    assert_eq!(summary.statements.distribution.max, 2);
}

#[test]
fn builds_module_roles_and_empty_export_graph_cleanly() {
    let mut module_roles = BTreeMap::new();
    module_roles.insert(
        "packages/b/src/index.ts".to_owned(),
        ModuleRoleFact {
            entrypoint: true,
            kind: "aggregator".to_owned(),
            own_declarations: 0,
            re_exports: 2,
        },
    );
    let lf = PackageLocalFacts {
        concept_evidence: Vec::new(),
        declarations: Vec::new(),
        default_exports: Vec::new(),
        diagnostics: Vec::new(),
        functions: Vec::new(),
        imports: Vec::new(),
        module_roles,
        package_path: "packages/b".to_owned(),
        schema_version: 1,
        symbols: Vec::new(),
    };
    let roles = build_module_roles_map(Some(&lf));
    assert_eq!(
        roles["packages/b/src/index.ts"],
        ModuleRole {
            entrypoint: true,
            kind: ModuleRoleKind::Aggregator,
            own_declarations: 0,
            re_exports: 2,
        }
    );
    let empty_graph = PackageExportGraphFacts {
        entrypoints: Vec::new(),
        module_exports: BTreeMap::new(),
    };
    assert!(empty_graph.entrypoints.is_empty());
}

#[test]
fn strips_bom_prefixed_jsonc_and_detects_relative_underflow() {
    let bom_tsconfig =
        "\u{FEFF}{\n  // leading comment\n  \"references\": [{ \"path\": \"../core\", }],\n}";
    let stripped = strip_jsonc(bom_tsconfig).expect("strip BOM JSONC");
    let parsed: serde_json::Value =
        serde_json::from_str(&stripped).expect("parse BOM-prefixed JSONC");
    assert_eq!(parsed["references"][0]["path"], "../core");
    assert!(tsconfig_references_source(
        bom_tsconfig,
        "packages/app",
        "packages/core"
    ));

    assert_eq!(
        resolve_posix_relative("packages/app", "../core"),
        Some("packages/core".to_owned())
    );
    assert_eq!(
        resolve_posix_relative("packages/app", "../../../outside"),
        None
    );
    assert_eq!(resolve_posix_relative("", "../outside"), None);
    assert!(!tsconfig_references_source(
        r#"{"references":[{"path":"../../../packages/core"}]}"#,
        "packages/app",
        "packages/core"
    ));
}

#[test]
fn inventory_fold_files_scans_workspace_config_files_and_skips_generated_dirs() {
    let pkg = DiscoveredPackage {
        id: "@acme/leaf".to_owned(),
        name: Some("@acme/leaf".to_owned()),
        path: "packages/leaf".to_owned(),
        boundary_type: "package".to_owned(),
        explicitly_publishable: false,
        export_subpaths: vec![".".to_owned()],
        entrypoints: Vec::new(),
        files: vec!["packages/leaf/src/index.ts".to_owned()],
        declared_dependencies: Default::default(),
    };
    let mut workspace_files = BTreeMap::new();
    workspace_files.insert("packages/leaf/src/index.ts".to_owned(), String::new());
    workspace_files.insert("packages/leaf/src/index.test.ts".to_owned(), String::new());
    workspace_files.insert("packages/leaf/vite.config.ts".to_owned(), String::new());
    workspace_files.insert("packages/leaf/dist/index.ts".to_owned(), String::new());
    workspace_files.insert(
        "packages/leaf/node_modules/dep/index.ts".to_owned(),
        String::new(),
    );
    workspace_files.insert("packages/other/vite.config.ts".to_owned(), String::new());

    let files = inventory_fold_files(&pkg, Some(&workspace_files));
    assert_eq!(
        files,
        vec![
            FoldFileV35 {
                file: "packages/leaf/src/index.test.ts".to_owned(),
                kind: FoldFileKindV35::Test,
            },
            FoldFileV35 {
                file: "packages/leaf/src/index.ts".to_owned(),
                kind: FoldFileKindV35::Source,
            },
            FoldFileV35 {
                file: "packages/leaf/vite.config.ts".to_owned(),
                kind: FoldFileKindV35::Config,
            },
        ]
    );
}
