use std::collections::BTreeSet;

use goport_core::ast::is_part_of_type_node;
use goport_core::checker::Checker;
use goport_core::prelude::{Node, SymbolId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::types::*;

use super::*;

pub(super) fn classify_reference(ref_node: Node) -> (&'static str, &'static str) {
    if let Some(heritage) = classify_heritage(ref_node) {
        return heritage;
    }
    if is_part_of_type_node(ref_node) {
        return (type_context(ref_node), "type");
    }
    let parent = ref_node.parent();
    if !parent.is_nil() {
        if parent.kind() == SyntaxKind::CallExpression && parent.expression() == ref_node {
            return ("call", "value");
        }
        if parent.kind() == SyntaxKind::NewExpression && parent.expression() == ref_node {
            return ("construct", "value");
        }
        if is_expression_node(ref_node) {
            return ("value-reference", "value");
        }
    }
    ("unknown", "unknown")
}

fn is_expression_node(node: Node) -> bool {
    matches!(
        node.kind(),
        SyntaxKind::Identifier
            | SyntaxKind::PropertyAccessExpression
            | SyntaxKind::ElementAccessExpression
            | SyntaxKind::CallExpression
            | SyntaxKind::NewExpression
            | SyntaxKind::ThisKeyword
            | SyntaxKind::SuperKeyword
            | SyntaxKind::AsExpression
            | SyntaxKind::SatisfiesExpression
            | SyntaxKind::NonNullExpression
            | SyntaxKind::ParenthesizedExpression
    )
}

fn classify_heritage(ref_node: Node) -> Option<(&'static str, &'static str)> {
    if let Some(expr) = ancestor_of_kind(ref_node, SyntaxKind::ExpressionWithTypeArguments)
        && expr.expression() == ref_node
    {
        let clause = expr.parent();
        if !clause.is_nil() && clause.kind() == SyntaxKind::HeritageClause {
            if clause.token() == SyntaxKind::ImplementsKeyword {
                return Some(("implements", "type"));
            }
            let owner = clause.parent();
            let is_class = matches!(
                owner.kind(),
                SyntaxKind::ClassDeclaration | SyntaxKind::ClassExpression
            );
            return Some(("extends", if is_class { "value" } else { "type" }));
        }
    }

    if let Some(type_ref) = ancestor_of_kind(ref_node, SyntaxKind::TypeReference)
        && type_ref.type_name() == ref_node
    {
        let clause = type_ref.parent();
        if !clause.is_nil() && clause.kind() == SyntaxKind::HeritageClause {
            if clause.token() == SyntaxKind::ImplementsKeyword {
                return Some(("implements", "type"));
            }
            return Some(("extends", "type"));
        }
    }
    None
}

fn type_context(ref_node: Node) -> &'static str {
    let mut top = ref_node;
    loop {
        let parent = top.parent();
        if parent.is_nil() || !is_part_of_type_node(parent) {
            break;
        }
        top = parent;
    }
    let owner = top.parent();
    if owner.is_nil() {
        return "type-reference";
    }
    match owner.kind() {
        SyntaxKind::Parameter => "parameter-type",
        SyntaxKind::PropertySignature | SyntaxKind::PropertyDeclaration => "property-type",
        SyntaxKind::FunctionDeclaration
        | SyntaxKind::FunctionExpression
        | SyntaxKind::ArrowFunction
        | SyntaxKind::MethodDeclaration
        | SyntaxKind::MethodSignature
            if owner.type_() == top =>
        {
            "return-type"
        }
        _ => "type-reference",
    }
}

struct ImportSiteInfo {
    re_export: bool,
    specifier: Option<String>,
    type_only: bool,
}

fn import_site_of(ref_node: Node) -> Option<ImportSiteInfo> {
    if let Some(import_spec) = ancestor_of_kind(ref_node, SyntaxKind::ImportSpecifier)
        && let Some(import_decl) = ancestor_of_kind(import_spec, SyntaxKind::ImportDeclaration)
    {
        let clause = import_decl.import_clause();
        let decl_type_only = !clause.is_nil() && clause.is_type_only();
        return Some(ImportSiteInfo {
            re_export: false,
            specifier: module_specifier_string(import_decl.module_specifier()),
            type_only: import_spec.is_type_only() || decl_type_only,
        });
    }
    if let Some(export_spec) = ancestor_of_kind(ref_node, SyntaxKind::ExportSpecifier)
        && let Some(export_decl) = ancestor_of_kind(export_spec, SyntaxKind::ExportDeclaration)
    {
        return Some(ImportSiteInfo {
            re_export: true,
            specifier: module_specifier_string(export_decl.module_specifier()),
            type_only: export_spec.is_type_only() || export_decl.is_type_only(),
        });
    }
    if let Some(import_clause) = ancestor_of_kind(ref_node, SyntaxKind::ImportClause)
        && import_clause.name() == ref_node
    {
        let parent = import_clause.parent();
        let specifier = if !parent.is_nil() && parent.kind() == SyntaxKind::ImportDeclaration {
            module_specifier_string(parent.module_specifier())
        } else {
            None
        };
        return Some(ImportSiteInfo {
            re_export: false,
            specifier,
            type_only: import_clause.is_type_only(),
        });
    }
    None
}

pub(super) struct RefTarget {
    pub(super) key: String,
    pub(super) boundary: BoundaryMatcher,
    pub(super) nodes: Vec<Node>,
}

pub(super) fn index_workspace_references(
    checker: &mut Checker,
    files: &[FileContext],
    targets: &[RefTarget],
) -> (
    FxHashMap<String, Vec<ClassifiedReferenceSite>>,
    BTreeSet<usize>,
) {
    let mut by_declaration: FxHashMap<Node, Vec<usize>> = FxHashMap::default();
    for (idx, target) in targets.iter().enumerate() {
        for &node in &target.nodes {
            by_declaration.entry(node).or_default().push(idx);
        }
    }
    let mut per_target: Vec<Vec<ClassifiedReferenceSite>> = vec![Vec::new(); targets.len()];
    let mut referenced_files: BTreeSet<usize> = BTreeSet::new();
    if targets.is_empty() {
        return (FxHashMap::default(), referenced_files);
    }

    for (file_idx, file) in files.iter().enumerate() {
        if file.is_node_modules {
            continue;
        }
        let mut seen_starts: FxHashSet<usize> = FxHashSet::default();
        let mut stack: Vec<Node> = vec![file.root];
        let mut jsdoc_visited: FxHashSet<Node> = FxHashSet::default();

        while let Some(node) = stack.pop() {
            if node.is_nil() {
                continue;
            }

            let docs = node.js_doc(file.root);
            if !docs.is_empty() {
                for doc in docs.iter() {
                    if !doc.is_nil() && jsdoc_visited.insert(doc) {
                        stack.push(doc);
                    }
                }
            }

            if node.kind() == SyntaxKind::Identifier {
                visit_identifier_ref(
                    checker,
                    file_idx,
                    file,
                    node,
                    targets,
                    &by_declaration,
                    &mut seen_starts,
                    &mut per_target,
                    &mut referenced_files,
                );
            }

            push_children_preorder(node, &mut stack);
        }
    }

    let mut result = FxHashMap::default();
    for (target, mut sites) in targets.iter().zip(per_target) {
        sites.sort_by(|a, b| {
            a.file()
                .cmp(b.file())
                .then_with(|| a.start_offset().cmp(&b.start_offset()))
                .then_with(|| a.kind_str().cmp(b.kind_str()))
        });
        result.insert(target.key.clone(), sites);
    }
    (result, referenced_files)
}

#[allow(clippy::too_many_arguments)]
fn visit_identifier_ref(
    checker: &mut Checker,
    file_idx: usize,
    file: &FileContext,
    identifier: Node,
    targets: &[RefTarget],
    by_declaration: &FxHashMap<Node, Vec<usize>>,
    seen_starts: &mut FxHashSet<usize>,
    per_target: &mut [Vec<ClassifiedReferenceSite>],
    referenced_files: &mut BTreeSet<usize>,
) {
    let parent = identifier.parent();
    if !parent.is_nil()
        && parent.kind() == SyntaxKind::ShorthandPropertyAssignment
        && parent.name() == identifier
    {
        let sym = checker.get_shorthand_assignment_value_symbol(parent);
        record_symbol_ref(
            checker,
            file_idx,
            file,
            identifier,
            sym,
            targets,
            by_declaration,
            seen_starts,
            per_target,
            referenced_files,
        );
        return;
    }

    if !parent.is_nil()
        && parent.kind() == SyntaxKind::BindingElement
        && parent.name() == identifier
        && parent.property_name().is_nil()
    {
        let gp = parent.parent();
        if !gp.is_nil() && gp.kind() == SyntaxKind::ObjectBindingPattern {
            let pattern_ty = checker.get_type_at_location(gp);
            if !pattern_ty.is_nil() {
                let text = identifier.text().to_string();
                let prop_sym = checker.get_property_of_type(pattern_ty, &text);
                record_symbol_ref(
                    checker,
                    file_idx,
                    file,
                    identifier,
                    prop_sym,
                    targets,
                    by_declaration,
                    seen_starts,
                    per_target,
                    referenced_files,
                );
            }
        }
    }

    let sym = checker.get_symbol_at_location(identifier, false);
    record_symbol_ref(
        checker,
        file_idx,
        file,
        identifier,
        sym,
        targets,
        by_declaration,
        seen_starts,
        per_target,
        referenced_files,
    );
}

#[allow(clippy::too_many_arguments)]
fn record_symbol_ref(
    checker: &mut Checker,
    file_idx: usize,
    file: &FileContext,
    identifier: Node,
    symbol: SymbolId,
    targets: &[RefTarget],
    by_declaration: &FxHashMap<Node, Vec<usize>>,
    seen_starts: &mut FxHashSet<usize>,
    per_target: &mut [Vec<ClassifiedReferenceSite>],
    referenced_files: &mut BTreeSet<usize>,
) {
    if symbol.is_nil() {
        return;
    }
    let mut candidates = [symbol, SymbolId::NIL];
    let mut cand_count = 1usize;
    if let Some(resolved) = resolve_alias(checker, symbol)
        && resolved != symbol
    {
        candidates[1] = resolved;
        cand_count = 2;
    }

    let mut matched_targets: Vec<usize> = Vec::new();
    for &cand in &candidates[..cand_count] {
        if cand.is_nil() {
            continue;
        }
        for &decl in &checker.symbols.sym(cand).declarations {
            if let Some(target_indices) = by_declaration.get(&decl) {
                for &ti in target_indices {
                    if !targets[ti].boundary.contains(&file.abs_path)
                        && !matched_targets.contains(&ti)
                    {
                        matched_targets.push(ti);
                    }
                }
            }
        }
    }

    if matched_targets.is_empty() {
        return;
    }

    let text = file.parsed.text();
    let start_byte = file.pos.token_start(text, identifier);
    if !seen_starts.insert(start_byte) {
        return;
    }
    referenced_files.insert(file_idx);

    let line = file.pos.line_1based(start_byte);
    let start_offset = file.pos.byte_to_utf16(text, start_byte);
    let fact = if let Some(site) = import_site_of(identifier) {
        ClassifiedReferenceSite::ImportSite {
            file: file.rel_path.clone(),
            line,
            re_export: site.re_export,
            specifier: site.specifier,
            start_offset,
            type_only: site.type_only,
        }
    } else {
        let (context, space) = classify_reference(identifier);
        ClassifiedReferenceSite::Usage {
            context: context.to_string(),
            file: file.rel_path.clone(),
            line,
            space: space.to_string(),
            start_offset,
        }
    };
    for ti in matched_targets {
        per_target[ti].push(fact.clone());
    }
}
