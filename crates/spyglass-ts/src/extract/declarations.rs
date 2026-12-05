use std::collections::BTreeSet;

use goport_core::ast;
use goport_core::checker::Checker;
use goport_core::prelude::{ModifierFlags, Node, SyntaxKind};
use rustc_hash::FxHashMap;

use crate::types::*;

use super::*;

pub(super) fn collect_package_local_declarations(
    checker: &mut Checker,
    files: &[FileContext],
    collected: &[CollectedDecl],
) -> Vec<PackageLocalDeclarationFact> {
    let file_by_idx: FxHashMap<usize, &FileContext> =
        files.iter().map(|f| (f.root.file_index(), f)).collect();
    let mut id_by_node: FxHashMap<Node, String> = FxHashMap::default();
    for sym in collected {
        for &n in &sym.all_nodes {
            id_by_node.insert(n, sym.id.clone());
        }
    }

    let mut import_specifiers: FxHashMap<usize, FxHashMap<String, String>> = FxHashMap::default();
    for file in files {
        let mut map = FxHashMap::default();
        for stmt in file.root.statements().iter() {
            if stmt.kind() == SyntaxKind::ImportDeclaration {
                let Some(spec) = module_specifier_string(stmt.module_specifier()) else {
                    continue;
                };
                let clause = stmt.import_clause();
                if clause.is_nil() {
                    continue;
                }
                if !clause.name().is_nil() {
                    map.insert(clause.name().text().to_string(), spec.clone());
                }
                let bindings = clause.named_bindings();
                if !bindings.is_nil() {
                    match bindings.kind() {
                        SyntaxKind::NamespaceImport => {
                            if !bindings.name().is_nil() {
                                map.insert(bindings.name().text().to_string(), spec.clone());
                            }
                        }
                        SyntaxKind::NamedImports => {
                            for s in bindings.elements().iter() {
                                map.insert(s.name().text().to_string(), spec.clone());
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
        import_specifiers.insert(file.root.file_index(), map);
    }

    let resolve_local = |checker: &mut Checker, ident: Option<Node>| -> Option<String> {
        let ident = ident?;
        let sym = checker.get_symbol_at_location(ident, false);
        if sym.is_nil() {
            return None;
        }
        let target = resolve_alias(checker, sym).unwrap_or(sym);
        for &d in &checker.symbols.sym(target).declarations {
            if let Some(id) = id_by_node.get(&d) {
                return Some(id.clone());
            }
        }
        None
    };

    let mut result: Vec<PackageLocalDeclarationFact> = collected
        .iter()
        .map(|sym| {
            let node = sym.node;
            let file_ctx = file_by_idx.get(&node.file_index()).copied();
            let mut fact = PackageLocalDeclarationFact {
                r#abstract: None,
                alias_shape: None,
                annotation: None,
                as_const: None,
                callee: None,
                initializer: None,
                jsx: None,
                members: None,
                symbol_id: sym.id.clone(),
                type_queries: None,
            };

            match node.kind() {
                SyntaxKind::FunctionDeclaration => {
                    if contains_jsx(node) {
                        fact.jsx = Some(true);
                    }
                }
                SyntaxKind::VariableDeclaration | SyntaxKind::BindingElement => {
                    let init = node.initializer();
                    if init.is_nil() {
                        fact.initializer = Some("none".to_string());
                    } else {
                        let (inner, as_const) = unwrap_expression(init, file_ctx);
                        let init_kind = initializer_kind_of(inner);
                        fact.initializer = Some(init_kind.to_string());
                        if as_const {
                            fact.as_const = Some(true);
                        }
                        if init_kind == "function" && contains_jsx(inner) {
                            fact.jsx = Some(true);
                        }
                        if init_kind == "call"
                            && let Some(root_ident) = root_identifier(inner)
                        {
                            let name = root_ident.text().to_string();
                            let symbol_id = resolve_local(checker, Some(root_ident));
                            let specifier = if symbol_id.is_none() {
                                import_specifiers
                                    .get(&node.file_index())
                                    .and_then(|m| m.get(&name))
                                    .cloned()
                            } else {
                                None
                            };
                            fact.callee = Some(CalleeFact {
                                name,
                                specifier,
                                symbol_id,
                            });
                        }
                    }
                    if node.kind() == SyntaxKind::VariableDeclaration {
                        let tn = node.type_();
                        if !tn.is_nil()
                            && tn.kind() == SyntaxKind::TypeReference
                            && let Some(ann) = resolve_local(checker, leftmost_name(tn.type_name()))
                        {
                            fact.annotation = Some(ann);
                        }
                    }
                }
                SyntaxKind::TypeAliasDeclaration => {
                    let tn = node.type_();
                    fact.alias_shape = Some(alias_shape_of(tn).to_string());
                    if !tn.is_nil() && tn.kind() == SyntaxKind::TypeLiteral {
                        fact.members = Some(count_members(tn.members().iter()));
                    }
                    let mut queries = BTreeSet::new();
                    let mut stack = vec![node];
                    while let Some(cur) = stack.pop() {
                        if cur.is_nil() {
                            continue;
                        }
                        if cur.kind() == SyntaxKind::TypeQuery
                            && let Some(id) = resolve_local(checker, leftmost_name(cur.expr_name()))
                        {
                            queries.insert(id);
                        }
                        cur.for_each_child(|c| {
                            stack.push(c);
                            false
                        });
                    }
                    if !queries.is_empty() {
                        fact.type_queries = Some(queries.into_iter().collect());
                    }
                }
                SyntaxKind::InterfaceDeclaration => {
                    fact.members = Some(count_members(node.members().iter()));
                }
                SyntaxKind::ClassDeclaration => {
                    fact.members = Some(count_members(node.members().iter()));
                    if ast::get_combined_modifier_flags(node).intersects(ModifierFlags::ABSTRACT) {
                        fact.r#abstract = Some(true);
                    }
                }
                _ => {}
            }

            fact
        })
        .collect();
    result.sort_by(|a, b| a.symbol_id.cmp(&b.symbol_id));
    result
}

fn contains_jsx(root: Node) -> bool {
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.is_nil() {
            continue;
        }
        if matches!(
            node.kind(),
            SyntaxKind::JsxElement | SyntaxKind::JsxSelfClosingElement | SyntaxKind::JsxFragment
        ) {
            return true;
        }
        node.for_each_child(|c| {
            stack.push(c);
            false
        });
    }
    false
}

fn unwrap_expression(node: Node, file_ctx: Option<&FileContext>) -> (Node, bool) {
    let mut inner = node;
    let mut as_const = false;
    loop {
        match inner.kind() {
            SyntaxKind::ParenthesizedExpression
            | SyntaxKind::TypeAssertionExpression
            | SyntaxKind::NonNullExpression
            | SyntaxKind::AwaitExpression => {
                inner = inner.expression();
            }
            SyntaxKind::AsExpression | SyntaxKind::SatisfiesExpression => {
                let tn = inner.type_();
                if inner.kind() == SyntaxKind::AsExpression
                    && !tn.is_nil()
                    && tn.kind() == SyntaxKind::TypeReference
                {
                    let is_const = file_ctx
                        .is_some_and(|fc| fc.pos.node_text(fc.parsed.text(), tn).trim() == "const")
                        || (!tn.type_name().is_nil() && tn.type_name().text() == "const");
                    if is_const {
                        as_const = true;
                    }
                }
                inner = inner.expression();
            }
            _ => return (inner, as_const),
        }
        if inner.is_nil() {
            return (node, as_const);
        }
    }
}

fn initializer_kind_of(node: Node) -> &'static str {
    match node.kind() {
        SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression => "function",
        SyntaxKind::ClassExpression => "class",
        SyntaxKind::ObjectLiteralExpression => "object",
        SyntaxKind::ArrayLiteralExpression => "array",
        SyntaxKind::StringLiteral
        | SyntaxKind::NumericLiteral
        | SyntaxKind::BigIntLiteral
        | SyntaxKind::NoSubstitutionTemplateLiteral
        | SyntaxKind::TemplateExpression
        | SyntaxKind::RegularExpressionLiteral
        | SyntaxKind::TrueKeyword
        | SyntaxKind::FalseKeyword
        | SyntaxKind::NullKeyword => "literal",
        SyntaxKind::PrefixUnaryExpression
            if node.operand().kind() == SyntaxKind::NumericLiteral =>
        {
            "literal"
        }
        SyntaxKind::CallExpression | SyntaxKind::TaggedTemplateExpression => "call",
        SyntaxKind::NewExpression => "new",
        SyntaxKind::Identifier | SyntaxKind::PropertyAccessExpression => "reference",
        _ => "other",
    }
}

fn root_identifier(node: Node) -> Option<Node> {
    let mut current = node;
    loop {
        if current.is_nil() {
            return None;
        }
        match current.kind() {
            SyntaxKind::Identifier => return Some(current),
            SyntaxKind::CallExpression
            | SyntaxKind::PropertyAccessExpression
            | SyntaxKind::ElementAccessExpression
            | SyntaxKind::ParenthesizedExpression => current = current.expression(),
            SyntaxKind::TaggedTemplateExpression => current = current.tag(),
            _ => return None,
        }
    }
}

fn leftmost_name(node: Node) -> Option<Node> {
    let mut current = node;
    while !current.is_nil() && current.kind() == SyntaxKind::QualifiedName {
        current = current.left();
    }
    while !current.is_nil() && current.kind() == SyntaxKind::PropertyAccessExpression {
        current = current.expression();
    }
    if !current.is_nil() && current.kind() == SyntaxKind::Identifier {
        Some(current)
    } else {
        None
    }
}

fn is_scalar_keyword(kind: SyntaxKind) -> bool {
    matches!(
        kind,
        SyntaxKind::StringKeyword
            | SyntaxKind::NumberKeyword
            | SyntaxKind::BooleanKeyword
            | SyntaxKind::BigIntKeyword
            | SyntaxKind::SymbolKeyword
    )
}

fn alias_shape_of(type_node: Node) -> &'static str {
    if type_node.is_nil() {
        return "other";
    }
    let kind = type_node.kind();
    if is_scalar_keyword(kind) {
        return "scalar";
    }
    if kind == SyntaxKind::IntersectionType {
        let parts = type_node.types().nodes();
        let has_scalar = parts.iter().any(|p| is_scalar_keyword(p.kind()));
        let has_object = parts.iter().any(|p| {
            matches!(
                p.kind(),
                SyntaxKind::TypeLiteral | SyntaxKind::TypeReference
            )
        });
        return if has_scalar && has_object {
            "brand"
        } else {
            "other"
        };
    }
    if kind == SyntaxKind::UnionType {
        let parts = type_node.types().nodes();
        return if !parts.is_empty() && parts.iter().all(|p| p.kind() == SyntaxKind::LiteralType) {
            "literal-union"
        } else {
            "other"
        };
    }
    if kind == SyntaxKind::TypeLiteral {
        return "object";
    }
    if kind == SyntaxKind::TypeReference {
        return "reference";
    }
    "other"
}

fn count_members(members: impl Iterator<Item = Node>) -> MemberCountFact {
    let mut methods = 0usize;
    let mut properties = 0usize;
    for m in members {
        match m.kind() {
            SyntaxKind::MethodSignature
            | SyntaxKind::MethodDeclaration
            | SyntaxKind::CallSignature
            | SyntaxKind::ConstructSignature => methods += 1,
            SyntaxKind::PropertySignature => {
                if !m.type_().is_nil() && m.type_().kind() == SyntaxKind::FunctionType {
                    methods += 1;
                } else {
                    properties += 1;
                }
            }
            SyntaxKind::PropertyDeclaration => {
                let init = m.initializer();
                let tn = m.type_();
                let is_fn = (!init.is_nil()
                    && matches!(
                        init.kind(),
                        SyntaxKind::ArrowFunction | SyntaxKind::FunctionExpression
                    ))
                    || (!tn.is_nil() && tn.kind() == SyntaxKind::FunctionType);
                if is_fn {
                    methods += 1;
                } else {
                    properties += 1;
                }
            }
            SyntaxKind::GetAccessor | SyntaxKind::SetAccessor => properties += 1,
            _ => {}
        }
    }
    MemberCountFact {
        methods,
        properties,
    }
}
