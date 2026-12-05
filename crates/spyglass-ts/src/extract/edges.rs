use std::collections::{BTreeMap, BTreeSet};

use goport_core::frontend::compiler::NewProgram;
use goport_core::prelude::{Node, SyntaxKind};
use rustc_hash::FxHashSet;

use crate::types::*;
use crate::vfs::relative_posix;

use super::*;

pub(super) fn collect_module_roles(
    root: &str,
    boundary: &BoundaryInput,
    files: &[FileContext],
) -> BTreeMap<String, ModuleRoleFact> {
    let matcher = BoundaryMatcher::new(root, boundary);
    let entrypoints: FxHashSet<&str> = boundary
        .entrypoints
        .iter()
        .map(|e| e.file.as_str())
        .collect();
    let mut roles = BTreeMap::new();
    for file in files {
        if !matcher.contains(&file.abs_path) {
            continue;
        }
        let mut imported = FxHashSet::default();
        for stmt in file.root.statements().iter() {
            if stmt.kind() == SyntaxKind::ImportDeclaration {
                let clause = stmt.import_clause();
                if !clause.is_nil() {
                    if !clause.name().is_nil() {
                        imported.insert(clause.name().text().to_string());
                    }
                    let bindings = clause.named_bindings();
                    if !bindings.is_nil() {
                        match bindings.kind() {
                            SyntaxKind::NamespaceImport => {
                                if !bindings.name().is_nil() {
                                    imported.insert(bindings.name().text().to_string());
                                }
                            }
                            SyntaxKind::NamedImports => {
                                for spec in bindings.elements().iter() {
                                    let local = spec.name().text();
                                    if !local.is_empty() {
                                        imported.insert(local.to_string());
                                    }
                                }
                            }
                            _ => {}
                        }
                    }
                }
            }
        }

        let mut re_exports = 0usize;
        let mut own_declarations = 0usize;
        for stmt in file.root.statements().iter() {
            if stmt.kind() == SyntaxKind::ExportDeclaration {
                if !stmt.module_specifier().is_nil() {
                    re_exports += 1;
                    continue;
                }
                let clause = stmt.export_clause();
                if !clause.is_nil() && clause.kind() == SyntaxKind::NamedExports {
                    let elems = clause.elements();
                    if !elems.is_empty()
                        && elems.iter().all(|spec| {
                            let local = if !spec.property_name().is_nil() {
                                spec.property_name().text()
                            } else {
                                spec.name().text()
                            };
                            imported.contains(local)
                        })
                    {
                        re_exports += 1;
                    }
                }
            } else if matches!(
                stmt.kind(),
                SyntaxKind::FunctionDeclaration
                    | SyntaxKind::ClassDeclaration
                    | SyntaxKind::VariableStatement
                    | SyntaxKind::InterfaceDeclaration
                    | SyntaxKind::TypeAliasDeclaration
                    | SyntaxKind::EnumDeclaration
                    | SyntaxKind::ModuleDeclaration
                    | SyntaxKind::ExportAssignment
            ) {
                own_declarations += 1;
            }
        }

        let classified = spyglass_core::discovery::classify_module_role(
            entrypoints.contains(file.rel_path.as_str()),
            own_declarations,
            re_exports,
        );
        let kind = match classified.kind {
            spyglass_core::discovery::ModuleRoleKind::Aggregator => "aggregator",
            spyglass_core::discovery::ModuleRoleKind::Internal => "internal",
        };
        roles.insert(
            file.rel_path.clone(),
            ModuleRoleFact {
                entrypoint: classified.entrypoint,
                kind: kind.to_string(),
                own_declarations: classified.own_declarations,
                re_exports: classified.re_exports,
            },
        );
    }
    roles
}

fn is_excluded_module_graph_path(rel_path: &str) -> bool {
    if rel_path.ends_with(".d.ts")
        || spyglass_core::discovery::is_excluded_path(rel_path)
        || rel_path.split('/').any(|seg| seg == "fixtures")
    {
        return true;
    }
    let file_name = rel_path.rsplit('/').next().unwrap_or(rel_path);
    is_config_module_name(file_name)
}

pub(super) fn is_config_module_name(file_name: &str) -> bool {
    for suffix in [
        ".config.ts",
        ".config.tsx",
        ".config.mts",
        ".config.cts",
        ".config.js",
        ".config.mjs",
        ".config.cjs",
    ] {
        if file_name.ends_with(suffix) && file_name.len() > suffix.len() {
            return true;
        }
    }
    false
}

pub(super) fn is_test_file_path(rel: &str) -> bool {
    spyglass_core::discovery::classify_file(rel) == spyglass_core::discovery::FileKind::Test
}

fn is_core_module(specifier: &str) -> bool {
    if specifier.starts_with("node:") || specifier.starts_with("bun:") {
        return true;
    }
    matches!(
        specifier,
        "assert"
            | "async_hooks"
            | "buffer"
            | "child_process"
            | "cluster"
            | "console"
            | "constants"
            | "crypto"
            | "dgram"
            | "diagnostics_channel"
            | "dns"
            | "domain"
            | "events"
            | "fs"
            | "fs/promises"
            | "http"
            | "http2"
            | "https"
            | "inspector"
            | "module"
            | "net"
            | "os"
            | "path"
            | "path/posix"
            | "path/win32"
            | "perf_hooks"
            | "process"
            | "punycode"
            | "querystring"
            | "readline"
            | "repl"
            | "stream"
            | "stream/consumers"
            | "stream/promises"
            | "stream/web"
            | "string_decoder"
            | "sys"
            | "timers"
            | "timers/promises"
            | "tls"
            | "trace_events"
            | "tty"
            | "url"
            | "util"
            | "util/types"
            | "v8"
            | "vm"
            | "wasi"
            | "worker_threads"
            | "zlib"
    )
}

pub(super) fn is_type_only_import_clause(clause: Node) -> bool {
    if clause.is_nil() {
        return false;
    }
    if clause.is_type_only() {
        return true;
    }
    if !clause.name().is_nil() {
        return false;
    }
    let bindings = clause.named_bindings();
    if bindings.is_nil() || bindings.kind() != SyntaxKind::NamedImports {
        return false;
    }
    let elems = bindings.elements();
    !elems.is_empty() && elems.iter().all(|el| el.is_type_only())
}

pub(super) fn is_type_only_export_decl(decl: Node) -> bool {
    if decl.is_type_only() {
        return true;
    }
    let clause = decl.export_clause();
    if clause.is_nil() || clause.kind() != SyntaxKind::NamedExports {
        return false;
    }
    let elems = clause.elements();
    !elems.is_empty() && elems.iter().all(|el| el.is_type_only())
}

struct DepAccum {
    core_module: bool,
    could_not_resolve: bool,
    dependency_types: BTreeSet<String>,
    resolved: String,
}

fn record_cruised_dep(
    seen: &mut BTreeMap<String, DepAccum>,
    specifier: &str,
    resolved_rel: Option<String>,
    type_only: bool,
) {
    if is_core_module(specifier) {
        let key = format!("core:{specifier}");
        let entry = seen.entry(key).or_insert_with(|| {
            let mut types = BTreeSet::new();
            types.insert("core".to_string());
            DepAccum {
                core_module: true,
                could_not_resolve: false,
                dependency_types: types,
                resolved: specifier
                    .strip_prefix("node:")
                    .unwrap_or(specifier)
                    .to_string(),
            }
        });
        if type_only {
            entry.dependency_types.insert("type-only".to_string());
        }
        return;
    }

    match resolved_rel {
        None => {
            let key = format!("unresolved:{specifier}:{type_only}");
            let entry = seen.entry(key).or_insert_with(|| {
                let mut types = BTreeSet::new();
                types.insert("unknown".to_string());
                DepAccum {
                    core_module: false,
                    could_not_resolve: true,
                    dependency_types: types,
                    resolved: specifier.to_string(),
                }
            });
            if type_only {
                entry.dependency_types.insert("type-only".to_string());
            }
        }
        Some(rel) => {
            let key = format!("resolved:{rel}:{type_only}");
            let entry = seen.entry(key).or_insert_with(|| {
                let mut types = BTreeSet::new();
                types.insert(
                    if rel.starts_with("node_modules/") {
                        "npm"
                    } else {
                        "local"
                    }
                    .to_string(),
                );
                DepAccum {
                    core_module: false,
                    could_not_resolve: false,
                    dependency_types: types,
                    resolved: rel,
                }
            });
            if type_only {
                entry.dependency_types.insert("type-only".to_string());
            }
        }
    }
}

pub(super) fn collect_cruised_module_edges(
    program: &NewProgram,
    root: &str,
    files: &[FileContext],
) -> Vec<CruisedModuleFact> {
    let mut modules = Vec::new();
    for file in files {
        if file.is_declaration
            || file.is_node_modules
            || is_excluded_module_graph_path(&file.rel_path)
        {
            continue;
        }
        let mut seen: BTreeMap<String, DepAccum> = BTreeMap::new();
        let default_mode = program.get_default_resolution_mode_for_file(&*file.parsed);

        for directive in &file.parsed.type_reference_directives {
            let spec = &directive.file_name;
            let resolved = program
                .get_resolved_type_reference_directive(&*file.parsed, spec, default_mode)
                .and_then(|r| {
                    if r.resolved_file_name.is_empty() {
                        None
                    } else {
                        relative_posix(root, &r.resolved_file_name)
                    }
                })
                .or_else(|| {
                    program
                        .get_resolved_module(&*file.parsed, spec, default_mode)
                        .and_then(|r| {
                            if r.resolved_file_name.is_empty() {
                                None
                            } else {
                                relative_posix(root, &r.resolved_file_name)
                            }
                        })
                });
            record_cruised_dep(&mut seen, spec, resolved, true);
        }

        let mut stack = vec![file.root];
        while let Some(node) = stack.pop() {
            if node.is_nil() {
                continue;
            }
            match node.kind() {
                SyntaxKind::ImportDeclaration => {
                    let spec_node = node.module_specifier();
                    if let Some(specifier) = module_specifier_string(spec_node) {
                        let type_only = is_type_only_import_clause(node.import_clause());
                        let resolved = resolve_specifier_rel(program, file, spec_node, root);
                        record_cruised_dep(&mut seen, &specifier, resolved, type_only);
                    }
                }
                SyntaxKind::ExportDeclaration => {
                    let spec_node = node.module_specifier();
                    if let Some(specifier) = module_specifier_string(spec_node) {
                        let type_only = is_type_only_export_decl(node);
                        let resolved = resolve_specifier_rel(program, file, spec_node, root);
                        record_cruised_dep(&mut seen, &specifier, resolved, type_only);
                    }
                }
                SyntaxKind::ImportEqualsDeclaration => {
                    let mod_ref = node.module_reference();
                    if !mod_ref.is_nil() && mod_ref.kind() == SyntaxKind::ExternalModuleReference {
                        let expr = mod_ref.expression();
                        if !expr.is_nil()
                            && expr.kind() == SyntaxKind::StringLiteral
                            && let Some(specifier) = module_specifier_string(expr)
                        {
                            let resolved = resolve_specifier_rel(program, file, expr, root);
                            record_cruised_dep(
                                &mut seen,
                                &specifier,
                                resolved,
                                node.is_type_only(),
                            );
                        }
                    }
                }
                SyntaxKind::CallExpression => {
                    let expr = node.expression();
                    let args = node.arguments();
                    if let Some(first_arg) = args.iter().next()
                        && matches!(
                            first_arg.kind(),
                            SyntaxKind::StringLiteral | SyntaxKind::NoSubstitutionTemplateLiteral
                        )
                    {
                        let is_import_or_require = !expr.is_nil()
                            && (expr.kind() == SyntaxKind::ImportKeyword
                                || (expr.kind() == SyntaxKind::Identifier
                                    && expr.text() == "require"));
                        if is_import_or_require
                            && let Some(specifier) = module_specifier_string(first_arg)
                        {
                            let resolved = resolve_specifier_rel(program, file, first_arg, root);
                            record_cruised_dep(&mut seen, &specifier, resolved, false);
                        }
                    }
                }
                SyntaxKind::ImportType => {
                    let arg = node.argument();
                    if !arg.is_nil() && arg.kind() == SyntaxKind::LiteralType {
                        let lit = arg.literal();
                        if !lit.is_nil()
                            && lit.kind() == SyntaxKind::StringLiteral
                            && let Some(specifier) = module_specifier_string(lit)
                        {
                            let resolved = resolve_specifier_rel(program, file, lit, root);

                            record_cruised_dep(&mut seen, &specifier, resolved, false);
                        }
                    }
                }
                _ => {}
            }

            push_children_preorder(node, &mut stack);
        }

        let mut deps: Vec<CruisedDependencyFact> = seen
            .into_values()
            .map(|entry| CruisedDependencyFact {
                core_module: entry.core_module,
                could_not_resolve: entry.could_not_resolve,
                dependency_types: entry.dependency_types.into_iter().collect(),
                resolved: entry.resolved,
            })
            .collect();
        deps.sort_by(|a, b| {
            a.resolved.cmp(&b.resolved).then_with(|| {
                let a_type = a.dependency_types.iter().any(|t| t == "type-only");
                let b_type = b.dependency_types.iter().any(|t| t == "type-only");
                a_type.cmp(&b_type)
            })
        });
        modules.push(CruisedModuleFact {
            dependencies: deps,
            source: file.rel_path.clone(),
        });
    }
    modules.sort_by(|a, b| a.source.cmp(&b.source));
    modules
}
