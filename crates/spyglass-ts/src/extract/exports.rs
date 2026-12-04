use std::collections::{BTreeMap, BTreeSet, VecDeque};

use goport_core::checker::Checker;
use goport_core::frontend::compiler::NewProgram;
use goport_core::prelude::{Node, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::types::*;
use crate::vfs::join_posix;

use super::*;

#[derive(Default)]
struct EntrypointImporterAccum {
    internal_importers: BTreeMap<String, Vec<EntrypointInternalImporterFact>>,
    internally_imported_names: BTreeSet<String>,
    namespace_imported: bool,
    star_reexporters: BTreeSet<String>,
}

pub(super) fn extract_package_export_graph(
    program: &NewProgram,
    checker: &mut Checker,
    root: &str,
    boundary: &BoundaryInput,
    collected: &[CollectedDecl],
    files: &[FileContext],
    file_by_abs: &FxHashMap<String, usize>,
) -> PackageExportGraphFacts {
    let matcher = BoundaryMatcher::new(root, boundary);
    let mut id_by_node: FxHashMap<Node, String> = FxHashMap::default();
    for sym in collected {
        for &n in &sym.all_nodes {
            id_by_node.entry(n).or_insert_with(|| sym.id.clone());
        }
    }

    let boundary_file_indices: Vec<usize> = files
        .iter()
        .enumerate()
        .filter(|(_, f)| matcher.contains(&f.abs_path) && !f.is_declaration)
        .map(|(i, _)| i)
        .collect();

    let resolved_entries: Vec<(&BoundaryEntrypointInput, Option<usize>)> = boundary
        .entrypoints
        .iter()
        .map(|entry| {
            let abs = join_posix(root, &entry.file);
            (entry, file_by_abs.get(&abs).copied())
        })
        .collect();
    let entrypoint_file_set: FxHashSet<usize> = resolved_entries
        .iter()
        .filter_map(|(_, idx)| *idx)
        .collect();

    let mut entry_file_idx_by_rel: FxHashMap<&str, usize> = FxHashMap::default();
    let mut accum_by_entry_rel: FxHashMap<&str, EntrypointImporterAccum> = FxHashMap::default();
    for (_, maybe_idx) in &resolved_entries {
        if let Some(entry_idx) = *maybe_idx {
            let rel = files[entry_idx].rel_path.as_str();
            entry_file_idx_by_rel.insert(rel, entry_idx);
            accum_by_entry_rel.entry(rel).or_default();
        }
    }

    if !entry_file_idx_by_rel.is_empty() {
        for &other_idx in &boundary_file_indices {
            let other = &files[other_idx];
            let is_test = is_test_file_path(&other.rel_path);
            let other_is_entrypoint = entrypoint_file_set.contains(&other_idx);

            for stmt in other.root.statements().iter() {
                match stmt.kind() {
                    SyntaxKind::ImportDeclaration => {
                        let Some(resolved) =
                            resolve_specifier_rel(program, other, stmt.module_specifier(), root)
                        else {
                            continue;
                        };
                        let Some(&target_entry_idx) = entry_file_idx_by_rel.get(resolved.as_str())
                        else {
                            continue;
                        };
                        if other_idx == target_entry_idx {
                            continue;
                        }
                        let Some(accum) = accum_by_entry_rel.get_mut(resolved.as_str()) else {
                            continue;
                        };
                        let clause = stmt.import_clause();
                        if clause.is_nil() {
                            continue;
                        }
                        if !clause.name().is_nil() {
                            accum
                                .internal_importers
                                .entry("default".to_string())
                                .or_default()
                                .push(EntrypointInternalImporterFact {
                                    file: other.rel_path.clone(),
                                    form: "default".to_string(),
                                    test: is_test,
                                });
                        }
                        let bindings = clause.named_bindings();
                        if !bindings.is_nil() {
                            match bindings.kind() {
                                SyntaxKind::NamespaceImport => {
                                    accum.namespace_imported = true;
                                }
                                SyntaxKind::NamedImports => {
                                    for spec in bindings.elements().iter() {
                                        let orig = if !spec.property_name().is_nil() {
                                            spec.property_name().text()
                                        } else {
                                            spec.name().text()
                                        };
                                        if !orig.is_empty() {
                                            accum
                                                .internally_imported_names
                                                .insert(orig.to_string());
                                            accum
                                                .internal_importers
                                                .entry(orig.to_string())
                                                .or_default()
                                                .push(EntrypointInternalImporterFact {
                                                    file: other.rel_path.clone(),
                                                    form: "import".to_string(),
                                                    test: is_test,
                                                });
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    SyntaxKind::ExportDeclaration if !other_is_entrypoint => {
                        let spec_node = stmt.module_specifier();
                        if spec_node.is_nil() {
                            continue;
                        }
                        let Some(resolved) = resolve_specifier_rel(program, other, spec_node, root)
                        else {
                            continue;
                        };
                        let Some(&target_entry_idx) = entry_file_idx_by_rel.get(resolved.as_str())
                        else {
                            continue;
                        };
                        if other_idx == target_entry_idx {
                            continue;
                        }
                        let Some(accum) = accum_by_entry_rel.get_mut(resolved.as_str()) else {
                            continue;
                        };
                        let clause = stmt.export_clause();
                        if clause.is_nil() || clause.kind() != SyntaxKind::NamedExports {
                            accum.star_reexporters.insert(other.rel_path.clone());
                        } else {
                            for spec in clause.elements().iter() {
                                let orig = if !spec.property_name().is_nil() {
                                    spec.property_name().text()
                                } else {
                                    spec.name().text()
                                };
                                if !orig.is_empty() {
                                    accum
                                        .internal_importers
                                        .entry(orig.to_string())
                                        .or_default()
                                        .push(EntrypointInternalImporterFact {
                                            file: other.rel_path.clone(),
                                            form: "reexport".to_string(),
                                            test: is_test,
                                        });
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    let mut seed_files: BTreeSet<usize> = boundary_file_indices.iter().copied().collect();
    let mut entrypoints: Vec<EntrypointExportGraphFact> =
        Vec::with_capacity(resolved_entries.len());

    for (entry, maybe_idx) in &resolved_entries {
        let Some(entry_idx) = *maybe_idx else {
            entrypoints.push(EntrypointExportGraphFact {
                entrypoint: entry.entrypoint.clone(),
                export_declarations: Vec::new(),
                exposed_symbols: BTreeMap::new(),
                file: entry.file.clone(),
                internal_importers: BTreeMap::new(),
                internally_imported_names: Vec::new(),
                namespace_imported: false,
                resolved: false,
                star_reexporters: Vec::new(),
            });
            continue;
        };

        seed_files.insert(entry_idx);
        let entry_file = &files[entry_idx];
        let entry_text = entry_file.parsed.text();

        let mut export_declarations = Vec::new();
        for stmt in entry_file.root.statements().iter() {
            if stmt.kind() != SyntaxKind::ExportDeclaration {
                continue;
            }
            let start_byte = entry_file.pos.token_start(entry_text, stmt);
            let line = entry_file.pos.line_1based(start_byte);
            let statement = normalize_whitespace(entry_file.pos.node_text(entry_text, stmt));
            let spec_node = stmt.module_specifier();
            let has_module_specifier = !spec_node.is_nil();
            let module_specifier_file = resolve_specifier_rel(program, entry_file, spec_node, root);
            if let Some(ref rel_target) = module_specifier_file {
                let target_abs = join_posix(root, rel_target);
                if let Some(&tidx) = file_by_abs.get(&target_abs) {
                    seed_files.insert(tidx);
                }
            }
            let mut named_exports = Vec::new();
            let clause = stmt.export_clause();
            if !clause.is_nil() && clause.kind() == SyntaxKind::NamedExports {
                for spec in clause.elements().iter() {
                    let s_start = entry_file.pos.token_start(entry_text, spec);
                    let s_line = entry_file.pos.line_1based(s_start);
                    let prop = spec.property_name();
                    let name_node = spec.name();
                    let name_str = if name_node.is_nil() {
                        String::new()
                    } else {
                        name_node.text().to_string()
                    };
                    let (orig_name, alias) = if !prop.is_nil() {
                        (prop.text().to_string(), Some(name_str))
                    } else {
                        (name_str, None)
                    };
                    named_exports.push(EntrypointNamedExportFact {
                        alias,
                        line: s_line,
                        name: orig_name,
                        type_only: spec.is_type_only(),
                    });
                }
            }
            export_declarations.push(EntrypointExportDeclarationFact {
                has_module_specifier,
                line,
                module_specifier_file,
                named_exports,
                statement,
                type_only: stmt.is_type_only(),
            });
        }

        let mut exposed_map: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        for (export_name, decls) in exported_declarations_of_file(checker, entry_file.root) {
            for d in decls {
                if let Some(sym_id) = id_by_node.get(&d) {
                    exposed_map
                        .entry(sym_id.clone())
                        .or_default()
                        .insert(export_name.clone());
                }
            }
        }
        let exposed_symbols: BTreeMap<String, Vec<String>> = exposed_map
            .into_iter()
            .map(|(id, names)| (id, names.into_iter().collect()))
            .collect();

        let (internal_importers, internally_imported_names, namespace_imported, star_reexporters) =
            match accum_by_entry_rel.get(entry_file.rel_path.as_str()) {
                Some(accum) => (
                    accum.internal_importers.clone(),
                    accum.internally_imported_names.iter().cloned().collect(),
                    accum.namespace_imported,
                    accum.star_reexporters.iter().cloned().collect(),
                ),
                None => (BTreeMap::new(), Vec::new(), false, Vec::new()),
            };

        entrypoints.push(EntrypointExportGraphFact {
            entrypoint: entry.entrypoint.clone(),
            export_declarations,
            exposed_symbols,
            file: entry.file.clone(),
            internal_importers,
            internally_imported_names,
            namespace_imported,
            resolved: true,
            star_reexporters,
        });
    }

    let mut visited: BTreeSet<usize> = seed_files.clone();
    let mut queue: VecDeque<usize> = seed_files.into_iter().collect();
    while let Some(fidx) = queue.pop_front() {
        let f = &files[fidx];
        for stmt in f.root.statements().iter() {
            if stmt.kind() != SyntaxKind::ExportDeclaration {
                continue;
            }
            let spec_node = stmt.module_specifier();
            if let Some(rel_target) = resolve_specifier_rel(program, f, spec_node, root) {
                let target_abs = join_posix(root, &rel_target);
                if target_abs.contains("/node_modules/") {
                    continue;
                }
                if let Some(&tidx) = file_by_abs.get(&target_abs)
                    && visited.insert(tidx)
                {
                    queue.push_back(tidx);
                }
            }
        }
    }

    let mut module_exports: BTreeMap<String, ModuleExportFacts> = BTreeMap::new();
    for fidx in visited {
        let f = &files[fidx];
        let mut exported_ids: BTreeSet<String> = BTreeSet::new();
        for decls in exported_declarations_of_file(checker, f.root).into_values() {
            for d in decls {
                if let Some(id) = id_by_node.get(&d) {
                    exported_ids.insert(id.clone());
                }
            }
        }
        let mut decls = Vec::new();
        for stmt in f.root.statements().iter() {
            if stmt.kind() != SyntaxKind::ExportDeclaration {
                continue;
            }
            let spec_node = stmt.module_specifier();
            let has_module_specifier = !spec_node.is_nil();
            let module_specifier_file = resolve_specifier_rel(program, f, spec_node, root);
            let mut named_exports = Vec::new();
            let clause = stmt.export_clause();
            if !clause.is_nil() && clause.kind() == SyntaxKind::NamedExports {
                for spec in clause.elements().iter() {
                    let prop = spec.property_name();
                    let name_node = spec.name();
                    let name_str = if name_node.is_nil() {
                        String::new()
                    } else {
                        name_node.text().to_string()
                    };
                    let (orig_name, alias) = if !prop.is_nil() {
                        (prop.text().to_string(), Some(name_str))
                    } else {
                        (name_str, None)
                    };
                    named_exports.push(ModuleExportNamedFact {
                        alias,
                        name: orig_name,
                    });
                }
            }
            decls.push(ModuleExportDeclarationFact {
                has_module_specifier,
                module_specifier_file,
                named_exports,
            });
        }
        module_exports.insert(
            f.rel_path.clone(),
            ModuleExportFacts {
                export_declarations: decls,
                exported_symbol_ids: exported_ids.into_iter().collect(),
            },
        );
    }

    PackageExportGraphFacts {
        entrypoints,
        module_exports,
    }
}

fn normalize_whitespace(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
