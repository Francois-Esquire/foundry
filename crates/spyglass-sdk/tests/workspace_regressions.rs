use spyglass_core::WorkspaceConfig;
use spyglass_core::config::rules::{Rule, RuleEffect, RuleOperator};
use spyglass_core::workspace::ingest::WorkspaceDiagnosticKind;
use spyglass_sdk::{AnalyzeOptions, MemoryFs, Workspace};

const FIXED_NOW: &str = "2027-01-01T00:00:00.000Z";

#[test]
fn standalone_root_package_ingests_cleanly_with_all_modules() {
    let fs = MemoryFs::new("/virtual/standalone")
        .with_file(
            "package.json",
            r#"{"name":"standalone-app","main":"src/index.ts"}"#,
        )
        .with_file(
            "tsconfig.json",
            r#"{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}"#,
        )
        .with_file("src/util.ts", "export function helper(): number { return 42; }\n")
        .with_file(
            "src/index.ts",
            "import { helper } from './util';\nexport const answer = helper();\n",
        )
        .with_file("nested/package.json", r#"{"name":"nested-pkg"}"#)
        .with_file(
            "nested/src/index.ts",
            "export const nestedValue = 1;\n",
        );

    let mut ws = Workspace::from_memory_fs(fs);
    ws.set_options(AnalyzeOptions {
        analyzed_at: Some(FIXED_NOW.to_owned()),
        ..AnalyzeOptions::default()
    });

    let model = ws.analyze().expect("analyze standalone workspace");
    assert_eq!(model.workspace_report.packages.packages.len(), 1);
    assert_eq!(
        model.workspace_report.packages.packages[0].id,
        "standalone-app"
    );
    assert_eq!(model.workspace_report.graph.modules.len(), 2);
    assert!(
        !model
            .workspace_report
            .ingestion
            .diagnostics
            .iter()
            .any(|d| d.kind == WorkspaceDiagnosticKind::MissingTarget)
    );
}

#[test]
fn wildcard_exports_and_check_parity_hold_with_or_without_internals() {
    let fs = MemoryFs::new("/virtual/wildcard")
        .with_file(
            "package.json",
            r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
        )
        .with_file(
            "tsconfig.json",
            r#"{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}"#,
        )
        .with_file(
            "packages/a/package.json",
            r#"{"name":"a","exports":{"./*":"./src/*.ts"}}"#,
        )
        .with_file(
            "packages/a/src/foo.ts",
            "export function foo(): number { return 1; }\nexport function unusedBar(): number { return 2; }\n",
        )
        .with_file("packages/b/package.json", r#"{"name":"b"}"#)
        .with_file(
            "packages/b/src/index.ts",
            "import { foo } from 'a/foo';\nexport const val = foo();\n",
        )
        .with_config(WorkspaceConfig {
            rules: vec![Rule {
                effect: RuleEffect::Require,
                operator: RuleOperator::Internalize,
                subject: "packages/a".to_owned(),
            }],
            ..WorkspaceConfig::default()
        });

    let mut ws_with_internals = Workspace::from_memory_fs(fs.clone());
    ws_with_internals.set_options(AnalyzeOptions {
        include_internals: true,
        analyzed_at: Some(FIXED_NOW.to_owned()),
        ..AnalyzeOptions::default()
    });
    let check_with = ws_with_internals.check().expect("check with internals");
    let model_with = ws_with_internals.analyze().expect("analyze with internals");

    let mut ws_without_internals = Workspace::from_memory_fs(fs);
    ws_without_internals.set_options(AnalyzeOptions {
        include_internals: false,
        analyzed_at: Some(FIXED_NOW.to_owned()),
        ..AnalyzeOptions::default()
    });
    let check_without = ws_without_internals
        .check()
        .expect("check without internals");

    assert_eq!(check_with, check_without);

    let pkg_a = model_with
        .surfaces
        .get("a")
        .expect("package a surface report");
    assert_eq!(pkg_a.dependencies.consumer_packages, 1);
    let foo_sym = pkg_a
        .symbols
        .iter()
        .find(|s| s.name == "foo")
        .expect("foo symbol");
    assert!(foo_sym.external_references > 0);
}

#[test]
fn git_history_populates_churn_coupling_and_evolution_lenses_deterministically() {
    let git_log = concat!(
        "\x01aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\02026-12-20T10:00:00Z\0Alice\0",
        "10\t2\tpackages/a/src/index.ts\0",
        "5\t1\tpackages/b/src/index.ts\0",
        "\x01bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\02026-12-22T10:00:00Z\0Bob\0",
        "8\t3\tpackages/a/src/index.ts\0",
        "4\t0\tpackages/b/src/index.ts\0",
        "\x01cccccccccccccccccccccccccccccccccccccccc\02026-12-25T10:00:00Z\0Alice\0",
        "12\t4\tpackages/a/src/index.ts\0",
        "6\t2\tpackages/b/src/index.ts\0",
        "\x01dddddddddddddddddddddddddddddddddddddddd\02026-12-27T10:00:00Z\0Bob\0",
        "9\t1\tpackages/a/src/index.ts\0",
        "7\t2\tpackages/b/src/index.ts\0",
        "\x01eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee\02026-12-29T10:00:00Z\0Alice\0",
        "11\t3\tpackages/a/src/index.ts\0",
        "5\t1\tpackages/b/src/index.ts\0",
    );

    let fs = MemoryFs::new("/virtual/evo")
        .with_file(
            "package.json",
            r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
        )
        .with_file(
            "tsconfig.json",
            r#"{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}"#,
        )
        .with_file("packages/a/package.json", r#"{"name":"@evo/a","main":"src/index.ts"}"#)
        .with_file("packages/a/src/index.ts", "export function alpha(): number { return 1; }\n")
        .with_file("packages/b/package.json", r#"{"name":"@evo/b","main":"src/index.ts"}"#)
        .with_file(
            "packages/b/src/index.ts",
            "import { alpha } from '@evo/a';\nexport function beta(): number { return alpha() + 1; }\n",
        )
        .with_git_log(git_log)
        .with_git_tracked_files([
            "packages/a/src/index.ts",
            "packages/b/src/index.ts",
        ]);

    let mut ws = Workspace::from_memory_fs(fs);
    ws.set_options(AnalyzeOptions {
        analyzed_at: Some(FIXED_NOW.to_owned()),
        ..AnalyzeOptions::default()
    });

    let files = ws
        .to_virtual_files()
        .expect("materialize dataset with git history");
    let freq: serde_json::Value =
        serde_json::from_str(&files["lenses/frequent-change.json"]).expect("parse frequent-change");
    assert_eq!(freq["missing"], serde_json::json!([]));
    assert_eq!(
        freq["packages"].as_array().map(Vec::len),
        Some(2),
        "expected both packages measured in frequent-change lens: {freq}"
    );
    let prox: serde_json::Value =
        serde_json::from_str(&files["lenses/proximity.json"]).expect("parse proximity");
    assert_eq!(prox["missing"], serde_json::json!([]));
    assert_eq!(prox["packages"].as_array().map(Vec::len), Some(2));
    assert!(
        prox["apart"]["coChanges"]
            .as_array()
            .is_some_and(|pairs| !pairs.is_empty()),
        "expected cross-package co-change pair in proximity lens: {prox}"
    );
}

#[test]
fn undeclared_files_do_not_leak_external_references_and_conditional_exports_use_import() {
    let fs = MemoryFs::new("/virtual/scoping")
        .with_file(
            "package.json",
            r#"{"name":"root","private":true,"workspaces":["packages/*"]}"#,
        )
        .with_file(
            "tsconfig.json",
            r#"{"compilerOptions":{"target":"ES2022","module":"ESNext","moduleResolution":"bundler","strict":true}}"#,
        )
        .with_file(
            "packages/core/package.json",
            r#"{"name":"@scope/core","exports":{".":{"types":"./src/index.d.ts","import":"./src/index.ts"}}}"#,
        )
        .with_file(
            "packages/core/src/index.d.ts",
            "export declare function onlyUnlisted(): number;\n",
        )
        .with_file(
            "packages/core/src/index.ts",
            "export function onlyUnlisted(): number { return 1; }\n",
        )
        .with_file(
            "packages/core/src/fixtures/fixture_mod.ts",
            "export const fromSrcFixtures = 1;\n",
        )
        .with_file(
            "packages/core/test/fixtures/ignored_mod.ts",
            "export const fromTestFixtures = 1;\n",
        )
        .with_file(
            "tools/unlisted.ts",
            "import { onlyUnlisted } from '@scope/core';\nexport const x = onlyUnlisted();\n",
        );

    let mut ws = Workspace::from_memory_fs(fs);
    ws.set_options(AnalyzeOptions {
        analyzed_at: Some(FIXED_NOW.to_owned()),
        ..AnalyzeOptions::default()
    });

    let model = ws.analyze().expect("analyze scoped workspace");
    let core_surface = model.surface("@scope/core").expect("core surface");
    assert_eq!(core_surface.dependencies.consumer_packages, 0);
    let sym = core_surface
        .symbols
        .iter()
        .find(|s| s.name == "onlyUnlisted")
        .expect("onlyUnlisted symbol");
    assert_eq!(sym.external_references, 0);

    let core_pkg = model
        .packages
        .iter()
        .find(|p| p.id == "@scope/core")
        .expect("core pkg");
    assert!(
        core_pkg
            .files
            .contains(&"packages/core/src/fixtures/fixture_mod.ts".to_owned())
    );
    assert!(
        !core_pkg
            .files
            .contains(&"packages/core/test/fixtures/ignored_mod.ts".to_owned())
    );
}
