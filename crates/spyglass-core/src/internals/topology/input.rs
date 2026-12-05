use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

use crate::discovery::{FileKind, ModuleRole};
use crate::internals::composition::ImportUses;
use crate::ordering::js_locale_compare;

use super::directories::{directory_distance, directory_of, path_region_of, strip_package_prefix};
use super::types::{InternalEdgeLocality, InternalEdgeSymbol, InternalModuleEdge};

crate::wire_enum! {
    pub enum SymbolKind {
        Function = "function",
        Class = "class",
        Interface = "interface",
        Type = "type",
        Enum = "enum",
        Variable = "variable",
        Namespace = "namespace",
        Other = "other",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ConceptSeedKind {
    Interface,
    Class,
    Type,
    Enum,
    Namespace,
}

crate::wire_enum! {
    ord
    pub enum ConceptRelationshipKind {
        Alias = "alias",
        Constructs = "constructs",
        Extends = "extends",
        Implements = "implements",
        ParameterType = "parameter-type",
        PropertyType = "property-type",
        ReturnType = "return-type",
        TypeReference = "type-reference",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PackageLocalImportKind {
    Named,
    Type,
    Default,
    Namespace,
    SideEffect,
    ReExport,
    StarReExport,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PackageLocalImportScope {
    Internal,
    External,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalNamespaceMember {
    pub name: String,
    pub occurrences: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalImport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding_occurrences: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub imported_name: Option<String>,
    pub kind: PackageLocalImportKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<PackageLocalNamespaceMember>>,
    pub scope: PackageLocalImportScope,
    pub source_module: String,
    pub specifier: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_module: Option<String>,
    pub type_only: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uses: Option<ImportUses>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalIdentity {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalSourceFile {
    pub kind: FileKind,
    pub path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalSymbol {
    pub declaration_file: String,
    pub exported: bool,
    pub id: String,
    pub kind: SymbolKind,
    pub name: String,
    pub package_public: bool,
    #[serde(default)]
    pub start_line: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalDefaultExport {
    pub module: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalConceptSeed {
    pub file: String,
    pub id: String,
    pub kind: ConceptSeedKind,
    pub name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalConceptParticipation {
    pub concept_id: String,
    pub module: String,
    #[serde(default)]
    pub relationships: BTreeMap<ConceptRelationshipKind, usize>,
    #[serde(default)]
    pub symbols: Vec<String>,
}

crate::wire_enum! {
    pub enum PackageLocalInitializer {
        Function = "function",
        Class = "class",
        Object = "object",
        Array = "array",
        Literal = "literal",
        Call = "call",
        New = "new",
        Reference = "reference",
        Other = "other",
        None = "none",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PackageLocalAliasShape {
    Scalar,
    Brand,
    LiteralUnion,
    Object,
    Reference,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalCallee {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub specifier: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalDeclarationConcept {
    pub concept_id: String,
    #[serde(default)]
    pub relationships: BTreeMap<ConceptRelationshipKind, usize>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalMembers {
    pub methods: usize,
    pub properties: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalDeclaration {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub r#abstract: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias_shape: Option<PackageLocalAliasShape>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotation: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub as_const: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callee: Option<PackageLocalCallee>,
    #[serde(default)]
    pub concepts: Vec<PackageLocalDeclarationConcept>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub initializer: Option<PackageLocalInitializer>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub jsx: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub members: Option<PackageLocalMembers>,
    pub symbol_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_queries: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalFunctionMetrics {
    pub statements: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalFunction {
    pub file: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_symbol_id: Option<String>,
    pub metrics: PackageLocalFunctionMetrics,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalComplexity {
    #[serde(default)]
    pub functions: Vec<PackageLocalFunction>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalReport {
    pub package: PackageLocalIdentity,
    #[serde(default)]
    pub sources: Vec<PackageLocalSourceFile>,
    #[serde(default)]
    pub symbols: Vec<PackageLocalSymbol>,
    #[serde(default)]
    pub imports: Vec<PackageLocalImport>,
    #[serde(default)]
    pub default_exports: Vec<PackageLocalDefaultExport>,
    #[serde(default)]
    pub module_roles: BTreeMap<String, ModuleRole>,
    #[serde(default)]
    pub local_complexity: PackageLocalComplexity,
    #[serde(default)]
    pub concept_seeds: Vec<PackageLocalConceptSeed>,
    #[serde(default)]
    pub concept_participation: Vec<PackageLocalConceptParticipation>,
    #[serde(default)]
    pub declarations: Vec<PackageLocalDeclaration>,
}

#[derive(Debug, Clone, Copy)]
struct SymbolResolution<'r> {
    declaration_module: &'r str,
    symbol_id: &'r str,
}

#[derive(Debug, Clone, Copy)]
struct NamedForward<'r> {
    target: &'r str,
    name: &'r str,
}

struct SymbolResolver<'r> {
    declared: FxHashMap<&'r str, FxHashMap<&'r str, SymbolResolution<'r>>>,
    named_re_exports: FxHashMap<&'r str, FxHashMap<&'r str, NamedForward<'r>>>,
    star_re_exports: FxHashMap<&'r str, Vec<&'r str>>,
    memo: FxHashMap<(&'r str, &'r str), Option<SymbolResolution<'r>>>,
}

impl<'r> SymbolResolver<'r> {
    fn new(report: &'r PackageLocalReport, prefix: &str) -> Self {
        let mut declared: FxHashMap<&'r str, FxHashMap<&'r str, SymbolResolution<'r>>> =
            FxHashMap::default();
        let mut by_id: FxHashMap<&'r str, SymbolResolution<'r>> = FxHashMap::default();

        for symbol in &report.symbols {
            let module = strip_package_prefix(&symbol.declaration_file, prefix);
            let resolution = SymbolResolution {
                declaration_module: module,
                symbol_id: symbol.id.as_str(),
            };
            declared
                .entry(module)
                .or_default()
                .entry(symbol.name.as_str())
                .or_insert(resolution);
            by_id.entry(symbol.id.as_str()).or_insert(resolution);
        }

        for entry in &report.default_exports {
            let Some(symbol_id) = entry.symbol_id.as_deref() else {
                continue;
            };
            let Some(&resolution) = by_id.get(symbol_id) else {
                continue;
            };
            let module = strip_package_prefix(&entry.module, prefix);
            declared
                .entry(module)
                .or_default()
                .entry("default")
                .or_insert(resolution);
        }

        let mut named_re_exports: FxHashMap<&'r str, FxHashMap<&'r str, NamedForward<'r>>> =
            FxHashMap::default();
        let mut star_re_exports: FxHashMap<&'r str, Vec<&'r str>> = FxHashMap::default();

        for site in &report.imports {
            if site.scope != PackageLocalImportScope::Internal {
                continue;
            }
            let Some(target_raw) = site.target_module.as_deref() else {
                continue;
            };
            let module = strip_package_prefix(&site.source_module, prefix);
            let target = strip_package_prefix(target_raw, prefix);
            if site.kind == PackageLocalImportKind::StarReExport {
                star_re_exports.entry(module).or_default().push(target);
            } else if matches!(
                site.kind,
                PackageLocalImportKind::ReExport
                    | PackageLocalImportKind::Named
                    | PackageLocalImportKind::Type
            ) && let (Some(local_name), Some(imported_name)) =
                (site.local_name.as_deref(), site.imported_name.as_deref())
            {
                named_re_exports
                    .entry(module)
                    .or_default()
                    .entry(local_name)
                    .or_insert(NamedForward {
                        target,
                        name: imported_name,
                    });
            }
        }

        Self {
            declared,
            named_re_exports,
            star_re_exports,
            memo: FxHashMap::default(),
        }
    }

    fn resolve(&mut self, module: &'r str, name: &'r str) -> Option<SymbolResolution<'r>> {
        let mut visited = FxHashSet::default();
        self.walk(module, name, &mut visited)
    }

    fn walk(
        &mut self,
        module: &'r str,
        name: &'r str,
        visited: &mut FxHashSet<(&'r str, &'r str)>,
    ) -> Option<SymbolResolution<'r>> {
        let key = (module, name);
        if let Some(&cached) = self.memo.get(&key) {
            return cached;
        }
        if !visited.insert(key) {
            return None;
        }
        let mut found = self
            .declared
            .get(module)
            .and_then(|names| names.get(name))
            .copied();

        if found.is_none()
            && let Some(forward) = self
                .named_re_exports
                .get(module)
                .and_then(|forwards| forwards.get(name))
                .copied()
        {
            found = self.walk(forward.target, forward.name, visited);
        }

        if found.is_none() {
            let len = self.star_re_exports.get(module).map_or(0, Vec::len);
            for idx in 0..len {
                let Some(target) = self
                    .star_re_exports
                    .get(module)
                    .and_then(|targets| targets.get(idx))
                    .copied()
                else {
                    break;
                };
                found = self.walk(target, name, visited);
                if found.is_some() {
                    break;
                }
            }
        }

        self.memo.insert(key, found);
        found
    }
}

struct EdgeAccumulator<'r> {
    source: &'r str,
    target: &'r str,
    import_sites: usize,
    re_export_sites: usize,
    type_only_sites: usize,
    value_sites: usize,
    namespace_sites: usize,
    side_effect_sites: usize,
    binding_occurrences: usize,
    symbols: FxHashMap<String, InternalEdgeSymbol>,
}

impl<'r> EdgeAccumulator<'r> {
    fn new(source: &'r str, target: &'r str) -> Self {
        Self {
            source,
            target,
            import_sites: 0,
            re_export_sites: 0,
            type_only_sites: 0,
            value_sites: 0,
            namespace_sites: 0,
            side_effect_sites: 0,
            binding_occurrences: 0,
            symbols: FxHashMap::default(),
        }
    }

    fn symbol_entry<'a>(
        &'a mut self,
        name: &'r str,
        resolver: &mut SymbolResolver<'r>,
    ) -> &'a mut InternalEdgeSymbol {
        let target = self.target;
        self.symbols.entry(name.to_owned()).or_insert_with(|| {
            let resolved = resolver.resolve(target, name);
            let declaration_module = resolved.map(|r| r.declaration_module.to_owned());
            let symbol_id = resolved.map(|r| r.symbol_id.to_owned());
            let mediated = resolved.is_some_and(|r| r.declaration_module != target);
            InternalEdgeSymbol {
                binding_occurrences: 0,
                declaration_module,
                import_sites: 0,
                mediated,
                name: name.to_owned(),
                namespace_sites: 0,
                re_export_sites: 0,
                symbol_id,
                type_only_sites: 0,
            }
        })
    }
}

pub(super) struct ResolvedEdges {
    pub(super) edges: Vec<InternalModuleEdge>,
    pub(super) self_imports: Vec<String>,
    pub(super) external_specifiers: FxHashMap<String, FxHashSet<String>>,
}

pub(super) fn build_module_edges(
    report: &PackageLocalReport,
    prefix: &str,
    kind_of: &FxHashMap<String, FileKind>,
    technical_roots: &[String],
) -> ResolvedEdges {
    let mut resolver = SymbolResolver::new(report, prefix);
    let mut accumulators: FxHashMap<(&str, &str), EdgeAccumulator<'_>> = FxHashMap::default();
    let mut self_imports: FxHashSet<String> = FxHashSet::default();
    let mut external_specifiers: FxHashMap<String, FxHashSet<String>> = FxHashMap::default();

    for site in &report.imports {
        let source = strip_package_prefix(&site.source_module, prefix);
        if !kind_of.contains_key(source) {
            continue;
        }
        if site.scope == PackageLocalImportScope::External || site.target_module.is_none() {
            external_specifiers
                .entry(source.to_owned())
                .or_default()
                .insert(site.specifier.clone());
            continue;
        }
        let Some(target_raw) = site.target_module.as_deref() else {
            continue;
        };
        let target = strip_package_prefix(target_raw, prefix);
        if !kind_of.contains_key(target) {
            continue;
        }
        if source == target {
            self_imports.insert(source.to_owned());
            continue;
        }

        let acc = accumulators
            .entry((source, target))
            .or_insert_with(|| EdgeAccumulator::new(source, target));
        acc.import_sites += 1;
        if matches!(
            site.kind,
            PackageLocalImportKind::ReExport | PackageLocalImportKind::StarReExport
        ) {
            acc.re_export_sites += 1;
        }
        if site.type_only {
            acc.type_only_sites += 1;
        } else {
            acc.value_sites += 1;
        }
        if site.kind == PackageLocalImportKind::Namespace {
            acc.namespace_sites += 1;
        }
        if site.kind == PackageLocalImportKind::SideEffect {
            acc.side_effect_sites += 1;
        }
        acc.binding_occurrences += site.binding_occurrences.unwrap_or(0);

        if site.kind == PackageLocalImportKind::Namespace {
            if let Some(members) = &site.members {
                for member in members {
                    let sym = acc.symbol_entry(member.name.as_str(), &mut resolver);
                    sym.namespace_sites += 1;
                    if site.type_only {
                        sym.type_only_sites += 1;
                    }
                    sym.binding_occurrences += member.occurrences;
                }
            }
            continue;
        }
        if let Some(imported_name) = site.imported_name.as_deref() {
            let sym = acc.symbol_entry(imported_name, &mut resolver);
            sym.import_sites += 1;
            if site.kind == PackageLocalImportKind::ReExport {
                sym.re_export_sites += 1;
            }
            if site.type_only {
                sym.type_only_sites += 1;
            }
            sym.binding_occurrences += site.binding_occurrences.unwrap_or(0);
        }
    }

    let is_primary = |module: &str| kind_of.get(module) == Some(&FileKind::Source);

    let mut edges: Vec<InternalModuleEdge> = accumulators
        .into_values()
        .map(|acc| {
            let source_dir = directory_of(acc.source);
            let target_dir = directory_of(acc.target);
            let locality = if source_dir == target_dir {
                InternalEdgeLocality::SameDirectory
            } else if path_region_of(source_dir, technical_roots)
                == path_region_of(target_dir, technical_roots)
            {
                InternalEdgeLocality::SameRegion
            } else {
                InternalEdgeLocality::CrossRegion
            };
            let mut symbols: Vec<InternalEdgeSymbol> = acc.symbols.into_values().collect();
            symbols.sort_by(|a, b| js_locale_compare(&a.name, &b.name));
            let primary = is_primary(acc.source) && is_primary(acc.target);
            InternalModuleEdge {
                binding_occurrences: acc.binding_occurrences,
                distance: directory_distance(source_dir, target_dir),
                import_sites: acc.import_sites,
                locality,
                namespace_sites: acc.namespace_sites,
                primary,
                re_export_sites: acc.re_export_sites,
                side_effect_sites: acc.side_effect_sites,
                source: acc.source.to_owned(),
                symbols,
                target: acc.target.to_owned(),
                type_only_sites: acc.type_only_sites,
                value_sites: acc.value_sites,
            }
        })
        .collect();
    edges.sort_by(|a, b| {
        js_locale_compare(&a.source, &b.source)
            .then_with(|| js_locale_compare(&a.target, &b.target))
    });

    let mut self_imports_sorted: Vec<String> = self_imports.into_iter().collect();
    self_imports_sorted.sort();

    ResolvedEdges {
        edges,
        self_imports: self_imports_sorted,
        external_specifiers,
    }
}
