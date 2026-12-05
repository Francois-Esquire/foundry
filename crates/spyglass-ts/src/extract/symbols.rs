use std::collections::BTreeMap;

use goport_core::ast;
use goport_core::checker::Checker;
use goport_core::frontend::compiler::NewProgram;
use goport_core::prelude::{ModifierFlags, Node, SymbolFlags, SymbolId, SyntaxKind};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::types::*;
use crate::vfs::{join_posix, normalize_abs_posix, relative_posix};

use super::*;

#[derive(Clone)]
pub(super) struct CollectedDecl {
    pub(super) id: String,
    pub(super) declaration_file: String,
    pub(super) name: String,
    pub(super) kind: String,
    pub(super) exported: bool,
    pub(super) exports_under_own_name: bool,
    pub(super) package_public: bool,
    pub(super) node: Node,
    pub(super) all_nodes: Vec<Node>,
    pub(super) declarations: Vec<DeclarationRecord>,
    pub(super) start_line: usize,
    pub(super) end_line: usize,
    pub(super) start_offset_utf16: usize,
    pub(super) end_offset_utf16: usize,
    pub(super) reference_findable: bool,
}

pub(super) fn is_declaration_path(path: &str) -> bool {
    path.ends_with(".d.ts") || path.ends_with(".d.mts") || path.ends_with(".d.cts")
}

#[derive(Clone)]
pub(super) struct BoundaryMatcher {
    dir: String,
    prefix: String,
}

impl BoundaryMatcher {
    pub(super) fn new(root: &str, boundary: &BoundaryInput) -> Self {
        let dir = boundary_dir(root, boundary);
        let prefix = if dir == "/" {
            "/".to_string()
        } else {
            format!("{dir}/")
        };
        Self { dir, prefix }
    }

    pub(super) fn contains(&self, abs_file: &str) -> bool {
        abs_file == self.dir || abs_file.starts_with(&self.prefix)
    }
}

pub(super) fn boundary_dir(root: &str, boundary: &BoundaryInput) -> String {
    if boundary.path.is_empty() || boundary.path == "." {
        normalize_abs_posix(root)
    } else {
        join_posix(root, &boundary.path)
    }
}

pub(super) fn kind_of(node: Node) -> &'static str {
    match node.kind() {
        SyntaxKind::FunctionDeclaration => "function",
        SyntaxKind::ClassDeclaration => "class",
        SyntaxKind::InterfaceDeclaration => "interface",
        SyntaxKind::TypeAliasDeclaration => "type",
        SyntaxKind::EnumDeclaration => "enum",
        SyntaxKind::VariableDeclaration | SyntaxKind::BindingElement => "variable",
        SyntaxKind::ModuleDeclaration => "namespace",
        _ => "other",
    }
}

pub(super) fn seed_kind_of(node: Node) -> Option<&'static str> {
    match node.kind() {
        SyntaxKind::InterfaceDeclaration => Some("interface"),
        SyntaxKind::TypeAliasDeclaration => Some("type"),
        SyntaxKind::ClassDeclaration => Some("class"),
        SyntaxKind::EnumDeclaration => Some("enum"),
        _ => None,
    }
}

pub(super) fn is_reference_findable(node: Node) -> bool {
    matches!(
        node.kind(),
        SyntaxKind::FunctionDeclaration
            | SyntaxKind::ClassDeclaration
            | SyntaxKind::InterfaceDeclaration
            | SyntaxKind::TypeAliasDeclaration
            | SyntaxKind::EnumDeclaration
            | SyntaxKind::VariableDeclaration
            | SyntaxKind::BindingElement
            | SyntaxKind::ModuleDeclaration
    )
}

pub(super) fn has_export_modifier(node: Node) -> bool {
    let holder = if matches!(
        node.kind(),
        SyntaxKind::VariableDeclaration | SyntaxKind::BindingElement
    ) {
        ancestor_of_kind(node, SyntaxKind::VariableStatement)
    } else {
        Some(node)
    };
    holder.is_some_and(|h| ast::get_combined_modifier_flags(h).intersects(ModifierFlags::EXPORT))
}

pub(super) fn ancestor_of_kind(node: Node, kind: SyntaxKind) -> Option<Node> {
    let mut cur = node.parent();
    while !cur.is_nil() {
        if cur.kind() == kind {
            return Some(cur);
        }
        cur = cur.parent();
    }
    None
}

pub(super) fn name_text(node: Node, file_ctx: &FileContext) -> Option<String> {
    let name_node = node.name();
    if name_node.is_nil() {
        return None;
    }
    if name_node.kind() == SyntaxKind::Identifier
        || name_node.kind() == SyntaxKind::StringLiteral
        || name_node.kind() == SyntaxKind::NumericLiteral
        || name_node.kind() == SyntaxKind::PrivateIdentifier
    {
        let t = name_node.text();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    let slice = file_ctx
        .pos
        .node_text(file_ctx.parsed.text(), name_node)
        .trim();
    if slice.is_empty() {
        None
    } else {
        Some(slice.to_string())
    }
}

fn collect_binding_identifiers(node: Node, out: &mut Vec<Node>) {
    if node.is_nil() {
        return;
    }
    match node.kind() {
        SyntaxKind::Identifier => out.push(node),
        SyntaxKind::ObjectBindingPattern | SyntaxKind::ArrayBindingPattern => {
            for elem in node.elements().iter() {
                if elem.is_nil() || elem.kind() != SyntaxKind::BindingElement {
                    continue;
                }
                collect_binding_identifiers(elem.name(), out);
            }
        }
        _ => {}
    }
}

pub(super) fn top_level_declarations(file_root: Node) -> Vec<Node> {
    let mut declarations = Vec::new();
    for stmt in file_root.statements().iter() {
        match stmt.kind() {
            SyntaxKind::FunctionDeclaration
            | SyntaxKind::ClassDeclaration
            | SyntaxKind::InterfaceDeclaration
            | SyntaxKind::TypeAliasDeclaration
            | SyntaxKind::EnumDeclaration
            | SyntaxKind::ModuleDeclaration => {
                declarations.push(stmt);
            }
            SyntaxKind::VariableStatement => {
                let decl_list = stmt.declaration_list();
                if !decl_list.is_nil() {
                    for decl in decl_list.declarations().nodes().iter() {
                        let mut idents = Vec::new();
                        collect_binding_identifiers(decl.name(), &mut idents);
                        for ident in idents {
                            let binding = ident.parent();
                            if !binding.is_nil() {
                                declarations.push(binding);
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    declarations
}

pub(super) fn resolve_alias(checker: &mut Checker, symbol: SymbolId) -> Option<SymbolId> {
    let mut current = symbol;
    for _ in 0..32 {
        if current.is_nil() {
            return None;
        }
        if !checker
            .symbols
            .sym(current)
            .flags
            .intersects(SymbolFlags::ALIAS)
        {
            return Some(current);
        }
        let next = checker.get_aliased_symbol(current);
        if next.is_nil() || next == current {
            return Some(current);
        }
        current = next;
    }
    None
}

pub(super) fn exported_declarations_of_file(
    checker: &mut Checker,
    file_root: Node,
) -> BTreeMap<String, Vec<Node>> {
    let mut result: BTreeMap<String, Vec<Node>> = BTreeMap::new();
    let module_sym = file_root.symbol();
    if module_sym.is_nil() {
        return result;
    }
    let exports_table = checker.get_exports_of_module(module_sym);
    if exports_table.is_nil() {
        return result;
    }
    let entries: Vec<(String, SymbolId)> = checker
        .symbols
        .iter_names(exports_table)
        .map(|(name, sym)| (name.to_string(), sym))
        .collect();

    for (export_name, sym) in entries {
        let target = resolve_alias(checker, sym).unwrap_or(sym);
        let mut decls = Vec::new();
        if !target.is_nil() {
            for &decl in &checker.symbols.sym(target).declarations {
                if !decl.is_nil() {
                    decls.push(decl);
                }
            }
        }
        if decls.is_empty() && !sym.is_nil() {
            for &decl in &checker.symbols.sym(sym).declarations {
                if !decl.is_nil() {
                    decls.push(decl);
                }
            }
        }
        if !decls.is_empty() {
            result.entry(export_name).or_default().extend(decls);
        }
    }
    result
}

pub(super) fn package_public_nodes(
    checker: &mut Checker,
    root: &str,
    boundary: &BoundaryInput,
    file_by_abs: &FxHashMap<String, usize>,
    files: &[FileContext],
) -> Option<FxHashSet<Node>> {
    if boundary.boundary_type != "package" {
        return None;
    }
    if let Some(subpaths) = &boundary.export_subpaths
        && subpaths.iter().any(|s| s.contains('*'))
    {
        return None;
    }
    if boundary.entrypoints.is_empty() {
        return None;
    }
    let mut nodes = FxHashSet::default();
    for entry in &boundary.entrypoints {
        let abs = join_posix(root, &entry.file);
        let &idx = file_by_abs.get(&abs)?;
        let exported = exported_declarations_of_file(checker, files[idx].root);
        for decls in exported.values() {
            for &d in decls {
                nodes.insert(d);
            }
        }
    }
    Some(nodes)
}

pub(super) fn collect_boundary_symbols(
    checker: &mut Checker,
    root: &str,
    boundary: &BoundaryInput,
    files: &[FileContext],
    file_by_abs: &FxHashMap<String, usize>,
    compute_public_nodes: bool,
) -> Vec<CollectedDecl> {
    let matcher = BoundaryMatcher::new(root, boundary);
    let boundary_files: Vec<&FileContext> = files
        .iter()
        .filter(|f| matcher.contains(&f.abs_path) && !f.is_declaration)
        .collect();

    let mut exported_nodes = FxHashSet::default();
    let mut exported_by_file_and_name: FxHashMap<usize, BTreeMap<String, FxHashSet<Node>>> =
        FxHashMap::default();
    for file in &boundary_files {
        let exported = exported_declarations_of_file(checker, file.root);
        let mut by_name: BTreeMap<String, FxHashSet<Node>> = BTreeMap::new();
        for (export_name, decls) in exported {
            let set = by_name.entry(export_name).or_default();
            for d in decls {
                exported_nodes.insert(d);
                set.insert(d);
            }
        }
        exported_by_file_and_name.insert(file.root.file_index(), by_name);
    }

    let public_nodes = if compute_public_nodes {
        package_public_nodes(checker, root, boundary, file_by_abs, files)
    } else {
        None
    };

    let mut collected: Vec<CollectedDecl> = Vec::new();
    let mut by_key: FxHashMap<String, usize> = FxHashMap::default();
    let mut records_by_id: FxHashMap<String, Vec<DeclarationRecord>> = FxHashMap::default();

    for file in &boundary_files {
        let file_exported_names = exported_by_file_and_name.get(&file.root.file_index());
        for decl in top_level_declarations(file.root) {
            let Some(name) = name_text(decl, file) else {
                continue;
            };
            let kind = kind_of(decl).to_string();
            let key = format!("{}#{}#{}", file.rel_path, kind, name);
            let id = format!("{}#{}", file.rel_path, name);
            let is_exported = exported_nodes.contains(&decl) || has_export_modifier(decl);
            let is_public =
                is_exported && public_nodes.as_ref().is_none_or(|set| set.contains(&decl));
            let own_name_exported = file_exported_names
                .and_then(|m| m.get(&name))
                .is_some_and(|set| set.contains(&decl));

            let text = file.parsed.text();
            let start_byte = file.pos.token_start(text, decl);
            let end_byte = file.pos.node_end(decl);
            let start_line = file.pos.line_1based(start_byte);
            let end_line = file
                .pos
                .line_1based(end_byte.saturating_sub(1).max(start_byte));
            let start_offset_utf16 = file.pos.byte_to_utf16(text, start_byte);
            let end_offset_utf16 = file.pos.byte_to_utf16(text, end_byte);

            records_by_id
                .entry(id.clone())
                .or_default()
                .push(DeclarationRecord {
                    end_line,
                    end_offset: end_offset_utf16,
                    exported: is_exported,
                    kind: kind.clone(),
                    start_line,
                    start_offset: start_offset_utf16,
                });

            if let Some(&existing_idx) = by_key.get(&key) {
                let entry = &mut collected[existing_idx];
                entry.all_nodes.push(decl);
                entry.exported |= is_exported;
                entry.exports_under_own_name |= own_name_exported;
                entry.package_public |= is_public;
                continue;
            }

            let idx = collected.len();
            by_key.insert(key, idx);
            collected.push(CollectedDecl {
                id,
                declaration_file: file.rel_path.clone(),
                name,
                kind,
                exported: is_exported,
                exports_under_own_name: own_name_exported,
                package_public: is_public,
                node: decl,
                all_nodes: vec![decl],
                declarations: Vec::new(),
                start_line,
                end_line,
                start_offset_utf16,
                end_offset_utf16,
                reference_findable: is_reference_findable(decl),
            });
        }
    }

    for list in records_by_id.values_mut() {
        list.sort_by(|a, b| {
            a.start_offset
                .cmp(&b.start_offset)
                .then_with(|| a.end_offset.cmp(&b.end_offset))
                .then_with(|| a.kind.cmp(&b.kind))
        });
    }
    for entry in &mut collected {
        if let Some(records) = records_by_id.get(&entry.id) {
            entry.declarations = records.clone();
        }
    }

    collected.sort_by(|a, b| {
        a.declaration_file
            .cmp(&b.declaration_file)
            .then_with(|| a.start_line.cmp(&b.start_line))
            .then_with(|| a.name.cmp(&b.name))
            .then_with(|| a.kind.cmp(&b.kind))
    });
    collected
}

pub(super) fn to_package_local_symbol_fact(d: &CollectedDecl) -> PackageLocalSymbolFact {
    PackageLocalSymbolFact {
        declaration_file: d.declaration_file.clone(),
        declarations: d.declarations.clone(),
        end_line: d.end_line,
        end_offset: d.end_offset_utf16,
        exported: d.exported,
        id: d.id.clone(),
        kind: d.kind.clone(),
        name: d.name.clone(),
        package_public: d.package_public,
        start_line: d.start_line,
        start_offset: d.start_offset_utf16,
    }
}

pub(super) fn to_workspace_symbol_fact(d: &CollectedDecl) -> WorkspaceSymbolFact {
    WorkspaceSymbolFact {
        declaration_file: d.declaration_file.clone(),
        declarations: d.declarations.clone(),
        end_line: d.end_line,
        end_offset: d.end_offset_utf16,
        exported: d.exported,
        exports_under_own_name: d.exports_under_own_name,
        id: d.id.clone(),
        kind: d.kind.clone(),
        name: d.name.clone(),
        reference_findable: d.reference_findable,
        start_line: d.start_line,
        start_offset: d.start_offset_utf16,
    }
}

pub(super) fn resolve_specifier_rel(
    program: &NewProgram,
    file_ctx: &FileContext,
    specifier_node: Node,
    root: &str,
) -> Option<String> {
    if specifier_node.is_nil() {
        return None;
    }
    let resolved =
        program.get_resolved_module_from_module_specifier(&*file_ctx.parsed, specifier_node)?;
    if resolved.resolved_file_name.is_empty() {
        return None;
    }
    relative_posix(root, &resolved.resolved_file_name)
}

pub(super) fn module_specifier_string(node: Node) -> Option<String> {
    if node.is_nil() {
        return None;
    }
    let t = node.text();
    if t.is_empty() {
        None
    } else {
        Some(t.to_string())
    }
}
