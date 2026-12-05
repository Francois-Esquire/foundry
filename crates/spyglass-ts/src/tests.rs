use std::collections::BTreeMap;

use goport_core::program::ls_program;

use crate::SemanticEngine;
use crate::extract::extract_package_local_facts;
use crate::program::{ProgramBuildInput, build_program, lock_goport};
use crate::types::*;

fn bmap(entries: &[(&str, &str)]) -> BTreeMap<String, String> {
    entries
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect()
}

#[test]
fn multi_program_lifetime_and_cleanup() {
    let _guard = lock_goport();
    let registered_before = ls_program::registered_programs();
    let policy = ExtractionPolicy::default();

    let boundary_a = BoundaryInput {
        path: "packages/a".to_string(),
        name: Some("@test/a".to_string()),
        boundary_type: "package".to_string(),
        export_subpaths: None,
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_string(),
            file: "packages/a/src/index.ts".to_string(),
        }],
    };
    let prog_a = build_program(ProgramBuildInput {
        root: "/repo".to_string(),
        files: bmap(&[(
            "packages/a/src/index.ts",
            "export interface Alpha { id: string; count: number; }\nexport function makeAlpha(id: string): Alpha { return { id, count: 1 }; }\n",
        )]),
        declarations: BTreeMap::new(),
        root_files: vec![],
        compiler_paths: BTreeMap::new(),
        compiler_options: None,
        tsconfig: None,
        types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
        normalize_ts7_base_url: policy.normalize_ts7_base_url,
    })
    .expect("build prog_a");

    let boundary_b = BoundaryInput {
        path: "packages/b".to_string(),
        name: Some("@test/b".to_string()),
        boundary_type: "package".to_string(),
        export_subpaths: None,
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_string(),
            file: "packages/b/src/index.ts".to_string(),
        }],
    };
    let prog_b = build_program(ProgramBuildInput {
        root: "/repo".to_string(),
        files: bmap(&[(
            "packages/b/src/index.ts",
            "export type Beta = { id: string; flag: boolean };\nexport const beta = (x: boolean): Beta => ({ id: 'b', flag: x });\n",
        )]),
        declarations: BTreeMap::new(),
        root_files: vec![],
        compiler_paths: BTreeMap::new(),
        compiler_options: None,
        tsconfig: None,
        types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
        normalize_ts7_base_url: policy.normalize_ts7_base_url,
    })
    .expect("build prog_b");

    assert_eq!(ls_program::registered_programs(), registered_before + 2);

    let facts_a = extract_package_local_facts(
        &prog_a.program,
        &prog_a.root,
        Some(&prog_a.root_files_rel),
        &boundary_a,
        &policy,
    );
    let facts_b = extract_package_local_facts(
        &prog_b.program,
        &prog_b.root,
        Some(&prog_b.root_files_rel),
        &boundary_b,
        &policy,
    );
    assert_eq!(facts_a.symbols.len(), 2);
    assert_eq!(facts_b.symbols.len(), 2);

    drop(prog_a);
    drop(prog_b);
    assert_eq!(ls_program::registered_programs(), registered_before);
}

#[test]
fn probe_ts7_base_url_normalization_vs_raw() {
    let mut engine = SemanticEngine::new();
    let files = bmap(&[
        (
            "tsconfig.json",
            r#"{
              "compilerOptions": {
                "baseUrl": ".",
                "module": "ESNext",
                "moduleResolution": "Bundler",
                "target": "ES2022",
                "paths": {
                  "@s/core": ["packages/core/src/index.ts"]
                }
              }
            }"#,
        ),
        (
            "packages/core/src/index.ts",
            "export interface Thing { id: string; }\nexport const value = 42;\n",
        ),
        (
            "apps/app/src/index.ts",
            "import { value, type Thing } from '@s/core';\nexport const run = (t: Thing) => t.id.length + value;\n",
        ),
    ]);

    let make_input = || WorkspaceInput {
        root: "/repo".to_string(),
        files: files.clone(),
        declarations: BTreeMap::new(),
        root_files: vec![
            "packages/core/src/index.ts".to_string(),
            "apps/app/src/index.ts".to_string(),
        ],
        boundaries: vec![
            BoundaryInput {
                path: "packages/core".to_string(),
                name: Some("@s/core".to_string()),
                boundary_type: "package".to_string(),
                export_subpaths: None,
                entrypoints: vec![BoundaryEntrypointInput {
                    entrypoint: ".".to_string(),
                    file: "packages/core/src/index.ts".to_string(),
                }],
            },
            BoundaryInput {
                path: "apps/app".to_string(),
                name: Some("@s/app".to_string()),
                boundary_type: "directory".to_string(),
                export_subpaths: None,
                entrypoints: vec![],
            },
        ],
        compiler_paths: BTreeMap::new(),
        compiler_options: None,
        tsconfig: Some("tsconfig.json".to_string()),
        mode: Some("in-memory".to_string()),
        types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
        include_module_edges: true,
    };

    let raw_policy = ExtractionPolicy {
        normalize_ts7_base_url: false,
        ..ExtractionPolicy::default()
    };
    let raw_reply = engine
        .open_workspace(make_input(), raw_policy)
        .expect("raw open");
    assert!(
        raw_reply
            .snapshot
            .diagnostics
            .iter()
            .any(|d| d.message.contains("baseUrl")),
        "expected TS 7 removed baseUrl diagnostic, got: {:?}",
        raw_reply.snapshot.diagnostics
    );
    engine.dispose_session(raw_reply.session_id);

    let norm_reply = engine
        .open_workspace(make_input(), ExtractionPolicy::default())
        .expect("normalized open");
    assert!(
        !norm_reply
            .snapshot
            .diagnostics
            .iter()
            .any(|d| d.message.contains("baseUrl")),
        "expected no baseUrl diagnostic after normalization, got: {:?}",
        norm_reply.snapshot.diagnostics
    );
    let edges = norm_reply
        .snapshot
        .module_edges
        .as_ref()
        .expect("module_edges");
    let app_mod = edges
        .iter()
        .find(|m| m.source == "apps/app/src/index.ts")
        .expect("app module");
    assert!(
        app_mod
            .dependencies
            .iter()
            .any(|d| !d.could_not_resolve && d.resolved == "packages/core/src/index.ts"),
        "expected resolved @s/core edge, got: {:?}",
        app_mod.dependencies
    );
    engine.dispose_session(norm_reply.session_id);
}

#[test]
fn vertical_slice_references_shorthand_destructuring_jsdoc_and_overlap_pairs() {
    let mut engine = SemanticEngine::new();
    let files = bmap(&[
        (
            "packages/core/src/types.ts",
            r#"
export interface OrderRecord {
  readonly id: string;
  total: number;
  note?: string;
}

export interface StoredOrder {
  readonly id: string;
  total: number;
  createdAt: string;
}

export class DomainError extends Error {
  code: number = 500;
}

export function formatOrder(order: OrderRecord): string;
export function formatOrder(order: OrderRecord, verbose: boolean): string;
export function formatOrder(order: OrderRecord, verbose?: boolean): string {
  return verbose ? `${order.id}:${order.total}` : order.id;
}

export const defaultLimit = 10;
"#,
        ),
        (
            "packages/core/src/index.ts",
            "export { formatOrder, defaultLimit, DomainError } from './types';\nexport type { OrderRecord, StoredOrder } from './types';\n",
        ),
        (
            "apps/web/src/consumer.ts",
            r#"
import { formatOrder as fmt, defaultLimit } from '@s/core';
import type { OrderRecord, StoredOrder } from '@s/core';

/**
 * Uses {@link OrderRecord} in JSDoc.
 * @param {OrderRecord} input
 */
export function useAll(input: OrderRecord, extra: StoredOrder): string {
  const payload = { defaultLimit };
  const { total } = input;
  const { createdAt } = extra;
  return fmt(input, total > payload.defaultLimit && createdAt.length > 0);
}

export function toStored(order: OrderRecord): StoredOrder {
  return { id: order.id, total: order.total, createdAt: 'now' };
}
"#,
        ),
    ]);

    let mut compiler_paths = BTreeMap::new();
    compiler_paths.insert(
        "@s/core".to_string(),
        vec!["packages/core/src/index.ts".to_string()],
    );

    let reply = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo".to_string(),
                files,
                declarations: BTreeMap::new(),
                root_files: vec![],
                boundaries: vec![
                    BoundaryInput {
                        path: "packages/core".to_string(),
                        name: Some("@s/core".to_string()),
                        boundary_type: "package".to_string(),
                        export_subpaths: None,
                        entrypoints: vec![BoundaryEntrypointInput {
                            entrypoint: "@s/core".to_string(),
                            file: "packages/core/src/index.ts".to_string(),
                        }],
                    },
                    BoundaryInput {
                        path: "apps/web".to_string(),
                        name: Some("@s/web".to_string()),
                        boundary_type: "directory".to_string(),
                        export_subpaths: None,
                        entrypoints: vec![],
                    },
                ],
                compiler_paths,
                compiler_options: None,
                tsconfig: None,
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: true,
            },
            ExtractionPolicy::default(),
        )
        .expect("open workspace");
    let snap = &reply.snapshot;

    assert_eq!(snap.schema_version, SEMANTIC_CONTRACT_SCHEMA_VERSION);
    let core = &snap.packages["packages/core"];

    let fmt_sym = core
        .symbols
        .iter()
        .find(|s| s.name == "formatOrder")
        .expect("formatOrder symbol");
    assert_eq!(fmt_sym.declarations.len(), 3);
    assert!(fmt_sym.exported && fmt_sym.exports_under_own_name);

    let fmt_refs = &core.references["packages/core/src/types.ts#formatOrder"];
    assert!(
        fmt_refs.iter().any(|r| matches!(
            r,
            ClassifiedReferenceSite::Usage { file, context, .. }
            if file == "apps/web/src/consumer.ts" && context == "call"
        )),
        "expected call reference through alias fmt, got: {fmt_refs:?}"
    );

    let limit_refs = &core.references["packages/core/src/types.ts#defaultLimit"];
    assert!(
        limit_refs.iter().any(|r| matches!(
            r,
            ClassifiedReferenceSite::Usage { file, .. }
            if file == "apps/web/src/consumer.ts"
        )),
        "expected shorthand property reference for defaultLimit, got: {limit_refs:?}"
    );

    let order_refs = &core.references["packages/core/src/types.ts#OrderRecord"];
    let web_order_refs: Vec<_> = order_refs
        .iter()
        .filter(|r| r.file() == "apps/web/src/consumer.ts")
        .collect();
    assert!(
        web_order_refs.len() >= 3,
        "expected import + JSDoc + parameter-type refs for OrderRecord, got: {web_order_refs:?}"
    );

    assert!(
        snap.overlap
            .conversions
            .iter()
            .any(|c| c.function == "toStored"
                && c.from_id == "packages/core/src/types.ts#OrderRecord"
                && c.to_id == "packages/core/src/types.ts#StoredOrder"),
        "expected conversion toStored, got: {:?}",
        snap.overlap.conversions
    );

    let order_decl = snap
        .overlap
        .declarations
        .iter()
        .find(|d| d.id == "packages/core/src/types.ts#OrderRecord")
        .expect("OrderRecord decl");
    let stored_decl = snap
        .overlap
        .declarations
        .iter()
        .find(|d| d.id == "packages/core/src/types.ts#StoredOrder")
        .expect("StoredOrder decl");
    let err_decl = snap
        .overlap
        .declarations
        .iter()
        .find(|d| d.id == "packages/core/src/types.ts#DomainError")
        .expect("DomainError decl");

    let pairs = engine
        .evaluate_overlap_pairs(
            reply.session_id,
            &[
                OverlapPairQuery {
                    left_key: order_decl.declaration_key.clone(),
                    right_key: stored_decl.declaration_key.clone(),
                },
                OverlapPairQuery {
                    left_key: err_decl.declaration_key.clone(),
                    right_key: order_decl.declaration_key.clone(),
                },
            ],
        )
        .expect("evaluate_overlap_pairs");

    assert_eq!(pairs.len(), 2);
    let order_pair = &pairs[0];
    assert!(order_pair.has_structure);
    assert!(order_pair.left_data_like && order_pair.right_data_like);
    assert_eq!(order_pair.assignability.as_deref(), Some("right-to-left"));
    assert_eq!(order_pair.shared_properties, vec!["id", "total"]);
    assert_eq!(order_pair.compatible_shared_properties, vec!["id", "total"]);
    assert_eq!(order_pair.left_only_properties, vec!["note"]);
    assert_eq!(order_pair.right_only_properties, vec!["createdAt"]);

    let err_pair = &pairs[1];
    assert!(err_pair.left_error_like);
    assert!(!err_pair.right_error_like);

    assert!(engine.dispose_session(reply.session_id));
}

#[test]
fn ts7_base_url_normalization_resolves_dot_and_dotdot_paths() {
    let mut engine = SemanticEngine::new();
    let files = bmap(&[
        (
            "tsconfig.json",
            r#"{
              "compilerOptions": {
                "baseUrl": "./packages/a/src",
                "module": "ESNext",
                "moduleResolution": "Bundler",
                "target": "ES2022",
                "paths": {
                  "@/*": ["./*"],
                  "@shared/*": ["../shared/*"]
                }
              }
            }"#,
        ),
        (
            "packages/a/src/types.ts",
            "export interface Item { id: string; }\n",
        ),
        ("packages/a/shared/util.ts", "export const tag = 'ok';\n"),
        (
            "packages/a/src/index.ts",
            "import type { Item } from '@/types';\nimport { tag } from '@shared/util';\nexport const make = (id: string): Item => ({ id: id + tag });\n",
        ),
    ]);

    let reply = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo".to_string(),
                files,
                declarations: BTreeMap::new(),
                root_files: vec![
                    "packages/a/src/types.ts".to_string(),
                    "packages/a/shared/util.ts".to_string(),
                    "packages/a/src/index.ts".to_string(),
                ],
                boundaries: vec![BoundaryInput {
                    path: "packages/a".to_string(),
                    name: Some("@test/a".to_string()),
                    boundary_type: "package".to_string(),
                    export_subpaths: None,
                    entrypoints: vec![BoundaryEntrypointInput {
                        entrypoint: ".".to_string(),
                        file: "packages/a/src/index.ts".to_string(),
                    }],
                }],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: Some("tsconfig.json".to_string()),
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: true,
            },
            ExtractionPolicy::default(),
        )
        .expect("open workspace with ./ and ../ paths");

    assert!(
        !reply
            .snapshot
            .diagnostics
            .iter()
            .any(|d| d.message.contains("baseUrl")),
        "expected no baseUrl diagnostic after normalization, got: {:?}",
        reply.snapshot.diagnostics
    );

    let edges = reply.snapshot.module_edges.as_ref().expect("module_edges");
    let index_mod = edges
        .iter()
        .find(|m| m.source == "packages/a/src/index.ts")
        .expect("packages/a/src/index.ts module");
    assert!(
        index_mod
            .dependencies
            .iter()
            .any(|d| !d.could_not_resolve && d.resolved == "packages/a/src/types.ts"),
        "expected resolved @/types edge to packages/a/src/types.ts, got: {:?}",
        index_mod.dependencies
    );
    assert!(
        index_mod
            .dependencies
            .iter()
            .any(|d| !d.could_not_resolve && d.resolved == "packages/a/shared/util.ts"),
        "expected resolved @shared/util edge to packages/a/shared/util.ts, got: {:?}",
        index_mod.dependencies
    );

    assert!(engine.dispose_session(reply.session_id));
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn concurrent_multi_thread_sessions_do_not_panic() {
    let handles: Vec<_> = (0..4)
        .map(|worker_id| {
            std::thread::spawn(move || {
                let mut engine = SemanticEngine::new();
                let policy = ExtractionPolicy::default();
                let boundary = BoundaryInput {
                    path: format!("packages/w{worker_id}"),
                    name: Some(format!("@test/w{worker_id}")),
                    boundary_type: "package".to_string(),
                    export_subpaths: None,
                    entrypoints: vec![BoundaryEntrypointInput {
                        entrypoint: ".".to_string(),
                        file: format!("packages/w{worker_id}/src/index.ts"),
                    }],
                };
                for iter in 0..2 {
                    let file_path = format!("packages/w{worker_id}/src/index.ts");
                    let source = format!(
                        "export interface Item{worker_id}_{iter} {{ id: string; count: number; }}\nexport function make{worker_id}_{iter}(id: string): Item{worker_id}_{iter} {{ return {{ id, count: {iter} }}; }}\n"
                    );
                    let mut files = BTreeMap::new();
                    files.insert(file_path.clone(), source);
                    let reply = engine
                        .open_workspace(
                            WorkspaceInput {
                                root: format!("/repo-{worker_id}"),
                                files,
                                declarations: BTreeMap::new(),
                                root_files: vec![file_path],
                                boundaries: vec![boundary.clone()],
                                compiler_paths: BTreeMap::new(),
                                compiler_options: None,
                                tsconfig: None,
                                mode: Some("in-memory".to_string()),
                                types_policy: Some(
                                    "explicit-declarations-and-bundled-libs".to_string(),
                                ),
                                include_module_edges: false,
                            },
                            policy.clone(),
                        )
                        .expect("open_workspace");
                    let local = engine
                        .extract_package_local_from_session(reply.session_id, &boundary, &policy)
                        .expect("extract_package_local_from_session");
                    assert_eq!(local.symbols.len(), 2);
                    assert!(engine.dispose_session(reply.session_id));
                }
            })
        })
        .collect();

    for handle in handles {
        handle.join().expect("worker thread must not panic");
    }
}

#[test]
fn interleaved_sessions_enter_owning_program_on_reuse() {
    let mut engine = SemanticEngine::new();
    let policy = ExtractionPolicy::default();

    let boundary_a = BoundaryInput {
        path: "packages/a".to_string(),
        name: Some("@test/a".to_string()),
        boundary_type: "package".to_string(),
        export_subpaths: None,
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_string(),
            file: "packages/a/src/index.ts".to_string(),
        }],
    };
    let reply_a = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo-a".to_string(),
                files: bmap(&[
                    (
                        "packages/a/src/types.ts",
                        "export interface Foo { id: string; value: number; }\nexport interface Bar { id: string; extra: boolean; }\n",
                    ),
                    (
                        "packages/a/src/index.ts",
                        "export type FooAlias = import('./types').Foo;\nexport function useFoo(x: import('./types').Foo): number { return x.value; }\n",
                    ),
                ]),
                declarations: BTreeMap::new(),
                root_files: vec![],
                boundaries: vec![boundary_a.clone()],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: false,
            },
            policy.clone(),
        )
        .expect("open session A");

    let boundary_b = BoundaryInput {
        path: "packages/b".to_string(),
        name: Some("@test/b".to_string()),
        boundary_type: "package".to_string(),
        export_subpaths: None,
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_string(),
            file: "packages/b/src/index.ts".to_string(),
        }],
    };
    let reply_b = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo-b".to_string(),
                files: bmap(&[(
                    "packages/b/src/index.ts",
                    "export interface Other { name: string; }\nexport const other = (): Other => ({ name: 'b' });\n",
                )]),
                declarations: BTreeMap::new(),
                root_files: vec![],
                boundaries: vec![boundary_b],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: false,
            },
            policy.clone(),
        )
        .expect("open session B");

    let local_a = engine
        .extract_package_local_from_session(reply_a.session_id, &boundary_a, &policy)
        .expect("extract session A after opening B");
    assert!(local_a.symbols.iter().any(|s| s.name == "Foo"));
    assert!(local_a.symbols.iter().any(|s| s.name == "FooAlias"));
    assert!(local_a.symbols.iter().any(|s| s.name == "useFoo"));

    let foo_decl = reply_a
        .snapshot
        .overlap
        .declarations
        .iter()
        .find(|d| d.name == "Foo")
        .expect("Foo decl");
    let bar_decl = reply_a
        .snapshot
        .overlap
        .declarations
        .iter()
        .find(|d| d.name == "Bar")
        .expect("Bar decl");
    let pairs = engine
        .evaluate_overlap_pairs(
            reply_a.session_id,
            &[OverlapPairQuery {
                left_key: foo_decl.declaration_key.clone(),
                right_key: bar_decl.declaration_key.clone(),
            }],
        )
        .expect("evaluate overlap pairs on session A after opening B");
    assert_eq!(pairs.len(), 1);
    assert!(pairs[0].has_structure);
    assert_eq!(pairs[0].shared_properties, vec!["id"]);

    assert!(engine.dispose_session(reply_b.session_id));
    assert!(engine.dispose_session(reply_a.session_id));
}

#[test]
fn position_map_handles_unicode_line_separators_bom_shebang_and_surrogates() {
    let src =
        "\u{FEFF}#!/usr/bin/env node\n// comment\u{2028}const a = '😀';\u{2029}export const b = 1;";
    let start = crate::pos::skip_leading_trivia(
        src,
        0,
        &goport_core::scanner_util::SkipTriviaOptions::default(),
    );
    assert!(src[start..].starts_with("const a = '😀';"));

    let map = crate::pos::FilePositionMap::new(src);
    let pos_a = src.find("const a").expect("const a");
    assert_eq!(map.line_1based(pos_a), 3);
    assert_eq!(map.line_and_column_1based(src, pos_a), (3, 1));

    let pos_semi = src.find("';").expect("semi") + 1;
    assert_eq!(map.line_and_column_1based(src, pos_semi), (3, 15));
    assert_eq!(map.byte_to_utf16(src, pos_semi), 46);

    let pos_export = src.find("export").expect("export");
    assert_eq!(map.line_and_column_1based(src, pos_export), (4, 1));

    let emoji_byte = src.find('😀').expect("emoji");
    assert_eq!(
        map.byte_to_utf16(src, emoji_byte + 1),
        map.byte_to_utf16(src, emoji_byte)
    );
    assert_eq!(
        map.line_and_column_1based(src, emoji_byte + 1),
        map.line_and_column_1based(src, emoji_byte)
    );
}

#[test]
fn program_normalizes_root_files_preserves_explicit_types_and_base_url_bare_imports() {
    let mut engine = SemanticEngine::new();
    let files = bmap(&[
        (
            "tsconfig.json",
            r#"{
              "compilerOptions": {
                "baseUrl": "./packages/a/src",
                "module": "ESNext",
                "moduleResolution": "Bundler",
                "target": "ES2022"
              }
            }"#,
        ),
        ("packages/a/src/helper.ts", "export const helper = 1;\n"),
        (
            "packages/a/src/index.ts",
            "import { helper } from 'helper';\nexport const run = () => helper;\n",
        ),
    ]);

    let reply = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo".to_string(),
                files,
                declarations: BTreeMap::new(),
                root_files: vec![
                    "./packages/a/src/index.ts".to_string(),
                    "./packages/a/src/helper.ts".to_string(),
                ],
                boundaries: vec![BoundaryInput {
                    path: "packages/a".to_string(),
                    name: Some("@test/a".to_string()),
                    boundary_type: "package".to_string(),
                    export_subpaths: None,
                    entrypoints: vec![BoundaryEntrypointInput {
                        entrypoint: ".".to_string(),
                        file: "packages/a/src/index.ts".to_string(),
                    }],
                }],
                compiler_paths: BTreeMap::new(),
                compiler_options: Some(CompilerOptionsInput {
                    types: Some(vec!["custom-env".to_string()]),
                    ..CompilerOptionsInput::default()
                }),
                tsconfig: Some("tsconfig.json".to_string()),
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: true,
            },
            ExtractionPolicy::default(),
        )
        .expect("open workspace");

    assert!(
        reply
            .snapshot
            .source_files
            .iter()
            .any(|f| f == "packages/a/src/index.ts")
    );
    assert!(
        !reply
            .snapshot
            .source_files
            .iter()
            .any(|f| f.starts_with("./"))
    );

    let meta = reply
        .snapshot
        .type_metadata
        .as_ref()
        .expect("type_metadata");
    assert_eq!(meta.types_option, vec!["custom-env"]);
    assert_eq!(meta.types_option_source, "tsconfig");

    let edges = reply.snapshot.module_edges.as_ref().expect("module_edges");
    let index_mod = edges
        .iter()
        .find(|m| m.source == "packages/a/src/index.ts")
        .expect("index module");
    assert!(
        index_mod
            .dependencies
            .iter()
            .any(|d| !d.could_not_resolve && d.resolved == "packages/a/src/helper.ts"),
        "expected bare import under baseUrl to resolve, got: {:?}",
        index_mod.dependencies
    );

    assert!(engine.dispose_session(reply.session_id));
}

#[test]
fn overlap_locale_compare_readonly_unwrap_and_declaration_merging() {
    let mut engine = SemanticEngine::new();
    let files = bmap(&[(
        "packages/a/src/index.ts",
        r#"
export interface Left {
  zeta: string;
  Beta: number;
  alpha: boolean;
}

export interface Right {
  alpha: boolean;
  Beta: number;
  zeta: string;
}

export class Merged {
  id: string = '1';
}

export interface Merged {
  label: string;
}

export function toRight(input: ReadonlyArray<Left>): Right {
  const first = input[0];
  return { alpha: first.alpha, Beta: first.Beta, zeta: first.zeta };
}

export function fromReadonly(input: Readonly<Left>): Right {
  return { alpha: input.alpha, Beta: input.Beta, zeta: input.zeta };
}
"#,
    )]);

    let reply = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo".to_string(),
                files,
                declarations: BTreeMap::new(),
                root_files: vec![],
                boundaries: vec![BoundaryInput {
                    path: "packages/a".to_string(),
                    name: Some("@test/a".to_string()),
                    boundary_type: "package".to_string(),
                    export_subpaths: None,
                    entrypoints: vec![BoundaryEntrypointInput {
                        entrypoint: ".".to_string(),
                        file: "packages/a/src/index.ts".to_string(),
                    }],
                }],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: false,
            },
            ExtractionPolicy::default(),
        )
        .expect("open workspace");

    let left_decl = reply
        .snapshot
        .overlap
        .declarations
        .iter()
        .find(|d| d.name == "Left")
        .expect("Left");
    let right_decl = reply
        .snapshot
        .overlap
        .declarations
        .iter()
        .find(|d| d.name == "Right")
        .expect("Right");
    let pairs = engine
        .evaluate_overlap_pairs(
            reply.session_id,
            &[OverlapPairQuery {
                left_key: left_decl.declaration_key.clone(),
                right_key: right_decl.declaration_key.clone(),
            }],
        )
        .expect("evaluate_overlap_pairs");
    assert_eq!(pairs[0].shared_properties, vec!["alpha", "Beta", "zeta"]);

    assert!(
        reply
            .snapshot
            .overlap
            .conversions
            .iter()
            .any(|c| c.function == "toRight"
                && c.from_id == "packages/a/src/index.ts#Left"
                && c.to_id == "packages/a/src/index.ts#Right"),
        "expected ReadonlyArray<Left> conversion, got: {:?}",
        reply.snapshot.overlap.conversions
    );
    assert!(
        !reply
            .snapshot
            .overlap
            .conversions
            .iter()
            .any(|c| c.function == "fromReadonly"),
        "expected Readonly<Left> mapped type to match TS unwrapType parity, got: {:?}",
        reply.snapshot.overlap.conversions
    );

    let merged_class = reply
        .snapshot
        .overlap
        .declarations
        .iter()
        .find(|d| d.name == "Merged" && d.kind == "class")
        .expect("Merged class");
    let merged_iface = reply
        .snapshot
        .overlap
        .declarations
        .iter()
        .find(|d| d.name == "Merged" && d.kind == "interface")
        .expect("Merged interface");
    assert_eq!(merged_class.seed_of_packages, vec!["packages/a"]);
    assert!(merged_iface.seed_of_packages.is_empty());

    assert!(engine.dispose_session(reply.session_id));
}

#[test]
fn complexity_walker_handles_deep_nesting_without_stack_overflow() {
    let depth = 320usize;
    let mut source = String::from("export function deep(x: boolean): number {\n");
    for _ in 0..depth {
        source.push_str("if (x) {\n");
    }
    source.push_str("return 1;\n");
    for _ in 0..depth {
        source.push_str("}\n");
    }
    source.push_str("return 0;\n}\n");

    let mut engine = SemanticEngine::new();
    let boundary = BoundaryInput {
        path: "packages/a".to_string(),
        name: Some("@test/a".to_string()),
        boundary_type: "package".to_string(),
        export_subpaths: None,
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_string(),
            file: "packages/a/src/index.ts".to_string(),
        }],
    };
    let facts = engine
        .extract_package_local(
            PackageSource {
                root: "/repo".to_string(),
                boundary,
                files: bmap(&[("packages/a/src/index.ts", &source)]),
                root_files: vec![],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
            },
            ExtractionPolicy::default(),
        )
        .expect("extract_package_local");

    assert_eq!(facts.functions.len(), 1);
    assert_eq!(facts.functions[0].metrics.nesting.max, depth);
    assert_eq!(facts.functions[0].metrics.decisions.ifs, depth);
}

#[test]
fn extract_package_local_excludes_non_root_declaration_files() {
    let mut engine = SemanticEngine::new();
    let policy = ExtractionPolicy::default();
    let files = bmap(&[
        (
            "packages/a/src/index.ts",
            "import type { SecretType } from './ambient';\nexport function useSecret(s: SecretType): string { return s.token; }\n",
        ),
        (
            "packages/a/src/ambient.d.ts",
            "import type { DeepDep } from './deep';\nexport interface SecretType { token: string; dep: DeepDep; }\n",
        ),
        (
            "packages/a/src/deep.d.ts",
            "export interface DeepDep { id: string; }\n",
        ),
    ]);
    let boundary = BoundaryInput {
        path: "packages/a".to_string(),
        name: Some("@test/a".to_string()),
        boundary_type: "package".to_string(),
        export_subpaths: None,
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_string(),
            file: "packages/a/src/index.ts".to_string(),
        }],
    };
    let root_files = vec!["packages/a/src/index.ts".to_string()];

    let local_explicit = engine
        .extract_package_local(
            PackageSource {
                root: "/repo".to_string(),
                boundary: boundary.clone(),
                files: files.clone(),
                root_files: root_files.clone(),
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
            },
            policy.clone(),
        )
        .expect("extract_package_local explicit root_files");

    let local_default = engine
        .extract_package_local(
            PackageSource {
                root: "/repo".to_string(),
                boundary: boundary.clone(),
                files: files.clone(),
                root_files: vec![],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
            },
            policy.clone(),
        )
        .expect("extract_package_local default root_files");

    let reply = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo".to_string(),
                files,
                declarations: BTreeMap::new(),
                root_files,
                boundaries: vec![boundary.clone()],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: false,
            },
            policy.clone(),
        )
        .expect("open_workspace");
    let from_session = engine
        .extract_package_local_from_session(reply.session_id, &boundary, &policy)
        .expect("extract_package_local_from_session");
    assert!(engine.dispose_session(reply.session_id));

    let expected_roles: Vec<String> = vec!["packages/a/src/index.ts".to_string()];
    for facts in [&local_explicit, &local_default, &from_session] {
        let role_keys: Vec<String> = facts.module_roles.keys().cloned().collect();
        assert_eq!(role_keys, expected_roles);
        let index_role = &facts.module_roles["packages/a/src/index.ts"];
        assert!(index_role.entrypoint);
        assert_eq!(index_role.own_declarations, 1);
        assert_eq!(index_role.re_exports, 0);

        assert_eq!(facts.imports.len(), 1);
        assert_eq!(facts.imports[0].source_module, "packages/a/src/index.ts");
        assert_eq!(facts.imports[0].specifier, "./ambient");
        assert_eq!(facts.imports[0].scope, "external");
        assert_eq!(facts.imports[0].target_module, None);
        assert_eq!(facts.imports[0].kind, "type");
        assert_eq!(
            facts.imports[0].imported_name.as_deref(),
            Some("SecretType")
        );
        assert_eq!(facts.imports[0].local_name.as_deref(), Some("SecretType"));
        assert!(facts.imports[0].type_only);

        let symbol_names: Vec<&str> = facts.symbols.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(symbol_names, vec!["useSecret"]);
    }
}

#[test]
fn destructured_exports_emit_symbols_for_all_bound_identifiers() {
    let mut engine = SemanticEngine::new();
    let source = concat!(
        "export interface Order { id: string }\n",
        "declare function makeService<T>(): { createUser: () => T; deleteUser: () => T; extra: T };\n",
        "const svc = makeService<Order>();\n",
        "const pair = [10, 20, 30] as const;\n",
        "const nested = { a: { b: 3 }, c: 4 };\n",
        "const sparse = [1, 2, 3];\n",
        "const handlers: { handleOrder?: (o: Order) => Order } = {};\n",
        "export const { createUser, deleteUser: removeUser, ...restSvc } = svc;\n",
        "export const [first, second, ...restPair] = pair;\n",
        "export const { a: { b }, c = 1 } = nested;\n",
        "export const [x, , y] = sparse;\n",
        "export const { handleOrder = (o: Order) => (o.id ? o : o) } = handlers;\n",
        "export const { fromRhs } = makeService<Order>();\n",
    );
    let boundary = BoundaryInput {
        path: "packages/a".to_string(),
        name: Some("@test/a".to_string()),
        boundary_type: "package".to_string(),
        export_subpaths: None,
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_string(),
            file: "packages/a/src/index.ts".to_string(),
        }],
    };
    let facts = engine
        .extract_package_local(
            PackageSource {
                root: "/repo".to_string(),
                boundary: boundary.clone(),
                files: bmap(&[("packages/a/src/index.ts", source)]),
                root_files: vec![],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
            },
            ExtractionPolicy::default(),
        )
        .expect("extract_package_local");

    for (expected_name, expected_line) in [
        ("createUser", 8),
        ("removeUser", 8),
        ("restSvc", 8),
        ("first", 9),
        ("second", 9),
        ("restPair", 9),
        ("b", 10),
        ("c", 10),
        ("x", 11),
        ("y", 11),
        ("handleOrder", 12),
        ("fromRhs", 13),
    ] {
        let sym = facts
            .symbols
            .iter()
            .find(|s| s.name == expected_name)
            .unwrap_or_else(|| panic!("missing destructured symbol {expected_name}"));
        assert_eq!(sym.kind, "variable");
        assert!(sym.exported, "expected {expected_name} to be exported");
        assert!(
            sym.package_public,
            "expected {expected_name} to be package_public"
        );
        assert_eq!(sym.start_line, expected_line);
        assert_eq!(sym.end_line, expected_line);
        assert!(sym.start_offset < sym.end_offset);
    }

    assert!(!facts.symbols.iter().any(|s| s.name == "deleteUser"));
    assert!(!facts.symbols.iter().any(|s| s.name == "a"));

    let handle_fn = facts
        .functions
        .iter()
        .find(|f| f.owner_symbol_id.as_deref() == Some("packages/a/src/index.ts#handleOrder"))
        .expect("complexity entry for destructured default arrow function");
    assert_eq!(handle_fn.name, "handleOrder");

    let order_evidence: Vec<&ConceptEvidenceFact> = facts
        .concept_evidence
        .iter()
        .filter(|ev| ev.target_id == "packages/a/src/index.ts#Order")
        .collect();
    assert!(
        order_evidence.iter().any(|ev| {
            ev.source.as_ref().map(|s| s.symbol_id.as_str())
                == Some("packages/a/src/index.ts#handleOrder")
        }),
        "destructured default arrow function should attribute concept evidence to handleOrder: {order_evidence:?}"
    );
    assert!(
        !order_evidence.iter().any(|ev| {
            ev.source
                .as_ref()
                .is_some_and(|s| s.symbol_id.contains('{'))
        }),
        "destructured RHS must not synthesize malformed object-pattern symbol IDs: {order_evidence:?}"
    );
    let handle_decl = facts
        .declarations
        .iter()
        .find(|d| d.symbol_id == "packages/a/src/index.ts#handleOrder")
        .expect("declaration fact for destructured default handler");
    assert_eq!(handle_decl.initializer.as_deref(), Some("function"));

    let create_decl = facts
        .declarations
        .iter()
        .find(|d| d.symbol_id == "packages/a/src/index.ts#createUser")
        .expect("declaration fact for destructured binding without default");
    assert_eq!(create_decl.initializer.as_deref(), Some("none"));
}

#[test]
fn ownership_recognizes_wrapped_function_initializers_and_arrow_class_fields() {
    let mut engine = SemanticEngine::new();
    let source = concat!(
        "type Fn = () => number;\n",
        "export const f = (() => 1) as Fn;\n",
        "export const g = (() => 2) satisfies Fn;\n",
        "export const h = (() => 3);\n",
        "export const j = (<Fn>(() => 4))!;\n",
        "export const notFn = (42 as number);\n",
        "const opts: { destructuredFn?: Fn; plain?: number } = {};\n",
        "export const { destructuredFn = (() => 5) as Fn, plain = 1 } = opts;\n",
        "export class Widget {\n",
        "  count = 0;\n",
        "  handleClick = () => {\n",
        "    return this.count;\n",
        "  };\n",
        "  run = (function () {\n",
        "    return 1;\n",
        "  }) as Fn;\n",
        "  render() {\n",
        "    return this.count;\n",
        "  }\n",
        "}\n",
    );
    let reply = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo".to_string(),
                files: bmap(&[("packages/a/src/index.ts", source)]),
                declarations: BTreeMap::new(),
                root_files: vec![],
                boundaries: vec![BoundaryInput {
                    path: "packages/a".to_string(),
                    name: Some("@test/a".to_string()),
                    boundary_type: "package".to_string(),
                    export_subpaths: None,
                    entrypoints: vec![BoundaryEntrypointInput {
                        entrypoint: ".".to_string(),
                        file: "packages/a/src/index.ts".to_string(),
                    }],
                }],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: false,
            },
            ExtractionPolicy::default(),
        )
        .expect("open_workspace");

    let decls = &reply
        .snapshot
        .ownership_declarations
        .get("packages/a/src/index.ts")
        .expect("ownership declarations for index.ts")
        .declarations;

    for fn_name in ["f", "g", "h", "j", "destructuredFn"] {
        assert_eq!(
            decls.get(fn_name).map(|d| d.kind.as_str()),
            Some("function-like"),
            "expected {fn_name} to be function-like"
        );
    }
    assert_eq!(decls.get("notFn").map(|d| d.kind.as_str()), Some("other"));
    assert_eq!(decls.get("plain").map(|d| d.kind.as_str()), Some("other"));

    let widget = decls.get("Widget").expect("Widget class declaration");
    assert_eq!(widget.kind, "class");
    let members = widget
        .bodied_members
        .as_ref()
        .expect("Widget bodied_members");
    let member_names: Vec<&str> = members.iter().map(|m| m.name.as_str()).collect();
    assert_eq!(member_names, vec!["handleClick", "run", "render"]);
    assert!(members.iter().all(|m| m.kind == "method"));

    assert!(engine.dispose_session(reply.session_id));
}

#[test]
fn inline_import_type_produces_type_only_module_edge() {
    let mut engine = SemanticEngine::new();
    let reply = engine
        .open_workspace(
            WorkspaceInput {
                root: "/repo".to_string(),
                files: bmap(&[
                    (
                        "packages/a/src/b.ts",
                        "export interface B { id: string; }\n",
                    ),
                    (
                        "packages/a/src/index.ts",
                        "export type T = import(\"./b\").B;\n",
                    ),
                ]),
                declarations: BTreeMap::new(),
                root_files: vec![],
                boundaries: vec![BoundaryInput {
                    path: "packages/a".to_string(),
                    name: Some("@test/a".to_string()),
                    boundary_type: "package".to_string(),
                    export_subpaths: None,
                    entrypoints: vec![BoundaryEntrypointInput {
                        entrypoint: ".".to_string(),
                        file: "packages/a/src/index.ts".to_string(),
                    }],
                }],
                compiler_paths: BTreeMap::new(),
                compiler_options: None,
                tsconfig: None,
                mode: Some("in-memory".to_string()),
                types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
                include_module_edges: true,
            },
            ExtractionPolicy::default(),
        )
        .expect("open_workspace");

    let edges = reply.snapshot.module_edges.as_ref().expect("module_edges");
    let index_mod = edges
        .iter()
        .find(|m| m.source == "packages/a/src/index.ts")
        .expect("index module edge");
    let dep = index_mod
        .dependencies
        .iter()
        .find(|d| d.resolved == "packages/a/src/b.ts")
        .expect("resolved b.ts dependency");
    assert!(!dep.could_not_resolve);
    assert_eq!(dep.dependency_types, vec!["local", "type-only"]);

    assert!(engine.dispose_session(reply.session_id));
}

#[test]
fn complexity_counts_logical_assignment_operators() {
    let mut engine = SemanticEngine::new();
    let source = concat!(
        "export function assignLogical(a: number | null, b: number, c: number, d: number) {\n",
        "  a &&= b;\n",
        "  a ||= c;\n",
        "  a ??= d;\n",
        "  return a;\n",
        "}\n",
    );
    let boundary = BoundaryInput {
        path: "packages/a".to_string(),
        name: Some("@test/a".to_string()),
        boundary_type: "package".to_string(),
        export_subpaths: None,
        entrypoints: vec![BoundaryEntrypointInput {
            entrypoint: ".".to_string(),
            file: "packages/a/src/index.ts".to_string(),
        }],
    };
    let make_source = || PackageSource {
        root: "/repo".to_string(),
        boundary: boundary.clone(),
        files: bmap(&[("packages/a/src/index.ts", source)]),
        root_files: vec![],
        compiler_paths: BTreeMap::new(),
        compiler_options: None,
        tsconfig: None,
    };

    let all_facts = engine
        .extract_package_local(make_source(), ExtractionPolicy::default())
        .expect("extract default");
    assert_eq!(all_facts.functions.len(), 1);
    assert_eq!(all_facts.functions[0].name, "assignLogical");
    assert_eq!(all_facts.functions[0].metrics.decisions.logical, 3);
    assert_eq!(all_facts.functions[0].metrics.decisions.expression, 3);
    assert_eq!(all_facts.functions[0].metrics.decisions.total, 3);

    let no_nullish = engine
        .extract_package_local(
            make_source(),
            ExtractionPolicy {
                count_nullish_coalescing: false,
                ..ExtractionPolicy::default()
            },
        )
        .expect("extract without nullish");
    assert_eq!(no_nullish.functions[0].metrics.decisions.logical, 2);
    assert_eq!(no_nullish.functions[0].metrics.decisions.total, 2);

    let no_logical = engine
        .extract_package_local(
            make_source(),
            ExtractionPolicy {
                count_logical_operators: false,
                ..ExtractionPolicy::default()
            },
        )
        .expect("extract without logical");
    assert_eq!(no_logical.functions[0].metrics.decisions.logical, 1);
    assert_eq!(no_logical.functions[0].metrics.decisions.total, 1);
}
