use std::collections::BTreeMap;

use goport_core::prelude::{Node, SyntaxKind};

use crate::types::*;

use super::*;

fn unwrap_expression(mut expr: Node) -> Node {
    loop {
        if expr.is_nil() {
            return expr;
        }
        match expr.kind() {
            SyntaxKind::ParenthesizedExpression
            | SyntaxKind::AsExpression
            | SyntaxKind::SatisfiesExpression
            | SyntaxKind::TypeAssertionExpression
            | SyntaxKind::NonNullExpression => {
                let inner = expr.expression();
                if inner.is_nil() {
                    return expr;
                }
                expr = inner;
            }
            _ => return expr,
        }
    }
}

fn is_function_initializer(init: Node) -> bool {
    if init.is_nil() {
        return false;
    }
    matches!(
        unwrap_expression(init).kind(),
        SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
    )
}

fn is_function_like(decl: Node) -> bool {
    match decl.kind() {
        SyntaxKind::FunctionDeclaration => true,
        SyntaxKind::VariableDeclaration | SyntaxKind::BindingElement => {
            is_function_initializer(decl.initializer())
        }
        _ => false,
    }
}

fn is_bodied_member(member: Node) -> bool {
    match member.kind() {
        SyntaxKind::MethodDeclaration
        | SyntaxKind::Constructor
        | SyntaxKind::GetAccessor
        | SyntaxKind::SetAccessor => !member.body().is_nil(),
        SyntaxKind::PropertyDeclaration => is_function_initializer(member.initializer()),
        _ => false,
    }
}

pub(super) fn collect_ownership_declarations(
    files: &[FileContext],
) -> BTreeMap<String, OwnershipFileDeclarationsFact> {
    let mut by_file: BTreeMap<String, OwnershipFileDeclarationsFact> = BTreeMap::new();
    for file in files {
        if file.is_declaration || file.is_node_modules {
            continue;
        }
        let text = file.parsed.text();
        let mut declarations: BTreeMap<String, OwnershipDeclarationFact> = BTreeMap::new();
        for decl in top_level_declarations(file.root) {
            let Some(name) = name_text(decl, file) else {
                continue;
            };
            let start_byte = file.pos.token_start(text, decl);
            let end_byte = file.pos.node_end(decl);
            let start_line = file.pos.line_1based(start_byte);
            let end_line = file
                .pos
                .line_1based(end_byte.saturating_sub(1).max(start_byte));

            let fact = if decl.kind() == SyntaxKind::ClassDeclaration {
                let mut bodied_members = Vec::new();
                for m in decl.members().iter() {
                    if !is_bodied_member(m) {
                        continue;
                    }
                    let is_ctor = m.kind() == SyntaxKind::Constructor;
                    let m_name = if is_ctor {
                        "constructor".to_string()
                    } else {
                        name_text(m, file).unwrap_or_else(|| "member".to_string())
                    };
                    let ms = file.pos.token_start(text, m);
                    let me = file.pos.node_end(m);
                    bodied_members.push(OwnershipClassMemberFact {
                        end_line: file.pos.line_1based(me.saturating_sub(1).max(ms)),
                        kind: if is_ctor { "constructor" } else { "method" }.to_string(),
                        name: m_name,
                        start_line: file.pos.line_1based(ms),
                    });
                }
                OwnershipDeclarationFact {
                    bodied_members: Some(bodied_members),
                    contract_like: false,
                    end_line,
                    kind: "class".to_string(),
                    name: name.clone(),
                    start_line,
                }
            } else if is_function_like(decl) {
                OwnershipDeclarationFact {
                    bodied_members: None,
                    contract_like: false,
                    end_line,
                    kind: "function-like".to_string(),
                    name: name.clone(),
                    start_line,
                }
            } else {
                let contract_like = decl.kind() == SyntaxKind::InterfaceDeclaration
                    && decl.members().iter().any(|m| {
                        m.kind() == SyntaxKind::MethodSignature
                            || (m.kind() == SyntaxKind::PropertySignature
                                && !m.type_().is_nil()
                                && m.type_().kind() == SyntaxKind::FunctionType)
                    });
                OwnershipDeclarationFact {
                    bodied_members: None,
                    contract_like,
                    end_line,
                    kind: "other".to_string(),
                    name: name.clone(),
                    start_line,
                }
            };
            declarations.insert(name, fact);
        }
        if !declarations.is_empty() {
            by_file.insert(
                file.rel_path.clone(),
                OwnershipFileDeclarationsFact { declarations },
            );
        }
    }
    by_file
}
