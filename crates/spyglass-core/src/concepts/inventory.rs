use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::ordering::js_locale_compare;

use super::distribution::{ConceptDistributionAnalysis, ConceptDistributionSummary};

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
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

impl SymbolKind {
    #[must_use]
    pub fn from_str_lossy(value: &str) -> Self {
        Self::parse(value).unwrap_or(Self::Other)
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum ConceptSeedKind {
        Interface = "interface",
        Class = "class",
        Type = "type",
        Enum = "enum",
        Namespace = "namespace",
    }
}

impl ConceptSeedKind {
    #[must_use]
    pub const fn from_symbol_kind(kind: SymbolKind) -> Option<Self> {
        match kind {
            SymbolKind::Interface => Some(Self::Interface),
            SymbolKind::Class => Some(Self::Class),
            SymbolKind::Type => Some(Self::Type),
            SymbolKind::Enum => Some(Self::Enum),
            SymbolKind::Namespace => Some(Self::Namespace),
            SymbolKind::Function | SymbolKind::Variable | SymbolKind::Other => None,
        }
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum ConceptRelationshipKind {
        Implements = "implements",
        Extends = "extends",
        Alias = "alias",
        TypeReference = "type-reference",
        ParameterType = "parameter-type",
        ReturnType = "return-type",
        PropertyType = "property-type",
        Constructs = "constructs",
    }
}

impl ConceptRelationshipKind {
    #[must_use]
    pub const fn representation(self) -> ConceptRepresentationRelationship {
        match self {
            Self::Implements => ConceptRepresentationRelationship::Implementation,
            Self::Extends => ConceptRepresentationRelationship::Extension,
            Self::Alias => ConceptRepresentationRelationship::Alias,
            Self::ReturnType => ConceptRepresentationRelationship::Factory,
            Self::ParameterType | Self::PropertyType | Self::TypeReference => {
                ConceptRepresentationRelationship::TypeUser
            }
            Self::Constructs => ConceptRepresentationRelationship::Other,
        }
    }
}

crate::wire_enum! {

    pub enum ConceptEvidenceKind {
        Declaration = "declaration",
        Implements = "implements",
        Extends = "extends",
        Alias = "alias",
        TypeReference = "type-reference",
        ParameterType = "parameter-type",
        ReturnType = "return-type",
        PropertyType = "property-type",
        Constructs = "constructs",
    }
}

impl ConceptEvidenceKind {
    #[must_use]
    pub const fn as_relationship(self) -> Option<ConceptRelationshipKind> {
        match self {
            Self::Declaration => None,
            Self::Implements => Some(ConceptRelationshipKind::Implements),
            Self::Extends => Some(ConceptRelationshipKind::Extends),
            Self::Alias => Some(ConceptRelationshipKind::Alias),
            Self::TypeReference => Some(ConceptRelationshipKind::TypeReference),
            Self::ParameterType => Some(ConceptRelationshipKind::ParameterType),
            Self::ReturnType => Some(ConceptRelationshipKind::ReturnType),
            Self::PropertyType => Some(ConceptRelationshipKind::PropertyType),
            Self::Constructs => Some(ConceptRelationshipKind::Constructs),
        }
    }
}

impl From<ConceptRelationshipKind> for ConceptEvidenceKind {
    fn from(kind: ConceptRelationshipKind) -> Self {
        match kind {
            ConceptRelationshipKind::Implements => Self::Implements,
            ConceptRelationshipKind::Extends => Self::Extends,
            ConceptRelationshipKind::Alias => Self::Alias,
            ConceptRelationshipKind::TypeReference => Self::TypeReference,
            ConceptRelationshipKind::ParameterType => Self::ParameterType,
            ConceptRelationshipKind::ReturnType => Self::ReturnType,
            ConceptRelationshipKind::PropertyType => Self::PropertyType,
            ConceptRelationshipKind::Constructs => Self::Constructs,
        }
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum ConceptRepresentationRelationship {
        Implementation = "implementation",
        Extension = "extension",
        Alias = "alias",
        Factory = "factory",
        TypeUser = "type-user",
        Other = "other",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptInventoryPolicy {
    pub seed_kinds: Vec<ConceptSeedKind>,
}

impl Default for ConceptInventoryPolicy {
    fn default() -> Self {
        Self {
            seed_kinds: vec![
                ConceptSeedKind::Interface,
                ConceptSeedKind::Class,
                ConceptSeedKind::Type,
                ConceptSeedKind::Enum,
            ],
        }
    }
}

impl ConceptInventoryPolicy {
    #[must_use]
    pub fn from_seed_kind_names(names: &[String]) -> Self {
        let seed_kinds = names
            .iter()
            .filter_map(|name| ConceptSeedKind::parse(name))
            .collect();
        Self { seed_kinds }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptSeedDeclaration {
    pub file: String,
    pub package: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptSeedSurface {
    pub module_exported: bool,
    pub package_public: bool,
    pub externally_used: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptSeed {
    pub declaration: ConceptSeedDeclaration,
    pub id: String,
    pub kind: ConceptSeedKind,
    pub name: String,
    pub surface: ConceptSeedSurface,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEvidenceSource {
    pub symbol_id: String,
    pub name: String,
    pub kind: SymbolKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEvidence {
    pub file: String,
    pub kind: ConceptEvidenceKind,
    pub line: usize,
    pub package: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<ConceptEvidenceSource>,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptRepresentation {
    pub file: String,
    pub kind: SymbolKind,
    pub name: String,
    pub occurrences: usize,
    pub package: String,
    pub relationship: ConceptRepresentationRelationship,
    pub symbol_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistribution {
    pub module_count: usize,
    pub modules: Vec<String>,
    pub package_count: usize,
    pub package_public_representations: usize,
    pub packages: Vec<String>,
    pub references: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct ConceptRelationshipCounts {
    pub implements: usize,
    pub extends: usize,
    pub alias: usize,
    pub type_reference: usize,
    pub parameter_type: usize,
    pub return_type: usize,
    pub property_type: usize,
    pub constructs: usize,
}

impl ConceptRelationshipCounts {
    pub fn increment(&mut self, kind: ConceptRelationshipKind) {
        match kind {
            ConceptRelationshipKind::Implements => self.implements += 1,
            ConceptRelationshipKind::Extends => self.extends += 1,
            ConceptRelationshipKind::Alias => self.alias += 1,
            ConceptRelationshipKind::TypeReference => self.type_reference += 1,
            ConceptRelationshipKind::ParameterType => self.parameter_type += 1,
            ConceptRelationshipKind::ReturnType => self.return_type += 1,
            ConceptRelationshipKind::PropertyType => self.property_type += 1,
            ConceptRelationshipKind::Constructs => self.constructs += 1,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptFamily {
    pub distribution: ConceptDistribution,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distribution_analysis: Option<ConceptDistributionAnalysis>,
    pub evidence: Vec<ConceptEvidence>,
    pub relationships: ConceptRelationshipCounts,
    pub representations: Vec<ConceptRepresentation>,
    pub seed: ConceptSeed,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptInventorySummary {
    pub aliases: usize,
    pub cross_package_families: usize,
    pub distributed_families: usize,
    pub families: usize,
    pub implementations: usize,
    pub seeds: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptInventoryReport {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub distribution: Option<ConceptDistributionSummary>,
    pub families: Vec<ConceptFamily>,
    pub summary: ConceptInventorySummary,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConceptSymbolInput {
    pub id: String,
    pub name: String,
    pub kind: SymbolKind,
    pub declaration_file: String,
    pub declaration_package: String,
    pub start_line: usize,
    pub exported: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConceptSurfaceInput {
    pub id: String,
    pub exported: bool,
    pub package_public: bool,
    pub external_references: usize,
    pub external_import_sites: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConceptEvidenceInput {
    pub file: String,
    pub package: String,
    pub kind: ConceptRelationshipKind,
    pub line: usize,
    pub source: Option<ConceptEvidenceSource>,
    pub target_id: String,
}

#[must_use]
pub fn build_concept_inventory(
    target: &str,
    symbols: &[ConceptSymbolInput],
    surface: &[ConceptSurfaceInput],
    evidence_facts: &[ConceptEvidenceInput],
    policy: &ConceptInventoryPolicy,
) -> ConceptInventoryReport {
    let surface_by_id: FxHashMap<&str, &ConceptSurfaceInput> = surface
        .iter()
        .map(|entry| (entry.id.as_str(), entry))
        .collect();

    let mut seeds: Vec<(ConceptSeed, Vec<ConceptEvidence>)> = Vec::new();
    let mut seed_index_by_id: FxHashMap<String, usize> = FxHashMap::default();

    for symbol in symbols {
        let Some(seed_kind) = ConceptSeedKind::from_symbol_kind(symbol.kind) else {
            continue;
        };
        if !policy.seed_kinds.contains(&seed_kind) {
            continue;
        }
        if seed_index_by_id.contains_key(&symbol.id) {
            continue;
        }
        let surface_entry = surface_by_id.get(symbol.id.as_str()).copied();
        let seed = ConceptSeed {
            declaration: ConceptSeedDeclaration {
                file: symbol.declaration_file.clone(),
                package: symbol.declaration_package.clone(),
            },
            id: symbol.id.clone(),
            kind: seed_kind,
            name: symbol.name.clone(),
            surface: ConceptSeedSurface {
                externally_used: surface_entry
                    .is_some_and(|s| s.external_references + s.external_import_sites > 0),
                module_exported: surface_entry.map_or(symbol.exported, |s| s.exported),
                package_public: surface_entry.is_some_and(|s| s.package_public),
            },
        };
        let initial_evidence = vec![ConceptEvidence {
            file: symbol.declaration_file.clone(),
            kind: ConceptEvidenceKind::Declaration,
            line: symbol.start_line,
            package: symbol.declaration_package.clone(),
            source: None,
            target: seed.id.clone(),
        }];
        let idx = seeds.len();
        seed_index_by_id.insert(seed.id.clone(), idx);
        seeds.push((seed, initial_evidence));
    }

    for item in evidence_facts {
        let Some(&idx) = seed_index_by_id.get(&item.target_id) else {
            continue;
        };
        seeds[idx].1.push(ConceptEvidence {
            file: item.file.clone(),
            kind: ConceptEvidenceKind::from(item.kind),
            line: item.line,
            package: item.package.clone(),
            source: item.source.clone(),
            target: item.target_id.clone(),
        });
    }

    let mut families: Vec<ConceptFamily> = seeds
        .into_iter()
        .map(|(seed, evidence)| build_family(seed, evidence, &surface_by_id))
        .collect();

    families.sort_by(|a, b| {
        b.distribution
            .package_count
            .cmp(&a.distribution.package_count)
            .then_with(|| {
                b.distribution
                    .module_count
                    .cmp(&a.distribution.module_count)
            })
            .then_with(|| b.distribution.references.cmp(&a.distribution.references))
            .then_with(|| js_locale_compare(&a.seed.name, &b.seed.name))
            .then_with(|| js_locale_compare(&a.seed.id, &b.seed.id))
    });

    let summary = ConceptInventorySummary {
        aliases: families.iter().map(|f| f.relationships.alias).sum(),
        cross_package_families: families
            .iter()
            .filter(|f| f.distribution.package_count > 1)
            .count(),
        distributed_families: families
            .iter()
            .filter(|f| f.distribution.module_count > 1)
            .count(),
        families: families.len(),
        implementations: families.iter().map(|f| f.relationships.implements).sum(),
        seeds: families.len(),
    };

    ConceptInventoryReport {
        distribution: None,
        families,
        summary,
        target: target.to_string(),
    }
}

fn build_family(
    seed: ConceptSeed,
    mut evidence: Vec<ConceptEvidence>,
    surface_by_id: &FxHashMap<&str, &ConceptSurfaceInput>,
) -> ConceptFamily {
    evidence.sort_by(|a, b| {
        js_locale_compare(&a.file, &b.file)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| js_locale_compare(a.kind.as_str(), b.kind.as_str()))
    });

    let mut relationships = ConceptRelationshipCounts::default();
    let mut representations: BTreeMap<
        (String, ConceptRepresentationRelationship),
        ConceptRepresentation,
    > = BTreeMap::new();
    let mut packages: BTreeSet<String> = BTreeSet::new();
    let mut modules: BTreeSet<String> = BTreeSet::new();
    let mut references = 0usize;

    for item in &evidence {
        packages.insert(item.package.clone());
        modules.insert(item.file.clone());
        let Some(rel_kind) = item.kind.as_relationship() else {
            continue;
        };
        references += 1;
        relationships.increment(rel_kind);
        let Some(source) = &item.source else {
            continue;
        };
        let relationship = rel_kind.representation();
        let key = (source.symbol_id.clone(), relationship);
        if let Some(existing) = representations.get_mut(&key) {
            existing.occurrences += 1;
        } else {
            representations.insert(
                key,
                ConceptRepresentation {
                    file: item.file.clone(),
                    kind: source.kind,
                    name: source.name.clone(),
                    occurrences: 1,
                    package: item.package.clone(),
                    relationship,
                    symbol_id: source.symbol_id.clone(),
                },
            );
        }
    }

    let mut sorted_representations: Vec<ConceptRepresentation> =
        representations.into_values().collect();
    sorted_representations.sort_by(|a, b| {
        a.relationship
            .cmp(&b.relationship)
            .then_with(|| js_locale_compare(&a.package, &b.package))
            .then_with(|| js_locale_compare(&a.name, &b.name))
            .then_with(|| js_locale_compare(&a.symbol_id, &b.symbol_id))
    });

    let package_public_representations = sorted_representations
        .iter()
        .filter(|rep| {
            surface_by_id
                .get(rep.symbol_id.as_str())
                .is_some_and(|s| s.package_public)
        })
        .count();

    let distribution = ConceptDistribution {
        module_count: modules.len(),
        modules: modules.into_iter().collect(),
        package_count: packages.len(),
        package_public_representations,
        packages: packages.into_iter().collect(),
        references,
    };

    ConceptFamily {
        distribution,
        distribution_analysis: None,
        evidence,
        relationships,
        representations: sorted_representations,
        seed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builds_families_counts_representations_and_sorts_deterministically() {
        let symbols = vec![
            ConceptSymbolInput {
                id: "packages/core/src/store.ts#Store".into(),
                name: "Store".into(),
                kind: SymbolKind::Interface,
                declaration_file: "packages/core/src/store.ts".into(),
                declaration_package: "@acme/core".into(),
                start_line: 3,
                exported: true,
            },
            ConceptSymbolInput {
                id: "packages/core/src/helper.ts#helperFn".into(),
                name: "helperFn".into(),
                kind: SymbolKind::Function,
                declaration_file: "packages/core/src/helper.ts".into(),
                declaration_package: "@acme/core".into(),
                start_line: 1,
                exported: true,
            },
            ConceptSymbolInput {
                id: "packages/core/src/id.ts#StoreId".into(),
                name: "StoreId".into(),
                kind: SymbolKind::Type,
                declaration_file: "packages/core/src/id.ts".into(),
                declaration_package: "@acme/core".into(),
                start_line: 1,
                exported: true,
            },
        ];

        let surface = vec![
            ConceptSurfaceInput {
                id: "packages/core/src/store.ts#Store".into(),
                exported: true,
                package_public: true,
                external_references: 4,
                external_import_sites: 2,
            },
            ConceptSurfaceInput {
                id: "packages/sqlite/src/sqlite-store.ts#SqliteStore".into(),
                exported: true,
                package_public: true,
                external_references: 1,
                external_import_sites: 1,
            },
        ];

        let evidence = vec![
            ConceptEvidenceInput {
                file: "packages/sqlite/src/sqlite-store.ts".into(),
                package: "@acme/sqlite".into(),
                kind: ConceptRelationshipKind::Implements,
                line: 10,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/sqlite/src/sqlite-store.ts#SqliteStore".into(),
                    name: "SqliteStore".into(),
                    kind: SymbolKind::Class,
                }),
                target_id: "packages/core/src/store.ts#Store".into(),
            },
            ConceptEvidenceInput {
                file: "packages/core/src/factory.ts".into(),
                package: "@acme/core".into(),
                kind: ConceptRelationshipKind::ReturnType,
                line: 5,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/core/src/factory.ts#createStore".into(),
                    name: "createStore".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/store.ts#Store".into(),
            },
            ConceptEvidenceInput {
                file: "packages/app/src/run.ts".into(),
                package: "@acme/app".into(),
                kind: ConceptRelationshipKind::ParameterType,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/app/src/run.ts#run".into(),
                    name: "run".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/store.ts#Store".into(),
            },
            ConceptEvidenceInput {
                file: "packages/app/src/run.ts".into(),
                package: "@acme/app".into(),
                kind: ConceptRelationshipKind::TypeReference,
                line: 8,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/app/src/run.ts#run".into(),
                    name: "run".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/store.ts#Store".into(),
            },
        ];

        let report = build_concept_inventory(
            "@acme/core",
            &symbols,
            &surface,
            &evidence,
            &ConceptInventoryPolicy::default(),
        );

        assert_eq!(report.summary.seeds, 2);
        assert_eq!(report.summary.families, 2);
        assert_eq!(report.summary.cross_package_families, 1);
        assert_eq!(report.summary.distributed_families, 1);
        assert_eq!(report.summary.implementations, 1);
        assert_eq!(report.families[0].seed.name, "Store");
        assert_eq!(report.families[0].distribution.package_count, 3);
        assert_eq!(report.families[0].distribution.module_count, 4);
        assert_eq!(report.families[0].distribution.references, 4);
        assert_eq!(
            report.families[0]
                .distribution
                .package_public_representations,
            1
        );
        assert_eq!(report.families[0].representations.len(), 3);
        assert_eq!(
            report.families[0].representations[0].relationship,
            ConceptRepresentationRelationship::Implementation
        );
        assert_eq!(
            report.families[0].representations[1].relationship,
            ConceptRepresentationRelationship::Factory
        );
        assert_eq!(
            report.families[0].representations[2].relationship,
            ConceptRepresentationRelationship::TypeUser
        );
        assert_eq!(report.families[0].representations[2].occurrences, 2);

        let json = serde_json::to_value(&report).expect("serialize inventory report");
        assert!(json["families"][0]["relationships"]["parameter-type"].is_number());
        assert_eq!(json["families"][0]["relationships"]["implements"], 1);
        assert!(json.get("distribution").is_none());
    }

    #[test]
    fn uses_js_locale_compare_for_family_evidence_and_representation_ordering() {
        let symbols = vec![
            ConceptSymbolInput {
                id: "packages/core/src/Button.ts#Banana".into(),
                name: "Banana".into(),
                kind: SymbolKind::Interface,
                declaration_file: "packages/core/src/Button.ts".into(),
                declaration_package: "@acme/core".into(),
                start_line: 1,
                exported: true,
            },
            ConceptSymbolInput {
                id: "packages/core/src/api.ts#apple".into(),
                name: "apple".into(),
                kind: SymbolKind::Interface,
                declaration_file: "packages/core/src/api.ts".into(),
                declaration_package: "@acme/core".into(),
                start_line: 1,
                exported: true,
            },
        ];

        let evidence = vec![
            ConceptEvidenceInput {
                file: "src/Button.ts".into(),
                package: "@acme/core".into(),
                kind: ConceptRelationshipKind::TypeReference,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "src/Button.ts#Beta".into(),
                    name: "Beta".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/api.ts#apple".into(),
            },
            ConceptEvidenceInput {
                file: "src/api.ts".into(),
                package: "@acme/core".into(),
                kind: ConceptRelationshipKind::TypeReference,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "src/api.ts#alpha".into(),
                    name: "alpha".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/api.ts#apple".into(),
            },
            ConceptEvidenceInput {
                file: "src/Button.ts".into(),
                package: "@acme/core".into(),
                kind: ConceptRelationshipKind::TypeReference,
                line: 3,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "src/Button.ts#Beta".into(),
                    name: "Beta".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/Button.ts#Banana".into(),
            },
            ConceptEvidenceInput {
                file: "src/api.ts".into(),
                package: "@acme/core".into(),
                kind: ConceptRelationshipKind::TypeReference,
                line: 3,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "src/api.ts#alpha".into(),
                    name: "alpha".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/Button.ts#Banana".into(),
            },
        ];

        let report = build_concept_inventory(
            "@acme/core",
            &symbols,
            &[],
            &evidence,
            &ConceptInventoryPolicy::default(),
        );

        let names: Vec<&str> = report
            .families
            .iter()
            .map(|f| f.seed.name.as_str())
            .collect();
        assert_eq!(names, vec!["apple", "Banana"]);

        let evidence_files: Vec<&str> = report.families[0]
            .evidence
            .iter()
            .filter(|e| e.kind != ConceptEvidenceKind::Declaration)
            .map(|e| e.file.as_str())
            .collect();
        assert_eq!(evidence_files, vec!["src/api.ts", "src/Button.ts"]);

        let rep_names: Vec<&str> = report.families[0]
            .representations
            .iter()
            .map(|r| r.name.as_str())
            .collect();
        assert_eq!(rep_names, vec!["alpha", "Beta"]);
    }

    #[test]
    fn keeps_companion_value_and_type_evidence_with_same_symbol_id() {
        let symbols = vec![ConceptSymbolInput {
            id: "packages/core/src/point.ts#Point".into(),
            name: "Point".into(),
            kind: SymbolKind::Interface,
            declaration_file: "packages/core/src/point.ts".into(),
            declaration_package: "@acme/core".into(),
            start_line: 1,
            exported: true,
        }];
        let evidence = vec![ConceptEvidenceInput {
            file: "packages/core/src/point.ts".into(),
            package: "@acme/core".into(),
            kind: ConceptRelationshipKind::ReturnType,
            line: 5,
            source: Some(ConceptEvidenceSource {
                symbol_id: "packages/core/src/point.ts#Point".into(),
                name: "Point".into(),
                kind: SymbolKind::Variable,
            }),
            target_id: "packages/core/src/point.ts#Point".into(),
        }];

        let report = build_concept_inventory(
            "@acme/core",
            &symbols,
            &[],
            &evidence,
            &ConceptInventoryPolicy::default(),
        );

        assert_eq!(report.families.len(), 1);
        let fam = &report.families[0];
        assert_eq!(fam.relationships.return_type, 1);
        assert_eq!(fam.representations.len(), 1);
        assert_eq!(
            fam.representations[0].relationship,
            ConceptRepresentationRelationship::Factory
        );
        assert_eq!(
            fam.representations[0].symbol_id,
            "packages/core/src/point.ts#Point"
        );
    }
}
