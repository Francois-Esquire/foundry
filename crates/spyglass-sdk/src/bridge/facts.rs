use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::FxHashMap;

use spyglass_core::discovery::{ModuleRole, ModuleRoleKind, classify_file};
use spyglass_core::internals::composition::ImportUses;
use spyglass_core::internals::topology::{
    ConceptRelationshipKind as TopologyRelationshipKind, ConceptSeedKind as TopologySeedKind,
    PackageLocalAliasShape, PackageLocalCallee, PackageLocalComplexity,
    PackageLocalConceptParticipation, PackageLocalConceptSeed, PackageLocalDeclaration,
    PackageLocalDeclarationConcept, PackageLocalDefaultExport, PackageLocalFunction,
    PackageLocalFunctionMetrics, PackageLocalIdentity, PackageLocalImport, PackageLocalImportKind,
    PackageLocalImportScope, PackageLocalInitializer, PackageLocalMembers,
    PackageLocalNamespaceMember, PackageLocalReport, PackageLocalSourceFile, PackageLocalSymbol,
    SymbolKind as TopologySymbolKind,
};
use spyglass_ts::types::PackageLocalFacts;

use crate::discovery::DiscoveredPackage;

#[must_use]
pub fn to_package_local_report(
    pkg: &DiscoveredPackage,
    facts: &PackageLocalFacts,
    source_files: &[String],
) -> PackageLocalReport {
    let mut all_source_paths: BTreeSet<String> = source_files.iter().cloned().collect();
    for path in facts.module_roles.keys() {
        all_source_paths.insert(path.clone());
    }
    for sym in &facts.symbols {
        all_source_paths.insert(sym.declaration_file.clone());
    }
    for imp in &facts.imports {
        all_source_paths.insert(imp.source_module.clone());
    }

    let sources: Vec<PackageLocalSourceFile> = all_source_paths
        .into_iter()
        .map(|path| PackageLocalSourceFile {
            kind: classify_file(&path),
            path,
        })
        .collect();

    let symbols: Vec<PackageLocalSymbol> = facts
        .symbols
        .iter()
        .map(|sym| PackageLocalSymbol {
            declaration_file: sym.declaration_file.clone(),
            exported: sym.exported,
            id: sym.id.clone(),
            kind: TopologySymbolKind::parse(&sym.kind).unwrap_or(TopologySymbolKind::Other),
            name: sym.name.clone(),
            package_public: sym.package_public,
            start_line: sym.start_line,
        })
        .collect();

    let imports: Vec<PackageLocalImport> = facts
        .imports
        .iter()
        .map(|imp| PackageLocalImport {
            binding_occurrences: imp.binding_occurrences,
            imported_name: imp.imported_name.clone(),
            kind: parse_import_kind(&imp.kind),
            local_name: imp.local_name.clone(),
            members: imp.members.as_ref().map(|members| {
                members
                    .iter()
                    .map(|m| PackageLocalNamespaceMember {
                        name: m.name.clone(),
                        occurrences: m.occurrences,
                    })
                    .collect()
            }),
            scope: parse_import_scope(&imp.scope),
            source_module: imp.source_module.clone(),
            specifier: imp.specifier.clone(),
            target_module: imp.target_module.clone(),
            type_only: imp.type_only,
            uses: imp.uses.as_ref().map(|u| ImportUses {
                argument: u.argument,
                called: u.called,
                collected: u.collected,
                constructed: u.constructed,
                rendered: u.rendered,
            }),
        })
        .collect();

    let default_exports: Vec<PackageLocalDefaultExport> = facts
        .default_exports
        .iter()
        .map(|d| PackageLocalDefaultExport {
            module: d.module.clone(),
            symbol_id: d.symbol_id.clone(),
        })
        .collect();

    let module_roles: BTreeMap<String, ModuleRole> = facts
        .module_roles
        .iter()
        .map(|(path, role)| {
            let kind = parse_module_role_kind(&role.kind);
            (
                path.clone(),
                ModuleRole {
                    entrypoint: role.entrypoint,
                    kind,
                    own_declarations: role.own_declarations,
                    re_exports: role.re_exports,
                },
            )
        })
        .collect();

    let local_complexity = PackageLocalComplexity {
        functions: facts
            .functions
            .iter()
            .map(|f| PackageLocalFunction {
                file: f.file.clone(),
                owner_symbol_id: f.owner_symbol_id.clone(),
                metrics: PackageLocalFunctionMetrics {
                    statements: f.metrics.statements,
                },
            })
            .collect(),
    };

    let concept_seeds: Vec<PackageLocalConceptSeed> = facts
        .symbols
        .iter()
        .filter_map(|sym| {
            parse_topology_seed_kind(&sym.kind).map(|kind| PackageLocalConceptSeed {
                file: sym.declaration_file.clone(),
                id: sym.id.clone(),
                kind,
                name: sym.name.clone(),
            })
        })
        .collect();

    type ParticipationAcc = (BTreeMap<TopologyRelationshipKind, usize>, BTreeSet<String>);
    type DeclConceptCounts = BTreeMap<String, BTreeMap<TopologyRelationshipKind, usize>>;
    let mut part_by_key: BTreeMap<(String, String), ParticipationAcc> = BTreeMap::new();
    let mut concepts_by_decl: FxHashMap<String, DeclConceptCounts> = FxHashMap::default();

    for ev in &facts.concept_evidence {
        let Some(rel_kind) = TopologyRelationshipKind::parse(&ev.kind) else {
            continue;
        };
        let entry = part_by_key
            .entry((ev.target_id.clone(), ev.file.clone()))
            .or_default();
        *entry.0.entry(rel_kind).or_insert(0) += 1;
        if let Some(src) = &ev.source {
            entry.1.insert(src.symbol_id.clone());
            *concepts_by_decl
                .entry(src.symbol_id.clone())
                .or_default()
                .entry(ev.target_id.clone())
                .or_default()
                .entry(rel_kind)
                .or_insert(0) += 1;
        }
    }

    let concept_participation: Vec<PackageLocalConceptParticipation> = part_by_key
        .into_iter()
        .map(
            |((concept_id, module), (relationships, syms))| PackageLocalConceptParticipation {
                concept_id,
                module,
                relationships,
                symbols: syms.into_iter().collect(),
            },
        )
        .collect();

    let declarations: Vec<PackageLocalDeclaration> = facts
        .declarations
        .iter()
        .map(|decl| {
            let concepts: Vec<PackageLocalDeclarationConcept> = concepts_by_decl
                .remove(&decl.symbol_id)
                .map(|by_concept| {
                    by_concept
                        .into_iter()
                        .map(
                            |(concept_id, relationships)| PackageLocalDeclarationConcept {
                                concept_id,
                                relationships,
                            },
                        )
                        .collect()
                })
                .unwrap_or_default();
            PackageLocalDeclaration {
                r#abstract: decl.r#abstract,
                alias_shape: decl.alias_shape.as_deref().and_then(parse_alias_shape),
                annotation: decl.annotation.clone(),
                as_const: decl.as_const,
                callee: decl.callee.as_ref().map(|c| PackageLocalCallee {
                    name: c.name.clone(),
                    specifier: c.specifier.clone(),
                    symbol_id: c.symbol_id.clone(),
                }),
                concepts,
                initializer: decl
                    .initializer
                    .as_deref()
                    .and_then(PackageLocalInitializer::parse),
                jsx: decl.jsx,
                members: decl.members.as_ref().map(|m| PackageLocalMembers {
                    methods: m.methods,
                    properties: m.properties,
                }),
                symbol_id: decl.symbol_id.clone(),
                type_queries: decl.type_queries.clone(),
            }
        })
        .collect();

    PackageLocalReport {
        package: PackageLocalIdentity {
            name: pkg.name.clone(),
            path: pkg.path.clone(),
        },
        sources,
        symbols,
        imports,
        default_exports,
        module_roles,
        local_complexity,
        concept_seeds,
        concept_participation,
        declarations,
    }
}

pub(crate) fn parse_module_role_kind(kind: &str) -> ModuleRoleKind {
    if kind == "aggregator" {
        ModuleRoleKind::Aggregator
    } else {
        ModuleRoleKind::Internal
    }
}

fn parse_topology_seed_kind(kind: &str) -> Option<TopologySeedKind> {
    match kind {
        "interface" => Some(TopologySeedKind::Interface),
        "class" => Some(TopologySeedKind::Class),
        "type" => Some(TopologySeedKind::Type),
        "enum" => Some(TopologySeedKind::Enum),
        "namespace" => Some(TopologySeedKind::Namespace),
        _ => None,
    }
}

fn parse_import_kind(kind: &str) -> PackageLocalImportKind {
    match kind {
        "named" => PackageLocalImportKind::Named,
        "type" => PackageLocalImportKind::Type,
        "default" => PackageLocalImportKind::Default,
        "namespace" => PackageLocalImportKind::Namespace,
        "side-effect" => PackageLocalImportKind::SideEffect,
        "re-export" => PackageLocalImportKind::ReExport,
        "star-re-export" => PackageLocalImportKind::StarReExport,
        _ => PackageLocalImportKind::Named,
    }
}

fn parse_import_scope(scope: &str) -> PackageLocalImportScope {
    match scope {
        "internal" => PackageLocalImportScope::Internal,
        _ => PackageLocalImportScope::External,
    }
}

fn parse_alias_shape(shape: &str) -> Option<PackageLocalAliasShape> {
    match shape {
        "scalar" => Some(PackageLocalAliasShape::Scalar),
        "brand" => Some(PackageLocalAliasShape::Brand),
        "literal-union" => Some(PackageLocalAliasShape::LiteralUnion),
        "object" => Some(PackageLocalAliasShape::Object),
        "reference" => Some(PackageLocalAliasShape::Reference),
        "other" => Some(PackageLocalAliasShape::Other),
        _ => None,
    }
}
