use std::cmp::Ordering;
use std::collections::BTreeSet;

use goport_core::checker::Checker;
use goport_core::prelude::{Node, SignatureKind, SymbolId, SyntaxKind, TypeFlags, TypeId};
use rustc_hash::{FxHashMap, FxHashSet};
use spyglass_core::ordering::js_locale_compare;

use crate::types::*;

use super::*;

fn syntax_properties(node: Node, file: &FileContext) -> Vec<String> {
    let mut names = BTreeSet::new();
    let mut push_member = |m: Node| {
        if let Some(n) = name_text(m, file) {
            names.insert(n);
        }
    };
    match node.kind() {
        SyntaxKind::InterfaceDeclaration | SyntaxKind::ClassDeclaration => {
            for m in node.members().iter() {
                push_member(m);
            }
        }
        SyntaxKind::TypeAliasDeclaration => {
            let tn = node.type_();
            if !tn.is_nil() && tn.kind() == SyntaxKind::TypeLiteral {
                for m in tn.members().iter() {
                    push_member(m);
                }
            }
        }
        _ => {}
    }
    names.into_iter().collect()
}

fn unwrap_type(checker: &mut Checker, ty: TypeId, wrappers: &FxHashSet<String>) -> TypeId {
    let mut current = ty;
    for _ in 0..4 {
        if current.is_nil() {
            return current;
        }
        if checker.is_array_type(current) {
            let elem = checker.get_element_type_of_array_type(current);
            if elem.is_nil() {
                return current;
            }
            current = elem;
            continue;
        }
        let name: Option<String> = {
            let t = checker.ty(current);
            let s = t.symbol();
            let sym_name = if !s.is_nil() {
                Some(checker.symbols.sym(s).name.to_string())
            } else {
                None
            };
            sym_name.or_else(|| {
                t.alias()
                    .map(|a| checker.symbols.sym(a.symbol()).name.to_string())
            })
        };
        if let Some(name) = name
            && wrappers.contains(&name)
        {
            let type_args = checker.get_type_arguments(current);
            let inner = type_args.first().copied().or_else(|| {
                checker
                    .ty(current)
                    .alias()
                    .and_then(|a| a.type_arguments().first().copied())
            });
            if let Some(next) = inner
                && !next.is_nil()
            {
                current = next;
                continue;
            }
        }
        return current;
    }
    current
}

pub(super) fn collect_overlap_index(
    checker: &mut Checker,
    files: &[FileContext],
    seed_packages_by_node: &FxHashMap<Node, Vec<String>>,
    policy: &ExtractionPolicy,
) -> (WorkspaceOverlapFacts, FxHashMap<String, Node>) {
    let wrappers: FxHashSet<String> = policy.overlap_conversion_wrappers.iter().cloned().collect();

    let mut declarations = Vec::new();

    let mut by_node: FxHashMap<Node, (String, String, bool)> = FxHashMap::default();
    let mut overlap_nodes: FxHashMap<String, Node> = FxHashMap::default();

    for file in files {
        if file.is_declaration || file.is_node_modules {
            continue;
        }
        for stmt in file.root.statements().iter() {
            let Some(kind) = seed_kind_of(stmt) else {
                continue;
            };
            let Some(name) = name_text(stmt, file) else {
                continue;
            };
            let text = file.parsed.text();
            let start_byte = file.pos.token_start(text, stmt);
            let start_line = file.pos.line_1based(start_byte);
            let start_offset = file.pos.byte_to_utf16(text, start_byte);
            let id = format!("{}#{name}", file.rel_path);
            let declaration_key = format!("{}#{kind}#{name}@{start_offset}", file.rel_path);
            let mut seed_of_packages = seed_packages_by_node
                .get(&stmt)
                .cloned()
                .unwrap_or_default();
            seed_of_packages.sort();
            seed_of_packages.dedup();
            let has_seed = !seed_of_packages.is_empty();
            by_node.insert(stmt, (id.clone(), declaration_key.clone(), has_seed));
            overlap_nodes.insert(declaration_key.clone(), stmt);
            declarations.push(OverlapDeclarationFact {
                declaration_key,
                file: file.rel_path.clone(),
                id,
                kind: kind.to_string(),
                name,
                seed_of_packages,
                start_line,
                start_offset,
                syntax_properties: syntax_properties(stmt, file),
            });
        }
    }

    let mut conversions = Vec::new();
    for file in files {
        if file.is_declaration || file.is_node_modules {
            continue;
        }
        for stmt in file.root.statements().iter() {
            match stmt.kind() {
                SyntaxKind::FunctionDeclaration => {
                    if let Some(name) = name_text(stmt, file) {
                        record_conversion_for_callable(
                            checker,
                            stmt,
                            &name,
                            &file.rel_path,
                            &wrappers,
                            &by_node,
                            &mut conversions,
                        );
                    }
                }
                SyntaxKind::ClassDeclaration => {
                    if let Some(cls_name) = name_text(stmt, file) {
                        for m in stmt.members().iter() {
                            if m.kind() == SyntaxKind::MethodDeclaration
                                && let Some(m_name) = name_text(m, file)
                            {
                                record_conversion_for_callable(
                                    checker,
                                    m,
                                    &format!("{cls_name}.{m_name}"),
                                    &file.rel_path,
                                    &wrappers,
                                    &by_node,
                                    &mut conversions,
                                );
                            }
                        }
                    }
                }
                SyntaxKind::VariableStatement => {
                    let decl_list = stmt.declaration_list();
                    if !decl_list.is_nil() {
                        for decl in decl_list.declarations().nodes().iter() {
                            let init = decl.initializer();
                            if !init.is_nil()
                                && matches!(
                                    init.kind(),
                                    SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
                                )
                                && let Some(v_name) = name_text(decl, file)
                            {
                                record_conversion_for_callable(
                                    checker,
                                    init,
                                    &v_name,
                                    &file.rel_path,
                                    &wrappers,
                                    &by_node,
                                    &mut conversions,
                                );
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    declarations.sort_by(|a, b| a.declaration_key.cmp(&b.declaration_key));
    conversions.sort_by(|a, b| {
        a.from_key
            .cmp(&b.from_key)
            .then_with(|| a.to_key.cmp(&b.to_key))
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.function.cmp(&b.function))
    });
    (
        WorkspaceOverlapFacts {
            conversions,
            declarations,
        },
        overlap_nodes,
    )
}

fn declaration_of_type(
    checker: &mut Checker,
    ty: TypeId,
    wrappers: &FxHashSet<String>,
    by_node: &FxHashMap<Node, (String, String, bool)>,
) -> Option<(String, String, bool)> {
    let inner = unwrap_type(checker, ty, wrappers);
    if inner.is_nil() {
        return None;
    }
    let sym = {
        let t = checker.ty(inner);
        t.alias().map(|a| a.symbol()).unwrap_or_else(|| t.symbol())
    };
    if sym.is_nil() {
        return None;
    }
    for &d in &checker.symbols.sym(sym).declarations {
        if let Some(found) = by_node.get(&d) {
            return Some(found.clone());
        }
    }
    None
}

fn record_conversion_for_callable(
    checker: &mut Checker,
    callable: Node,
    label: &str,
    rel_file: &str,
    wrappers: &FxHashSet<String>,
    by_node: &FxHashMap<Node, (String, String, bool)>,
    conversions: &mut Vec<OverlapConversionFact>,
) {
    let sig = checker.get_signature_from_declaration(callable);
    if sig.is_nil() {
        return;
    }
    let ret_ty = checker.get_return_type_of_signature(sig);
    let Some((to_id, to_key, to_is_seed)) = declaration_of_type(checker, ret_ty, wrappers, by_node)
    else {
        return;
    };
    for param in callable.parameters().iter() {
        let p_ty = checker.get_type_at_location(param);
        let Some((from_id, from_key, from_is_seed)) =
            declaration_of_type(checker, p_ty, wrappers, by_node)
        else {
            continue;
        };
        if from_key == to_key || (!from_is_seed && !to_is_seed) {
            continue;
        }
        conversions.push(OverlapConversionFact {
            file: rel_file.to_string(),
            from_id,
            from_key,
            function: label.to_string(),
            to_id: to_id.clone(),
            to_key: to_key.clone(),
        });
    }
}

struct InternalPropertyShape {
    name: String,
    callable: bool,
    type_id: TypeId,
    type_fingerprint: String,
}

struct InternalConceptShape {
    properties: Vec<InternalPropertyShape>,
}

fn empty_pair_facts(
    query: &OverlapPairQuery,
    left_data_like: bool,
    left_property_count: usize,
    right_data_like: bool,
    right_property_count: usize,
) -> OverlapPairFacts {
    OverlapPairFacts {
        assignability: None,
        compatible_shared_properties: Vec::new(),
        has_structure: false,
        left_data_like,
        left_error_like: false,
        left_key: query.left_key.clone(),
        left_only_properties: Vec::new(),
        left_property_count,
        right_data_like,
        right_error_like: false,
        right_key: query.right_key.clone(),
        right_only_properties: Vec::new(),
        right_property_count,
        shared_properties: Vec::new(),
    }
}

pub fn evaluate_overlap_pairs_with_checker(
    checker: &mut Checker,
    overlap_nodes: &FxHashMap<String, Node>,
    pairs: &[OverlapPairQuery],
) -> Vec<OverlapPairFacts> {
    let mut shape_cache: FxHashMap<Node, Option<InternalConceptShape>> = FxHashMap::default();
    let mut error_cache: FxHashMap<Node, bool> = FxHashMap::default();
    let mut type_cache: FxHashMap<Node, TypeId> = FxHashMap::default();

    let mut results = Vec::with_capacity(pairs.len());
    for pair in pairs {
        let left_node = overlap_nodes.get(&pair.left_key).copied();
        let right_node = overlap_nodes.get(&pair.right_key).copied();

        let (Some(ln), Some(rn)) = (left_node, right_node) else {
            results.push(empty_pair_facts(pair, false, 0, false, 0));
            continue;
        };

        let lt = *type_cache
            .entry(ln)
            .or_insert_with(|| declared_or_location_type(checker, ln));
        let rt = *type_cache
            .entry(rn)
            .or_insert_with(|| declared_or_location_type(checker, rn));

        shape_cache
            .entry(ln)
            .or_insert_with(|| compute_shape(checker, ln, lt));
        shape_cache
            .entry(rn)
            .or_insert_with(|| compute_shape(checker, rn, rt));

        let left_shape = shape_cache.get(&ln).and_then(|o| o.as_ref());
        let right_shape = shape_cache.get(&rn).and_then(|o| o.as_ref());

        let left_data_like = left_shape.is_some_and(|s| s.properties.iter().any(|p| !p.callable));
        let right_data_like = right_shape.is_some_and(|s| s.properties.iter().any(|p| !p.callable));
        let left_property_count = left_shape.map_or(0, |s| s.properties.len());
        let right_property_count = right_shape.map_or(0, |s| s.properties.len());

        let (Some(ls), Some(rs)) = (left_shape, right_shape) else {
            results.push(empty_pair_facts(
                pair,
                left_data_like,
                left_property_count,
                right_data_like,
                right_property_count,
            ));
            continue;
        };

        let left_error_like = *error_cache
            .entry(ln)
            .or_insert_with(|| derives_from_error(checker, lt, 0));
        let right_error_like = *error_cache
            .entry(rn)
            .or_insert_with(|| derives_from_error(checker, rt, 0));

        let mut shared_properties = Vec::new();
        let mut compatible_shared_properties = Vec::new();
        let mut left_only_properties = Vec::new();
        let mut right_only_properties = Vec::new();

        let mut li = 0usize;
        let mut ri = 0usize;
        while li < ls.properties.len() && ri < rs.properties.len() {
            let lp = &ls.properties[li];
            let rp = &rs.properties[ri];
            let ord = js_locale_compare(&lp.name, &rp.name).then_with(|| lp.name.cmp(&rp.name));
            match ord {
                Ordering::Less => {
                    left_only_properties.push(lp.name.clone());
                    li += 1;
                }
                Ordering::Greater => {
                    right_only_properties.push(rp.name.clone());
                    ri += 1;
                }
                Ordering::Equal => {
                    shared_properties.push(lp.name.clone());
                    if lp.type_fingerprint == rp.type_fingerprint
                        || (!lp.type_id.is_nil()
                            && !rp.type_id.is_nil()
                            && (checker.is_type_assignable_to(lp.type_id, rp.type_id)
                                || checker.is_type_assignable_to(rp.type_id, lp.type_id)))
                    {
                        compatible_shared_properties.push(lp.name.clone());
                    }
                    li += 1;
                    ri += 1;
                }
            }
        }
        while li < ls.properties.len() {
            left_only_properties.push(ls.properties[li].name.clone());
            li += 1;
        }
        while ri < rs.properties.len() {
            right_only_properties.push(rs.properties[ri].name.clone());
            ri += 1;
        }

        let l2r = !lt.is_nil() && !rt.is_nil() && checker.is_type_assignable_to(lt, rt);
        let r2l = !lt.is_nil() && !rt.is_nil() && checker.is_type_assignable_to(rt, lt);
        let assignability = match (l2r, r2l) {
            (true, true) => "both",
            (true, false) => "left-to-right",
            (false, true) => "right-to-left",
            (false, false) => "neither",
        };

        results.push(OverlapPairFacts {
            assignability: Some(assignability.to_string()),
            compatible_shared_properties,
            has_structure: true,
            left_data_like,
            left_error_like,
            left_key: pair.left_key.clone(),
            left_only_properties,
            left_property_count,
            right_data_like,
            right_error_like,
            right_key: pair.right_key.clone(),
            right_only_properties,
            right_property_count,
            shared_properties,
        });
    }
    results
}

fn declared_or_location_type(checker: &mut Checker, node: Node) -> TypeId {
    match node.kind() {
        SyntaxKind::InterfaceDeclaration
        | SyntaxKind::TypeAliasDeclaration
        | SyntaxKind::ClassDeclaration => {
            let sym = node.symbol();
            if !sym.is_nil() {
                let declared = checker.get_declared_type_of_symbol(sym);
                if !declared.is_nil() {
                    return declared;
                }
            }
        }
        _ => {}
    }
    checker.get_type_at_location(node)
}

fn is_object_like(checker: &Checker, ty: TypeId) -> bool {
    if ty.is_nil() {
        return false;
    }
    let flags = checker.ty(ty).flags();
    if flags.intersects(TypeFlags::OBJECT) {
        return true;
    }
    if flags.intersects(TypeFlags::UNION) {
        let members = checker.ty(ty).types();
        return !members.is_empty() && members.iter().all(|&m| is_object_like(checker, m));
    }
    if flags.intersects(TypeFlags::INTERSECTION) {
        let members = checker.ty(ty).types();
        return !members.is_empty() && members.iter().all(|&m| is_object_like(checker, m));
    }
    false
}

fn derives_from_error(checker: &mut Checker, ty: TypeId, depth: usize) -> bool {
    if depth >= 8 || ty.is_nil() {
        return false;
    }
    let bases = checker.get_base_types(ty);
    for base in bases {
        let sym = checker.ty(base).symbol();
        if !sym.is_nil() && checker.symbols.sym(sym).name == "Error" {
            return true;
        }
        if derives_from_error(checker, base, depth + 1) {
            return true;
        }
    }
    false
}

fn compute_shape(checker: &mut Checker, node: Node, ty: TypeId) -> Option<InternalConceptShape> {
    if node.kind() == SyntaxKind::EnumDeclaration || !is_object_like(checker, ty) {
        return None;
    }
    let prop_syms: Vec<SymbolId> = checker.get_properties_of_type(ty).to_vec();
    let mut properties = Vec::with_capacity(prop_syms.len());
    for prop_sym in prop_syms {
        let prop_name = checker.symbols.sym(prop_sym).name.to_string();
        let prop_ty = checker.get_type_of_symbol_at_location(prop_sym, node);
        let callable = !prop_ty.is_nil()
            && !checker
                .get_signatures_of_type(prop_ty, SignatureKind::CALL)
                .is_empty();
        let type_fingerprint = if prop_ty.is_nil() {
            "any".to_string()
        } else {
            checker.type_to_string_enclosing(prop_ty, node)
        };
        properties.push(InternalPropertyShape {
            name: prop_name,
            callable,
            type_id: prop_ty,
            type_fingerprint,
        });
    }
    properties
        .sort_by(|a, b| js_locale_compare(&a.name, &b.name).then_with(|| a.name.cmp(&b.name)));
    if properties.is_empty() {
        None
    } else {
        Some(InternalConceptShape { properties })
    }
}
