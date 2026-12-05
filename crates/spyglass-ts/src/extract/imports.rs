use goport_core::ast;
use goport_core::checker::Checker;
use goport_core::frontend::compiler::NewProgram;
use goport_core::modulespecifiers::SourceFileForSpecifierGeneration;
use goport_core::prelude::{Node, SymbolId, SyntaxKind};
use rustc_hash::FxHashMap;

use crate::types::*;
use crate::vfs::{join_posix, relative_posix};

use super::*;

pub(super) fn collect_outgoing_imports(
    program: &NewProgram,
    checker: &mut Checker,
    root: &str,
    boundary: &BoundaryInput,
    files: &[FileContext],
) -> Vec<OutgoingImportFact> {
    let matcher = BoundaryMatcher::new(root, boundary);
    let mut sites = Vec::new();

    for file in files {
        if !matcher.contains(&file.abs_path) {
            continue;
        }
        for stmt in file.root.statements().iter() {
            match stmt.kind() {
                SyntaxKind::ImportDeclaration => {
                    let Some(imported_rel) =
                        resolve_specifier_rel(program, file, stmt.module_specifier(), root)
                    else {
                        continue;
                    };
                    let imported_abs = join_posix(root, &imported_rel);
                    if matcher.contains(&imported_abs) || imported_abs.contains("/node_modules/") {
                        continue;
                    }
                    let clause = stmt.import_clause();
                    if clause.is_nil() {
                        continue;
                    }
                    let decl_type_only = clause.is_type_only();
                    let default_name = clause.name();
                    if !default_name.is_nil() {
                        push_outgoing_site(
                            checker,
                            root,
                            &file.rel_path,
                            &imported_rel,
                            default_name,
                            default_name,
                            "default",
                            decl_type_only,
                            &mut sites,
                        );
                    }
                    let bindings = clause.named_bindings();
                    if !bindings.is_nil() && bindings.kind() == SyntaxKind::NamedImports {
                        for spec in bindings.elements().iter() {
                            let name_node = if !spec.property_name().is_nil() {
                                spec.property_name()
                            } else {
                                spec.name()
                            };
                            let sym_name = name_node.text().to_string();
                            push_outgoing_site(
                                checker,
                                root,
                                &file.rel_path,
                                &imported_rel,
                                name_node,
                                spec.name(),
                                &sym_name,
                                decl_type_only || spec.is_type_only(),
                                &mut sites,
                            );
                        }
                    }
                }
                SyntaxKind::ExportDeclaration => {
                    let Some(imported_rel) =
                        resolve_specifier_rel(program, file, stmt.module_specifier(), root)
                    else {
                        continue;
                    };
                    let imported_abs = join_posix(root, &imported_rel);
                    if matcher.contains(&imported_abs) || imported_abs.contains("/node_modules/") {
                        continue;
                    }
                    let decl_type_only = stmt.is_type_only();
                    let export_clause = stmt.export_clause();
                    if !export_clause.is_nil() && export_clause.kind() == SyntaxKind::NamedExports {
                        for spec in export_clause.elements().iter() {
                            let name_node = if !spec.property_name().is_nil() {
                                spec.property_name()
                            } else {
                                spec.name()
                            };
                            let sym_name = name_node.text().to_string();
                            push_outgoing_site(
                                checker,
                                root,
                                &file.rel_path,
                                &imported_rel,
                                name_node,
                                spec.name(),
                                &sym_name,
                                decl_type_only || spec.is_type_only(),
                                &mut sites,
                            );
                        }
                    }
                }
                _ => {}
            }
        }
    }

    sites.sort_by(|a, b| {
        a.source_module
            .cmp(&b.source_module)
            .then_with(|| a.symbol_key.cmp(&b.symbol_key))
            .then_with(|| a.imported_file.cmp(&b.imported_file))
    });
    sites
}

#[allow(clippy::too_many_arguments)]
fn push_outgoing_site(
    checker: &mut Checker,
    root: &str,
    source_module: &str,
    imported_rel: &str,
    name_node: Node,
    fallback_node: Node,
    fallback_name: &str,
    type_only: bool,
    sites: &mut Vec<OutgoingImportFact>,
) {
    let mut sym = checker.get_symbol_at_location(name_node, false);
    if sym.is_nil() && fallback_node != name_node {
        sym = checker.get_symbol_at_location(fallback_node, false);
    }
    let target = if !sym.is_nil() {
        resolve_alias(checker, sym).unwrap_or(sym)
    } else {
        SymbolId::NIL
    };

    let (decls, symbol_name): (Vec<Node>, String) = if !target.is_nil() {
        let s = checker.symbols.sym(target);
        (s.declarations.iter().copied().collect(), s.name.to_string())
    } else {
        (Vec::new(), fallback_name.to_string())
    };

    let declaration_module = decls
        .first()
        .and_then(|&d| source_file_path_of_node(d, root))
        .unwrap_or_else(|| imported_rel.to_string());

    let type_declaration = !decls.is_empty()
        && decls.iter().all(|&d| {
            matches!(
                d.kind(),
                SyntaxKind::InterfaceDeclaration | SyntaxKind::TypeAliasDeclaration
            )
        });

    sites.push(OutgoingImportFact {
        source_module: source_module.to_string(),
        imported_file: imported_rel.to_string(),
        symbol_key: format!("{declaration_module}#{symbol_name}"),
        declaration_module,
        symbol_name,
        type_declaration,
        type_only,
    });
}

pub(super) fn source_file_path_of_node(node: Node, root: &str) -> Option<String> {
    let sf = ast::get_source_file_of_node(node);
    if sf.is_nil() {
        return None;
    }
    let abs = sf.file_name();
    relative_posix(root, &abs)
}

pub(super) fn collect_package_local_imports(
    program: &NewProgram,
    root: &str,
    boundary: &BoundaryInput,
    files: &[FileContext],
    file_by_abs: &FxHashMap<String, usize>,
) -> Vec<PackageLocalImportFact> {
    let matcher = BoundaryMatcher::new(root, boundary);
    let mut sites = Vec::new();
    for file in files {
        if file.is_node_modules || !matcher.contains(&file.abs_path) {
            continue;
        }
        let (names, members, uses) = binding_occurrences(file);
        for stmt in file.root.statements().iter() {
            match stmt.kind() {
                SyntaxKind::ImportDeclaration => {
                    let spec_node = stmt.module_specifier();
                    let Some(specifier) = module_specifier_string(spec_node) else {
                        continue;
                    };
                    let resolved =
                        resolve_specifier_rel(program, file, spec_node, root).filter(|t| {
                            let abs = join_posix(root, t);
                            matcher.contains(&abs) && file_by_abs.contains_key(&abs)
                        });
                    let (scope, target_module) = match resolved {
                        Some(t) => ("internal".to_string(), Some(t)),
                        None => ("external".to_string(), None),
                    };
                    let clause = stmt.import_clause();
                    let type_only = !clause.is_nil() && clause.is_type_only();
                    let default_name = if !clause.is_nil() && !clause.name().is_nil() {
                        Some(clause.name().text().to_string())
                    } else {
                        None
                    };
                    let mut namespace_name: Option<String> = None;
                    let mut named: Vec<(String, String, bool)> = Vec::new();
                    if !clause.is_nil() {
                        let bindings = clause.named_bindings();
                        if !bindings.is_nil() {
                            match bindings.kind() {
                                SyntaxKind::NamespaceImport => {
                                    if !bindings.name().is_nil() {
                                        namespace_name = Some(bindings.name().text().to_string());
                                    }
                                }
                                SyntaxKind::NamedImports => {
                                    for spec in bindings.elements().iter() {
                                        let imported = if !spec.property_name().is_nil() {
                                            spec.property_name().text().to_string()
                                        } else {
                                            spec.name().text().to_string()
                                        };
                                        let local = spec.name().text().to_string();
                                        named.push((imported, local, spec.is_type_only()));
                                    }
                                }
                                _ => {}
                            }
                        }
                    }

                    if let Some(def_local) = default_name {
                        let u = if scope == "internal" && !type_only {
                            uses.get(&def_local).cloned()
                        } else {
                            None
                        };
                        sites.push(PackageLocalImportFact {
                            source_module: file.rel_path.clone(),
                            specifier: specifier.clone(),
                            scope: scope.clone(),
                            target_module: target_module.clone(),
                            kind: "default".to_string(),
                            imported_name: Some("default".to_string()),
                            binding_occurrences: Some(*names.get(&def_local).unwrap_or(&0)),
                            local_name: Some(def_local),
                            type_only,
                            uses: u,
                            members: None,
                        });
                    }
                    if let Some(ns_local) = namespace_name {
                        let mem = members.get(&ns_local).map(|m| {
                            let mut v: Vec<MemberOccurrenceFact> = m
                                .iter()
                                .map(|(n, &c)| MemberOccurrenceFact {
                                    name: n.clone(),
                                    occurrences: c,
                                })
                                .collect();
                            v.sort_by(|a, b| a.name.cmp(&b.name));
                            v
                        });
                        sites.push(PackageLocalImportFact {
                            source_module: file.rel_path.clone(),
                            specifier: specifier.clone(),
                            scope: scope.clone(),
                            target_module: target_module.clone(),
                            kind: "namespace".to_string(),
                            imported_name: None,
                            binding_occurrences: Some(*names.get(&ns_local).unwrap_or(&0)),
                            local_name: Some(ns_local),
                            type_only,
                            uses: None,
                            members: mem,
                        });
                    }
                    for (imported_name, local_name, spec_type_only) in &named {
                        let site_type_only = type_only || *spec_type_only;
                        let u = if scope == "internal" && !site_type_only {
                            uses.get(local_name).cloned()
                        } else {
                            None
                        };
                        sites.push(PackageLocalImportFact {
                            source_module: file.rel_path.clone(),
                            specifier: specifier.clone(),
                            scope: scope.clone(),
                            target_module: target_module.clone(),
                            kind: if site_type_only { "type" } else { "named" }.to_string(),
                            imported_name: Some(imported_name.clone()),
                            binding_occurrences: Some(*names.get(local_name).unwrap_or(&0)),
                            local_name: Some(local_name.clone()),
                            type_only: site_type_only,
                            uses: u,
                            members: None,
                        });
                    }
                    if clause.is_nil() {
                        sites.push(PackageLocalImportFact {
                            source_module: file.rel_path.clone(),
                            specifier,
                            scope,
                            target_module,
                            kind: "side-effect".to_string(),
                            imported_name: None,
                            local_name: None,
                            binding_occurrences: None,
                            type_only: false,
                            uses: None,
                            members: None,
                        });
                    }
                }
                SyntaxKind::ExportDeclaration => {
                    let spec_node = stmt.module_specifier();
                    let Some(specifier) = module_specifier_string(spec_node) else {
                        continue;
                    };
                    let resolved =
                        resolve_specifier_rel(program, file, spec_node, root).filter(|t| {
                            let abs = join_posix(root, t);
                            matcher.contains(&abs) && file_by_abs.contains_key(&abs)
                        });
                    let (scope, target_module) = match resolved {
                        Some(t) => ("internal".to_string(), Some(t)),
                        None => ("external".to_string(), None),
                    };
                    let type_only = stmt.is_type_only();
                    let clause = stmt.export_clause();
                    if clause.is_nil() || clause.kind() != SyntaxKind::NamedExports {
                        sites.push(PackageLocalImportFact {
                            source_module: file.rel_path.clone(),
                            specifier,
                            scope,
                            target_module,
                            kind: "star-re-export".to_string(),
                            imported_name: None,
                            local_name: None,
                            binding_occurrences: None,
                            type_only,
                            uses: None,
                            members: None,
                        });
                    } else {
                        for spec in clause.elements().iter() {
                            let imported = if !spec.property_name().is_nil() {
                                spec.property_name().text().to_string()
                            } else {
                                spec.name().text().to_string()
                            };
                            let local = spec.name().text().to_string();
                            sites.push(PackageLocalImportFact {
                                source_module: file.rel_path.clone(),
                                specifier: specifier.clone(),
                                scope: scope.clone(),
                                target_module: target_module.clone(),
                                kind: "re-export".to_string(),
                                imported_name: Some(imported),
                                local_name: Some(local),
                                binding_occurrences: None,
                                type_only: type_only || spec.is_type_only(),
                                uses: None,
                                members: None,
                            });
                        }
                    }
                }
                _ => {}
            }
        }
    }

    sites.sort_by(|a, b| {
        a.source_module
            .cmp(&b.source_module)
            .then_with(|| a.specifier.cmp(&b.specifier))
            .then_with(|| a.kind.cmp(&b.kind))
            .then_with(|| a.imported_name.cmp(&b.imported_name))
            .then_with(|| a.local_name.cmp(&b.local_name))
    });
    sites
}

type BindingOccurrences = (
    FxHashMap<String, usize>,
    FxHashMap<String, FxHashMap<String, usize>>,
    FxHashMap<String, BindingUsesFact>,
);

fn binding_occurrences(file: &FileContext) -> BindingOccurrences {
    let mut names: FxHashMap<String, usize> = FxHashMap::default();
    let mut members: FxHashMap<String, FxHashMap<String, usize>> = FxHashMap::default();
    let mut uses: FxHashMap<String, BindingUsesFact> = FxHashMap::default();

    let mut stack = vec![file.root];
    while let Some(node) = stack.pop() {
        if node.is_nil() {
            continue;
        }
        if matches!(
            node.kind(),
            SyntaxKind::ImportDeclaration | SyntaxKind::ExportDeclaration
        ) {
            continue;
        }
        match node.kind() {
            SyntaxKind::Identifier => {
                let text = node.text().to_string();
                if !text.is_empty() {
                    *names.entry(text.clone()).or_insert(0) += 1;
                    if let Some(use_kind) = binding_use_of(node) {
                        let entry = uses.entry(text).or_default();
                        match use_kind {
                            "argument" => entry.argument += 1,
                            "called" => entry.called += 1,
                            "collected" => entry.collected += 1,
                            "constructed" => entry.constructed += 1,
                            "rendered" => entry.rendered += 1,
                            _ => {}
                        }
                    }
                }
            }
            SyntaxKind::PropertyAccessExpression => {
                let left = node.expression();
                let right = node.name();
                if !left.is_nil() && left.kind() == SyntaxKind::Identifier && !right.is_nil() {
                    let l = left.text().to_string();
                    let r = right.text().to_string();
                    if !l.is_empty() && !r.is_empty() {
                        *members.entry(l).or_default().entry(r).or_insert(0) += 1;
                    }
                }
            }
            SyntaxKind::QualifiedName => {
                let left = node.left();
                let right = node.right();
                if !left.is_nil() && left.kind() == SyntaxKind::Identifier && !right.is_nil() {
                    let l = left.text().to_string();
                    let r = right.text().to_string();
                    if !l.is_empty() && !r.is_empty() {
                        *members.entry(l).or_default().entry(r).or_insert(0) += 1;
                    }
                }
            }
            _ => {}
        }

        push_children_preorder(node, &mut stack);
    }
    (names, members, uses)
}

fn binding_use_of(node: Node) -> Option<&'static str> {
    let mut head = node;
    let mut parent = head.parent();
    if !parent.is_nil()
        && parent.kind() == SyntaxKind::PropertyAccessExpression
        && parent.name() == head
    {
        return None;
    }
    while !parent.is_nil()
        && parent.kind() == SyntaxKind::PropertyAccessExpression
        && parent.expression() == head
    {
        head = parent;
        parent = head.parent();
    }
    if parent.is_nil() {
        return None;
    }
    match parent.kind() {
        SyntaxKind::NewExpression => Some(if parent.expression() == head {
            "constructed"
        } else {
            "argument"
        }),
        SyntaxKind::CallExpression => Some(if parent.expression() == head {
            "called"
        } else {
            "argument"
        }),
        SyntaxKind::PropertyAssignment => {
            if parent.initializer() == head {
                Some("collected")
            } else {
                None
            }
        }
        SyntaxKind::ShorthandPropertyAssignment | SyntaxKind::ArrayLiteralExpression => {
            Some("collected")
        }
        SyntaxKind::JsxOpeningElement | SyntaxKind::JsxSelfClosingElement => {
            if parent.tag_name() == head {
                Some("rendered")
            } else {
                None
            }
        }
        _ => None,
    }
}
