use goport_core::checker::Checker;
use goport_core::prelude::{Node, SymbolFlags, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::types::*;

use super::*;

fn is_direct_binding_of_decl(elem: Node, decl: Node) -> bool {
    let mut cur = elem.parent();
    while !cur.is_nil() {
        if cur == decl {
            return true;
        }
        if !matches!(
            cur.kind(),
            SyntaxKind::ObjectBindingPattern
                | SyntaxKind::ArrayBindingPattern
                | SyntaxKind::BindingElement
        ) {
            return false;
        }
        cur = cur.parent();
    }
    false
}

fn top_level_binding_owner(node: Node, decl: Node) -> Option<Node> {
    let mut cur = node;
    while !cur.is_nil() && cur != decl {
        if cur.kind() == SyntaxKind::BindingElement
            && !cur.name().is_nil()
            && cur.name().kind() == SyntaxKind::Identifier
            && is_direct_binding_of_decl(cur, decl)
        {
            return Some(cur);
        }
        cur = cur.parent();
    }
    None
}

fn top_level_owner(node: Node, file_ctx: &FileContext) -> Option<Node> {
    let mut cur = node;
    while !cur.is_nil() {
        let parent = cur.parent();
        if !parent.is_nil() && parent.kind() == SyntaxKind::SourceFile {
            if cur.kind() == SyntaxKind::VariableStatement {
                let text = file_ctx.parsed.text();
                let start = file_ctx.pos.token_start(text, node);
                let decl_list = cur.declaration_list();
                if !decl_list.is_nil() {
                    for decl in decl_list.declarations().nodes().iter() {
                        let d_start = file_ctx.pos.token_start(text, decl);
                        let d_end = file_ctx.pos.node_end(decl);
                        if d_start <= start && start <= d_end {
                            if !decl.name().is_nil() && decl.name().kind() == SyntaxKind::Identifier
                            {
                                return Some(decl);
                            }
                            return top_level_binding_owner(node, decl);
                        }
                    }
                }
                return None;
            }
            return Some(cur);
        }
        cur = parent;
    }
    None
}

pub(super) struct SeedGroupState {
    pub(super) by_node: FxHashMap<Node, String>,
    pub(super) evidence: Vec<ConceptEvidenceFact>,
}

pub(super) fn sweep_concept_evidence(
    checker: &mut Checker,
    files: &[FileContext],
    groups: &mut [SeedGroupState],
) {
    if groups.iter().all(|g| g.by_node.is_empty()) {
        return;
    }

    for file in files {
        if file.is_declaration || file.is_node_modules {
            continue;
        }
        let mut stack = vec![file.root];
        while let Some(node) = stack.pop() {
            if node.is_nil() {
                continue;
            }
            match node.kind() {
                SyntaxKind::TypeReference => {
                    let type_name = node.type_name();
                    if !type_name.is_nil() {
                        let matched = match_seeds_at(checker, type_name, groups);
                        if !matched.is_empty() {
                            let parent = node.parent();
                            let kind = if !parent.is_nil()
                                && parent.kind() == SyntaxKind::HeritageClause
                            {
                                if parent.token() == SyntaxKind::ImplementsKeyword {
                                    "implements"
                                } else {
                                    "extends"
                                }
                            } else if !parent.is_nil()
                                && parent.kind() == SyntaxKind::TypeAliasDeclaration
                                && parent.type_() == node
                            {
                                "alias"
                            } else {
                                let (ctx, _) = classify_reference(type_name);
                                match ctx {
                                    "parameter-type" | "return-type" | "property-type" => ctx,
                                    _ => "type-reference",
                                }
                            };
                            record_concept_evidence(file, node, kind, &matched, groups);
                        }
                    }
                }
                SyntaxKind::ExpressionWithTypeArguments => {
                    let clause = node.parent();
                    if !clause.is_nil() && clause.kind() == SyntaxKind::HeritageClause {
                        let expr = node.expression();
                        if !expr.is_nil() {
                            let matched = match_seeds_at(checker, expr, groups);
                            if !matched.is_empty() {
                                let kind = if clause.token() == SyntaxKind::ImplementsKeyword {
                                    "implements"
                                } else {
                                    "extends"
                                };
                                record_concept_evidence(file, node, kind, &matched, groups);
                            }
                        }
                    }
                }
                SyntaxKind::NewExpression => {
                    let expr = node.expression();
                    if !expr.is_nil() {
                        let matched = match_seeds_at(checker, expr, groups);
                        if !matched.is_empty() {
                            record_concept_evidence(file, node, "constructs", &matched, groups);
                        }
                    }
                }
                _ => {}
            }

            push_children_preorder(node, &mut stack);
        }
    }

    for g in groups.iter_mut() {
        g.evidence.sort_by(|a, b| {
            a.target_id
                .cmp(&b.target_id)
                .then_with(|| a.file.cmp(&b.file))
                .then_with(|| a.start_offset.cmp(&b.start_offset))
                .then_with(|| a.kind.cmp(&b.kind))
        });
    }
}

fn match_seeds_at(
    checker: &mut Checker,
    node: Node,
    groups: &[SeedGroupState],
) -> Vec<(usize, String)> {
    let mut sym = checker.get_symbol_at_location(node, false);
    if sym.is_nil() {
        return Vec::new();
    }
    if checker
        .symbols
        .sym(sym)
        .flags
        .intersects(SymbolFlags::ALIAS)
    {
        sym = checker.get_aliased_symbol(sym);
        if sym.is_nil() {
            return Vec::new();
        }
    }
    let mut found = Vec::new();
    let mut matched_groups = FxHashSet::default();
    for &decl in &checker.symbols.sym(sym).declarations {
        for (gi, g) in groups.iter().enumerate() {
            if matched_groups.contains(&gi) {
                continue;
            }
            if let Some(seed_id) = g.by_node.get(&decl) {
                matched_groups.insert(gi);
                found.push((gi, seed_id.clone()));
            }
        }
        if matched_groups.len() == groups.len() {
            break;
        }
    }
    found
}

fn record_concept_evidence(
    file: &FileContext,
    at: Node,
    kind: &str,
    matched: &[(usize, String)],
    groups: &mut [SeedGroupState],
) {
    let top = top_level_owner(at, file);
    let source = top.and_then(|t| {
        name_text(t, file).map(|name| ConceptEvidenceSourceFact {
            kind: kind_of(t).to_string(),
            symbol_id: format!("{}#{}", file.rel_path, name),
            name,
        })
    });
    let text = file.parsed.text();
    let start_byte = file.pos.token_start(text, at);
    let line = file.pos.line_1based(start_byte);
    let start_offset = file.pos.byte_to_utf16(text, start_byte);

    for (gi, seed_id) in matched {
        if let Some(t) = top
            && groups[*gi].by_node.get(&t).is_some_and(|s| s == seed_id)
        {
            continue;
        }
        groups[*gi].evidence.push(ConceptEvidenceFact {
            file: file.rel_path.clone(),
            kind: kind.to_string(),
            line,
            source: source.clone(),
            start_offset,
            target_id: seed_id.clone(),
        });
    }
}
