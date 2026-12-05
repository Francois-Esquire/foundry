use std::collections::{BTreeMap, BTreeSet};

use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

use crate::ordering::{js_locale_compare, share};

pub use crate::evolution::coupling::{CouplingContext, FileChangeCouplingPair, StaticPathRelation};

use super::index_pairs_by_file;
use super::inventory::{
    ConceptFamily, ConceptInventoryReport, ConceptRelationshipKind,
    ConceptRepresentationRelationship, ConceptSeedKind,
};

#[derive(Debug, Clone, Default, PartialEq)]
pub struct TemporalDistributionInput {
    pub churn_available: bool,
    pub churn_files: Vec<String>,
    pub hotspots_available: bool,
    pub hotspot_files: Vec<String>,
    pub change_coupling_available: bool,
    pub file_pairs: Vec<FileChangeCouplingPair>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistributionPolicy {
    pub reference_distributed_min_packages: usize,
    pub reference_distributed_max_primary_share: f64,
    pub representation_concentrated_min_representations: usize,
    pub representation_concentrated_min_primary_share: f64,
}

impl Default for ConceptDistributionPolicy {
    fn default() -> Self {
        Self {
            reference_distributed_min_packages: 3,
            reference_distributed_max_primary_share: 0.5,
            representation_concentrated_min_representations: 3,
            representation_concentrated_min_primary_share: 0.75,
        }
    }
}

crate::wire_enum! {

    #[derive(PartialOrd, Ord)]
    pub enum ConceptRepresentationKind {
        Seed = "seed",
        Implementation = "implementation",
        Extension = "extension",
        Alias = "alias",
        Factory = "factory",
        TypeUser = "type-user",
        Other = "other",
    }
}

impl From<ConceptRepresentationRelationship> for ConceptRepresentationKind {
    fn from(rel: ConceptRepresentationRelationship) -> Self {
        match rel {
            ConceptRepresentationRelationship::Implementation => Self::Implementation,
            ConceptRepresentationRelationship::Extension => Self::Extension,
            ConceptRepresentationRelationship::Alias => Self::Alias,
            ConceptRepresentationRelationship::Factory => Self::Factory,
            ConceptRepresentationRelationship::TypeUser => Self::TypeUser,
            ConceptRepresentationRelationship::Other => Self::Other,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageRepresentationEntry {
    pub package: String,
    pub representations: usize,
    pub kinds: Vec<ConceptRepresentationKind>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepresentationDistribution {
    pub implementation_modules: usize,
    pub implementation_packages: usize,
    pub module_count: usize,
    pub package_count: usize,
    pub packages: Vec<PackageRepresentationEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_package: Option<String>,
    pub primary_share: Option<f64>,
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleReferenceEntry {
    pub module: String,
    pub package: String,
    pub references: usize,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageReferenceEntry {
    pub package: String,
    pub references: usize,
    pub share: f64,
    pub modules: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceDistribution {
    pub by_module: Vec<ModuleReferenceEntry>,
    pub by_package: Vec<PackageReferenceEntry>,
    pub package_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_package: Option<String>,
    pub primary_share: Option<f64>,
    pub total: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipPackageCount {
    pub package: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipKindDistribution {
    pub relationship: ConceptRelationshipKind,
    pub total: usize,
    pub packages: Vec<RelationshipPackageCount>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationshipDistribution {
    pub by_kind: Vec<RelationshipKindDistribution>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryDistribution {
    pub module_count: usize,
    pub package_span: usize,
    pub reference_packages: Vec<String>,
    pub representation_packages: Vec<String>,
    pub seed_package: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptPackagePresence {
    pub implementations: usize,
    pub package: String,
    pub references: usize,
    pub relationship_kinds: Vec<ConceptRelationshipKind>,
    pub representations: usize,
    pub seed: bool,
}

crate::wire_enum! {
    pub enum ConceptDistributionShape {
        Local = "local",
        CrossPackage = "cross-package",
        ImplementationSplit = "implementation-split",
        ReferenceDistributed = "reference-distributed",
        RepresentationConcentrated = "representation-concentrated",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemporalMemberSide {
    pub file: String,
    pub representations: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemporalMemberCoupling {
    pub co_change_commits: usize,
    pub context: CouplingContext,
    pub jaccard: f64,
    pub left: TemporalMemberSide,
    pub left_conditional: f64,
    pub right: TemporalMemberSide,
    pub right_conditional: f64,
    pub static_path: StaticPathRelation,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TemporalConceptContext {
    pub hotspot_representations: Vec<String>,
    pub represented_files_with_churn: usize,
    pub strong_member_couplings: Vec<TemporalMemberCoupling>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistributionSeed {
    pub id: String,
    pub name: String,
    pub kind: ConceptSeedKind,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistributionAnalysis {
    pub boundaries: BoundaryDistribution,
    pub packages: Vec<ConceptPackagePresence>,
    pub references: ReferenceDistribution,
    pub relationships: RelationshipDistribution,
    pub representations: RepresentationDistribution,
    pub seed: ConceptDistributionSeed,
    pub shapes: Vec<ConceptDistributionShape>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temporal: Option<TemporalConceptContext>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistributionSummary {
    pub cross_package: usize,
    pub families: usize,
    pub implementation_split: usize,
    pub local: usize,
    pub reference_distributed: usize,
    pub representation_concentrated: usize,
    pub temporally_coupled: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptDistributionReport {
    pub families: Vec<ConceptDistributionAnalysis>,
    pub summary: ConceptDistributionSummary,
    pub target: String,
}

struct Member<'a> {
    file: &'a str,
    kinds: BTreeSet<ConceptRepresentationKind>,
    name: &'a str,
    package: &'a str,
}

struct TemporalIndex<'a> {
    churn_files: FxHashSet<&'a str>,
    hotspot_files: FxHashSet<&'a str>,
    pairs_by_file: FxHashMap<&'a str, Vec<&'a FileChangeCouplingPair>>,
}

fn index_temporal(input: &TemporalDistributionInput) -> Option<TemporalIndex<'_>> {
    if !(input.change_coupling_available && input.hotspots_available) {
        return None;
    }
    let pairs_by_file = index_pairs_by_file(&input.file_pairs);
    let churn_files = if input.churn_available {
        input.churn_files.iter().map(String::as_str).collect()
    } else {
        FxHashSet::default()
    };
    let hotspot_files = input.hotspot_files.iter().map(String::as_str).collect();
    Some(TemporalIndex {
        churn_files,
        hotspot_files,
        pairs_by_file,
    })
}

fn collect_members(family: &ConceptFamily) -> IndexMap<&str, Member<'_>> {
    let mut result: IndexMap<&str, Member<'_>> = IndexMap::new();
    let mut seed_kinds = BTreeSet::new();
    seed_kinds.insert(ConceptRepresentationKind::Seed);
    result.insert(
        family.seed.id.as_str(),
        Member {
            file: family.seed.declaration.file.as_str(),
            kinds: seed_kinds,
            name: family.seed.name.as_str(),
            package: family.seed.declaration.package.as_str(),
        },
    );
    for rep in &family.representations {
        let kind = ConceptRepresentationKind::from(rep.relationship);
        if let Some(existing) = result.get_mut(rep.symbol_id.as_str()) {
            existing.kinds.insert(kind);
        } else {
            let mut kinds = BTreeSet::new();
            kinds.insert(kind);
            result.insert(
                rep.symbol_id.as_str(),
                Member {
                    file: rep.file.as_str(),
                    kinds,
                    name: rep.name.as_str(),
                    package: rep.package.as_str(),
                },
            );
        }
    }
    result
}

fn distribute_representations(by_id: &IndexMap<&str, Member<'_>>) -> RepresentationDistribution {
    let mut per_package: BTreeMap<&str, (usize, BTreeSet<ConceptRepresentationKind>)> =
        BTreeMap::new();
    let mut modules: FxHashSet<&str> = FxHashSet::default();
    let mut implementation_packages: FxHashSet<&str> = FxHashSet::default();
    let mut implementation_modules: FxHashSet<&str> = FxHashSet::default();

    for member in by_id.values() {
        modules.insert(member.file);
        let entry = per_package
            .entry(member.package)
            .or_insert_with(|| (0, BTreeSet::new()));
        entry.0 += 1;
        for &kind in &member.kinds {
            entry.1.insert(kind);
        }
        if member
            .kinds
            .contains(&ConceptRepresentationKind::Implementation)
        {
            implementation_packages.insert(member.package);
            implementation_modules.insert(member.file);
        }
    }

    let mut packages: Vec<PackageRepresentationEntry> = per_package
        .into_iter()
        .map(|(name, (count, kinds))| PackageRepresentationEntry {
            kinds: ConceptRepresentationKind::ALL
                .iter()
                .copied()
                .filter(|k| kinds.contains(k))
                .collect(),
            package: name.to_string(),
            representations: count,
        })
        .collect();
    packages.sort_by(|a, b| {
        b.representations
            .cmp(&a.representations)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    let total = by_id.len();
    let primary = packages.first();
    RepresentationDistribution {
        implementation_modules: implementation_modules.len(),
        implementation_packages: implementation_packages.len(),
        module_count: modules.len(),
        package_count: packages.len(),
        primary_package: primary.map(|p| p.package.clone()),
        primary_share: primary.map(|p| share(p.representations, total)),
        packages,
        total,
    }
}

fn distribute_references(family: &ConceptFamily) -> ReferenceDistribution {
    let mut per_package: BTreeMap<&str, (usize, FxHashSet<&str>)> = BTreeMap::new();
    let mut per_module: BTreeMap<&str, (&str, usize)> = BTreeMap::new();
    let mut total = 0usize;

    for item in &family.evidence {
        if item.kind.as_relationship().is_none() {
            continue;
        }
        total += 1;
        let pkg_entry = per_package
            .entry(item.package.as_str())
            .or_insert_with(|| (0, FxHashSet::default()));
        pkg_entry.0 += 1;
        pkg_entry.1.insert(item.file.as_str());

        per_module
            .entry(item.file.as_str())
            .and_modify(|(_, count)| *count += 1)
            .or_insert((item.package.as_str(), 1));
    }

    let mut by_package: Vec<PackageReferenceEntry> = per_package
        .into_iter()
        .map(|(name, (refs, mods))| PackageReferenceEntry {
            modules: mods.len(),
            package: name.to_string(),
            references: refs,
            share: share(refs, total),
        })
        .collect();
    by_package.sort_by(|a, b| {
        b.references
            .cmp(&a.references)
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    let mut by_module: Vec<ModuleReferenceEntry> = per_module
        .into_iter()
        .map(|(name, (pkg, refs))| ModuleReferenceEntry {
            module: name.to_string(),
            package: pkg.to_string(),
            references: refs,
            share: share(refs, total),
        })
        .collect();
    by_module.sort_by(|a, b| {
        b.references
            .cmp(&a.references)
            .then_with(|| js_locale_compare(&a.module, &b.module))
    });

    let primary = by_package.first();
    ReferenceDistribution {
        package_count: by_package.len(),
        primary_package: primary.map(|p| p.package.clone()),
        primary_share: primary.map(|p| p.share),
        by_module,
        by_package,
        total,
    }
}

fn distribute_relationships(family: &ConceptFamily) -> RelationshipDistribution {
    let mut by_kind: BTreeMap<ConceptRelationshipKind, BTreeMap<&str, usize>> = BTreeMap::new();
    for item in &family.evidence {
        let Some(rel) = item.kind.as_relationship() else {
            continue;
        };
        *by_kind
            .entry(rel)
            .or_default()
            .entry(item.package.as_str())
            .or_insert(0) += 1;
    }

    let mut entries = Vec::new();
    for &relationship in ConceptRelationshipKind::ALL {
        let Some(packages_map) = by_kind.get(&relationship) else {
            continue;
        };
        let mut packages: Vec<RelationshipPackageCount> = packages_map
            .iter()
            .map(|(&name, &count)| RelationshipPackageCount {
                count,
                package: name.to_string(),
            })
            .collect();
        packages.sort_by(|a, b| {
            b.count
                .cmp(&a.count)
                .then_with(|| js_locale_compare(&a.package, &b.package))
        });
        let total = packages.iter().map(|e| e.count).sum();
        entries.push(RelationshipKindDistribution {
            packages,
            relationship,
            total,
        });
    }

    RelationshipDistribution { by_kind: entries }
}

fn build_presence(
    family: &ConceptFamily,
    by_id: &IndexMap<&str, Member<'_>>,
    references: &ReferenceDistribution,
) -> Vec<ConceptPackagePresence> {
    let mut rows: BTreeMap<&str, ConceptPackagePresence> = BTreeMap::new();
    let seed_pkg = family.seed.declaration.package.as_str();

    for member in by_id.values() {
        let entry = rows
            .entry(member.package)
            .or_insert_with(|| ConceptPackagePresence {
                implementations: 0,
                package: member.package.to_string(),
                references: 0,
                relationship_kinds: Vec::new(),
                representations: 0,
                seed: member.package == seed_pkg,
            });
        entry.representations += 1;
        if member
            .kinds
            .contains(&ConceptRepresentationKind::Implementation)
        {
            entry.implementations += 1;
        }
    }

    let mut kinds: BTreeMap<&str, BTreeSet<ConceptRelationshipKind>> = BTreeMap::new();
    for item in &family.evidence {
        let Some(rel) = item.kind.as_relationship() else {
            continue;
        };
        kinds.entry(item.package.as_str()).or_default().insert(rel);
    }

    for entry in &references.by_package {
        let row = rows
            .entry(entry.package.as_str())
            .or_insert_with(|| ConceptPackagePresence {
                implementations: 0,
                package: entry.package.clone(),
                references: 0,
                relationship_kinds: Vec::new(),
                representations: 0,
                seed: entry.package == seed_pkg,
            });
        row.references = entry.references;
    }

    for (pkg, set) in kinds {
        let row = rows.entry(pkg).or_insert_with(|| ConceptPackagePresence {
            implementations: 0,
            package: pkg.to_string(),
            references: 0,
            relationship_kinds: Vec::new(),
            representations: 0,
            seed: pkg == seed_pkg,
        });
        row.relationship_kinds = ConceptRelationshipKind::ALL
            .iter()
            .copied()
            .filter(|k| set.contains(k))
            .collect();
    }

    let mut out: Vec<ConceptPackagePresence> = rows.into_values().collect();
    out.sort_by(|a, b| {
        b.references
            .cmp(&a.references)
            .then_with(|| b.representations.cmp(&a.representations))
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });
    out
}

fn shapes_of(
    family: &ConceptFamily,
    representations: &RepresentationDistribution,
    references: &ReferenceDistribution,
    policy: &ConceptDistributionPolicy,
) -> Vec<ConceptDistributionShape> {
    let mut shapes = vec![if family.distribution.package_count > 1 {
        ConceptDistributionShape::CrossPackage
    } else {
        ConceptDistributionShape::Local
    }];

    if representations.implementation_packages >= 2 {
        shapes.push(ConceptDistributionShape::ImplementationSplit);
    }
    if references.package_count >= policy.reference_distributed_min_packages
        && references
            .primary_share
            .is_some_and(|s| s <= policy.reference_distributed_max_primary_share)
    {
        shapes.push(ConceptDistributionShape::ReferenceDistributed);
    }
    if references.package_count >= 2
        && representations.total >= policy.representation_concentrated_min_representations
        && representations
            .primary_share
            .is_some_and(|s| s >= policy.representation_concentrated_min_primary_share)
    {
        shapes.push(ConceptDistributionShape::RepresentationConcentrated);
    }
    shapes
}

fn temporal_context(
    by_id: &IndexMap<&str, Member<'_>>,
    index: &TemporalIndex<'_>,
) -> TemporalConceptContext {
    let mut names_by_file: IndexMap<&str, Vec<String>> = IndexMap::new();
    for member in by_id.values() {
        names_by_file
            .entry(member.file)
            .or_default()
            .push(member.name.to_string());
    }

    let mut seen_pairs: FxHashSet<(&str, &str)> = FxHashSet::default();
    let mut couplings: Vec<TemporalMemberCoupling> = Vec::new();

    for &file in names_by_file.keys() {
        let Some(pairs) = index.pairs_by_file.get(file) else {
            continue;
        };
        for &pair in pairs {
            if !seen_pairs.insert((pair.left.as_str(), pair.right.as_str())) {
                continue;
            }
            let (Some(left_reps), Some(right_reps)) = (
                names_by_file.get(pair.left.as_str()),
                names_by_file.get(pair.right.as_str()),
            ) else {
                continue;
            };
            couplings.push(TemporalMemberCoupling {
                co_change_commits: pair.co_change_commits,
                context: pair.context,
                jaccard: pair.jaccard,
                left: TemporalMemberSide {
                    file: pair.left.clone(),
                    representations: left_reps.clone(),
                },
                left_conditional: pair.left_conditional,
                right: TemporalMemberSide {
                    file: pair.right.clone(),
                    representations: right_reps.clone(),
                },
                right_conditional: pair.right_conditional,
                static_path: pair.static_path,
            });
        }
    }

    couplings.sort_by(|a, b| {
        b.co_change_commits
            .cmp(&a.co_change_commits)
            .then_with(|| js_locale_compare(&a.left.file, &b.left.file))
            .then_with(|| js_locale_compare(&a.right.file, &b.right.file))
    });

    let hotspot_representations = by_id
        .values()
        .filter(|member| index.hotspot_files.contains(member.file))
        .map(|member| member.name.to_string())
        .collect();

    let represented_files_with_churn = names_by_file
        .keys()
        .filter(|&&file| index.churn_files.contains(file))
        .count();

    TemporalConceptContext {
        hotspot_representations,
        represented_files_with_churn,
        strong_member_couplings: couplings,
    }
}

fn analyze_family(
    family: &ConceptFamily,
    temporal: Option<&TemporalIndex<'_>>,
    policy: &ConceptDistributionPolicy,
) -> ConceptDistributionAnalysis {
    let by_id = collect_members(family);
    let representations = distribute_representations(&by_id);
    let references = distribute_references(family);

    let mut reference_packages: Vec<String> = references
        .by_package
        .iter()
        .map(|e| e.package.clone())
        .collect();
    reference_packages.sort();

    let mut representation_packages: Vec<String> = representations
        .packages
        .iter()
        .map(|e| e.package.clone())
        .collect();
    representation_packages.sort();

    let boundaries = BoundaryDistribution {
        module_count: family.distribution.module_count,
        package_span: family.distribution.package_count.saturating_sub(1),
        reference_packages,
        representation_packages,
        seed_package: family.seed.declaration.package.clone(),
    };

    let shapes = shapes_of(family, &representations, &references, policy);
    let temporal_ctx = temporal.map(|idx| temporal_context(&by_id, idx));

    ConceptDistributionAnalysis {
        boundaries,
        packages: build_presence(family, &by_id, &references),
        references,
        relationships: distribute_relationships(family),
        representations,
        seed: ConceptDistributionSeed {
            id: family.seed.id.clone(),
            kind: family.seed.kind,
            name: family.seed.name.clone(),
            package: family.seed.declaration.package.clone(),
        },
        shapes,
        temporal: temporal_ctx,
    }
}

#[must_use]
pub fn analyze_concept_distribution(
    inventory: &ConceptInventoryReport,
    temporal: Option<&TemporalDistributionInput>,
    policy: &ConceptDistributionPolicy,
) -> ConceptDistributionReport {
    let index = temporal.and_then(index_temporal);
    let families: Vec<ConceptDistributionAnalysis> = inventory
        .families
        .iter()
        .map(|family| analyze_family(family, index.as_ref(), policy))
        .collect();

    let with_shape = |shape: ConceptDistributionShape| {
        families
            .iter()
            .filter(|f| f.shapes.contains(&shape))
            .count()
    };

    let summary = ConceptDistributionSummary {
        cross_package: with_shape(ConceptDistributionShape::CrossPackage),
        families: families.len(),
        implementation_split: with_shape(ConceptDistributionShape::ImplementationSplit),
        local: with_shape(ConceptDistributionShape::Local),
        reference_distributed: with_shape(ConceptDistributionShape::ReferenceDistributed),
        representation_concentrated: with_shape(
            ConceptDistributionShape::RepresentationConcentrated,
        ),
        temporally_coupled: families
            .iter()
            .filter(|f| {
                f.temporal
                    .as_ref()
                    .is_some_and(|t| !t.strong_member_couplings.is_empty())
            })
            .count(),
    };

    ConceptDistributionReport {
        families,
        summary,
        target: inventory.target.clone(),
    }
}

pub fn attach_concept_distribution(
    inventory: &mut ConceptInventoryReport,
    report: &ConceptDistributionReport,
) {
    let by_id: FxHashMap<&str, &ConceptDistributionAnalysis> = report
        .families
        .iter()
        .map(|item| (item.seed.id.as_str(), item))
        .collect();
    for family in &mut inventory.families {
        if let Some(analysis) = by_id.get(family.seed.id.as_str()) {
            family.distribution_analysis = Some((*analysis).clone());
        }
    }
    inventory.distribution = Some(report.summary);
}

#[cfg(test)]
mod tests {
    use crate::evolution::coupling::{CouplingScope, StaticRelation};

    use super::super::inventory::{
        ConceptEvidenceInput, ConceptEvidenceSource, ConceptInventoryPolicy, ConceptSymbolInput,
        SymbolKind, build_concept_inventory,
    };
    use super::*;

    #[test]
    fn classifies_distribution_shapes_and_attaches_temporal_context() {
        let symbols = vec![ConceptSymbolInput {
            id: "packages/core/src/store.ts#Store".into(),
            name: "Store".into(),
            kind: SymbolKind::Interface,
            declaration_file: "packages/core/src/store.ts".into(),
            declaration_package: "@acme/core".into(),
            start_line: 1,
            exported: true,
        }];
        let evidence = vec![
            ConceptEvidenceInput {
                file: "packages/mem/src/mem.ts".into(),
                package: "@acme/mem".into(),
                kind: ConceptRelationshipKind::Implements,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/mem/src/mem.ts#MemStore".into(),
                    name: "MemStore".into(),
                    kind: SymbolKind::Class,
                }),
                target_id: "packages/core/src/store.ts#Store".into(),
            },
            ConceptEvidenceInput {
                file: "packages/sql/src/sql.ts".into(),
                package: "@acme/sql".into(),
                kind: ConceptRelationshipKind::Implements,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/sql/src/sql.ts#SqlStore".into(),
                    name: "SqlStore".into(),
                    kind: SymbolKind::Class,
                }),
                target_id: "packages/core/src/store.ts#Store".into(),
            },
            ConceptEvidenceInput {
                file: "packages/app/src/app.ts".into(),
                package: "@acme/app".into(),
                kind: ConceptRelationshipKind::ParameterType,
                line: 4,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/app/src/app.ts#boot".into(),
                    name: "boot".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/store.ts#Store".into(),
            },
        ];

        let mut inventory = build_concept_inventory(
            "@acme/core",
            &symbols,
            &[],
            &evidence,
            &ConceptInventoryPolicy::default(),
        );
        let temporal = TemporalDistributionInput {
            churn_available: true,
            churn_files: vec![
                "packages/core/src/store.ts".into(),
                "packages/sql/src/sql.ts".into(),
            ],
            hotspots_available: true,
            hotspot_files: vec!["packages/sql/src/sql.ts".into()],
            change_coupling_available: true,
            file_pairs: vec![FileChangeCouplingPair {
                left: "packages/core/src/store.ts".into(),
                right: "packages/sql/src/sql.ts".into(),
                left_package: "@acme/core".into(),
                right_package: "@acme/sql".into(),
                left_commits: 5,
                right_commits: 4,
                co_change_commits: 3,
                left_conditional: 0.6,
                right_conditional: 0.75,
                jaccard: 0.5,
                last_co_changed_at: None,
                static_relation: StaticRelation::LeftToRight,
                context: CouplingContext::SourceSource,
                static_path: StaticPathRelation::Direct,
                scope: CouplingScope::CrossPackage,
            }],
        };

        let report = analyze_concept_distribution(
            &inventory,
            Some(&temporal),
            &ConceptDistributionPolicy::default(),
        );
        assert_eq!(report.summary.cross_package, 1);
        assert_eq!(report.summary.implementation_split, 1);
        assert_eq!(report.summary.reference_distributed, 1);
        assert_eq!(report.summary.temporally_coupled, 1);

        let family = &report.families[0];
        assert_eq!(family.boundaries.package_span, 3);
        let t = family.temporal.as_ref().expect("temporal attached");
        assert_eq!(t.represented_files_with_churn, 2);
        assert_eq!(t.hotspot_representations, vec!["SqlStore"]);
        assert_eq!(t.strong_member_couplings.len(), 1);

        attach_concept_distribution(&mut inventory, &report);
        assert!(inventory.families[0].distribution_analysis.is_some());
        assert_eq!(inventory.distribution, Some(report.summary));
    }

    #[test]
    fn uses_js_locale_compare_for_primary_package_tie_breaks() {
        let symbols = vec![ConceptSymbolInput {
            id: "packages/core/src/item.ts#Item".into(),
            name: "Item".into(),
            kind: SymbolKind::Interface,
            declaration_file: "packages/core/src/item.ts".into(),
            declaration_package: "@p/a-b".into(),
            start_line: 1,
            exported: true,
        }];
        let evidence = vec![
            ConceptEvidenceInput {
                file: "packages/ab/src/use.ts".into(),
                package: "@p/a-b".into(),
                kind: ConceptRelationshipKind::Implements,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/ab/src/use.ts#DashImpl".into(),
                    name: "DashImpl".into(),
                    kind: SymbolKind::Class,
                }),
                target_id: "packages/core/src/item.ts#Item".into(),
            },
            ConceptEvidenceInput {
                file: "packages/a_b/src/use.ts".into(),
                package: "@p/a_b".into(),
                kind: ConceptRelationshipKind::Implements,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/a_b/src/use.ts#UnderImpl".into(),
                    name: "UnderImpl".into(),
                    kind: SymbolKind::Class,
                }),
                target_id: "packages/core/src/item.ts#Item".into(),
            },
            ConceptEvidenceInput {
                file: "packages/a_b/src/use.ts".into(),
                package: "@p/a_b".into(),
                kind: ConceptRelationshipKind::ReturnType,
                line: 5,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/a_b/src/use.ts#makeUnder".into(),
                    name: "makeUnder".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "packages/core/src/item.ts#Item".into(),
            },
        ];

        let inventory = build_concept_inventory(
            "@p/a-b",
            &symbols,
            &[],
            &evidence,
            &ConceptInventoryPolicy::default(),
        );
        let report =
            analyze_concept_distribution(&inventory, None, &ConceptDistributionPolicy::default());
        let fam = &report.families[0];
        assert_eq!(
            fam.representations.primary_package.as_deref(),
            Some("@p/a_b")
        );

        let root_symbols = vec![ConceptSymbolInput {
            id: "src/root.ts#RootItem".into(),
            name: "RootItem".into(),
            kind: SymbolKind::Interface,
            declaration_file: "src/root.ts".into(),
            declaration_package: "<root>".into(),
            start_line: 1,
            exported: true,
        }];
        let root_evidence = vec![
            ConceptEvidenceInput {
                file: "src/use.ts".into(),
                package: "<root>".into(),
                kind: ConceptRelationshipKind::TypeReference,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "src/use.ts#useRoot".into(),
                    name: "useRoot".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "src/root.ts#RootItem".into(),
            },
            ConceptEvidenceInput {
                file: "packages/x/src/use.ts".into(),
                package: "@acme/x".into(),
                kind: ConceptRelationshipKind::TypeReference,
                line: 2,
                source: Some(ConceptEvidenceSource {
                    symbol_id: "packages/x/src/use.ts#useX".into(),
                    name: "useX".into(),
                    kind: SymbolKind::Function,
                }),
                target_id: "src/root.ts#RootItem".into(),
            },
        ];
        let root_inv = build_concept_inventory(
            "<root>",
            &root_symbols,
            &[],
            &root_evidence,
            &ConceptInventoryPolicy::default(),
        );
        let root_report =
            analyze_concept_distribution(&root_inv, None, &ConceptDistributionPolicy::default());
        assert_eq!(
            root_report.families[0]
                .references
                .primary_package
                .as_deref(),
            Some("@acme/x")
        );
    }
}
