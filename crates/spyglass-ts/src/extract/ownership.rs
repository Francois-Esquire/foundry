use std::collections::BTreeMap;

use goport_core::prelude::SyntaxKind;

use crate::types::*;

use super::*;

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
                    let is_bodied = matches!(
                        m.kind(),
                        SyntaxKind::MethodDeclaration
                            | SyntaxKind::Constructor
                            | SyntaxKind::GetAccessor
                            | SyntaxKind::SetAccessor
                    ) && !m.body().is_nil();
                    if !is_bodied {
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
            } else {
                let function_like = match decl.kind() {
                    SyntaxKind::FunctionDeclaration => true,
                    SyntaxKind::VariableDeclaration => {
                        let init = decl.initializer();
                        !init.is_nil()
                            && matches!(
                                init.kind(),
                                SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
                            )
                    }
                    _ => false,
                };
                if function_like {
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
