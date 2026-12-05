use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use spyglass_core::concepts::inventory::{ConceptEvidenceKind, ConceptRepresentationRelationship};
use spyglass_core::discovery::{FileKind, ModuleRoleKind};
use spyglass_core::evolution::hotspots::HotspotSignal;
use spyglass_core::ordering::js_locale_compare;
use spyglass_core::workspace::concepts::DATASET_SCHEMA_VERSION;
use spyglass_core::workspace::ingest::{WorkspaceModuleGravity, WorkspaceReport};

use crate::surface_envelope::SurfaceReportV35;

use super::layout::{MODULE_INDEX_COVERAGE_NOTE, module_edge_shard_file, module_shard_file};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleConceptsV5 {
    pub behavior: Vec<String>,
    pub conversion: Vec<String>,
    pub declared: Vec<String>,
    pub implementation: Vec<String>,
    pub representation: Vec<String>,
    pub usage: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleDependenciesV5 {
    pub incoming: Vec<String>,
    pub outgoing: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleEvolutionV5 {
    pub authors: usize,
    pub commits: u64,
    pub couplings: Vec<String>,
    pub hotspot: bool,
    pub hotspot_signals: Vec<HotspotSignal>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_changed_at: Option<String>,
    pub lines_changed: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleGraphFactsV5 {
    pub cycle: bool,
    pub fan_in: usize,
    pub fan_out: usize,
    pub layer: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleRecordV5 {
    pub cautions: Vec<String>,
    pub concepts: SemanticsModuleConceptsV5,
    pub dependencies: SemanticsModuleDependenciesV5,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub evolution: Option<SemanticsModuleEvolutionV5>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_kind: Option<FileKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph: Option<SemanticsModuleGraphFactsV5>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gravity: Option<WorkspaceModuleGravity>,
    pub id: String,
    pub package: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRoleKind>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleShardV5 {
    pub modules: Vec<SemanticsModuleRecordV5>,
    pub package: String,
}

#[derive(Default)]
struct ModuleConceptRoleSets {
    behavior: BTreeSet<String>,
    conversion: BTreeSet<String>,
    declared: BTreeSet<String>,
    implementation: BTreeSet<String>,
    representation: BTreeSet<String>,
    usage: BTreeSet<String>,
}

fn collect_module_concept_roles(
    surfaces: &BTreeMap<String, SurfaceReportV35>,
) -> FxHashMap<String, ModuleConceptRoleSets> {
    let mut roles: FxHashMap<String, ModuleConceptRoleSets> = FxHashMap::default();
    for report in surfaces.values() {
        for family in &report.concept_inventory.families {
            let concept_id = &family.seed.id;
            roles
                .entry(family.seed.declaration.file.clone())
                .or_default()
                .declared
                .insert(concept_id.clone());
            for rep in &family.representations {
                let entry = roles.entry(rep.file.clone()).or_default();
                if rep.relationship == ConceptRepresentationRelationship::Implementation {
                    entry.implementation.insert(concept_id.clone());
                } else {
                    entry.representation.insert(concept_id.clone());
                }
            }
            for evidence in &family.evidence {
                if !matches!(
                    evidence.kind,
                    ConceptEvidenceKind::Declaration
                        | ConceptEvidenceKind::Implements
                        | ConceptEvidenceKind::Extends
                        | ConceptEvidenceKind::Alias
                ) {
                    roles
                        .entry(evidence.file.clone())
                        .or_default()
                        .usage
                        .insert(concept_id.clone());
                }
            }
        }
        for locality in &report.concept_behavioral_locality.concepts {
            for module in &locality.behavior.by_module {
                roles
                    .entry(module.module.clone())
                    .or_default()
                    .behavior
                    .insert(locality.concept.id.clone());
            }
        }
        for candidate in &report.concept_overlap.candidates {
            for conversion in &candidate.conversions {
                let entry = roles.entry(conversion.file.clone()).or_default();
                entry.conversion.insert(candidate.left.id.clone());
                entry.conversion.insert(candidate.right.id.clone());
            }
        }
    }
    roles
}

#[must_use]
pub fn build_module_records_v5(
    workspace: &WorkspaceReport,
    surfaces: &BTreeMap<String, SurfaceReportV35>,
) -> Vec<SemanticsModuleRecordV5> {
    let graph_analysis: FxHashMap<&str, SemanticsModuleGraphFactsV5> = workspace
        .intelligence
        .as_ref()
        .map(|intel| {
            intel
                .graph
                .modules
                .iter()
                .map(|m| {
                    (
                        m.module.as_str(),
                        SemanticsModuleGraphFactsV5 {
                            cycle: m.cycle,
                            fan_in: m.direct.fan_in,
                            fan_out: m.direct.fan_out,
                            layer: m.layer,
                        },
                    )
                })
                .collect()
        })
        .unwrap_or_default();

    let roles = collect_module_concept_roles(surfaces);

    let mut incoming: FxHashMap<&str, Vec<String>> = FxHashMap::default();
    let mut outgoing: FxHashMap<&str, Vec<String>> = FxHashMap::default();
    for edge in &workspace.graph.module_edges {
        outgoing
            .entry(edge.from.as_str())
            .or_default()
            .push(edge.to.clone());
        incoming
            .entry(edge.to.as_str())
            .or_default()
            .push(edge.from.clone());
    }

    let churn_by_file: FxHashMap<&str, &_> = workspace
        .evolution
        .churn
        .iter()
        .map(|c| (c.file.as_str(), c))
        .collect();
    let hotspot_by_file: FxHashMap<&str, &_> = workspace
        .evolution
        .hotspots
        .iter()
        .map(|h| (h.file.as_str(), h))
        .collect();
    let mut couplings_by_file: FxHashMap<&str, Vec<String>> = FxHashMap::default();
    for pair in &workspace.evolution.couplings {
        couplings_by_file
            .entry(pair.left.as_str())
            .or_default()
            .push(pair.id.clone());
        couplings_by_file
            .entry(pair.right.as_str())
            .or_default()
            .push(pair.id.clone());
    }

    let analyzed_pkgs: FxHashSet<&str> = workspace
        .packages
        .packages
        .iter()
        .filter(|p| p.analyzed)
        .map(|p| p.id.as_str())
        .collect();

    let mut records: Vec<SemanticsModuleRecordV5> = workspace
        .graph
        .modules
        .iter()
        .filter_map(|module| {
            let pkg = module.package.as_deref()?;
            let facts = graph_analysis.get(module.id.as_str()).copied();
            let concept_roles = roles.get(&module.id);
            let file_churn = churn_by_file.get(module.id.as_str()).copied();
            let hotspot = hotspot_by_file.get(module.id.as_str()).copied();

            let mut cautions = Vec::new();
            if !analyzed_pkgs.contains(pkg) {
                cautions.push("package-not-analyzed".to_owned());
            }
            if module.gravity.is_none() {
                cautions.push("gravity-unobserved".to_owned());
            }
            if file_churn.is_none() {
                cautions.push("evolution-unavailable".to_owned());
            }

            let mut inc = incoming
                .get(module.id.as_str())
                .cloned()
                .unwrap_or_default();
            inc.sort();
            let mut out = outgoing
                .get(module.id.as_str())
                .cloned()
                .unwrap_or_default();
            out.sort();

            let evolution = file_churn.map(|c| {
                let mut coups = couplings_by_file
                    .get(module.id.as_str())
                    .cloned()
                    .unwrap_or_default();
                coups.sort();
                SemanticsModuleEvolutionV5 {
                    authors: c.authors,
                    commits: c.commits,
                    couplings: coups,
                    hotspot: hotspot.is_some(),
                    hotspot_signals: hotspot.map_or_else(Vec::new, |h| h.signals.clone()),
                    last_changed_at: c.last_changed_at.clone(),
                    lines_changed: c.lines_changed,
                }
            });

            let concepts = concept_roles.map_or_else(SemanticsModuleConceptsV5::default, |r| {
                SemanticsModuleConceptsV5 {
                    behavior: r.behavior.iter().cloned().collect(),
                    conversion: r.conversion.iter().cloned().collect(),
                    declared: r.declared.iter().cloned().collect(),
                    implementation: r.implementation.iter().cloned().collect(),
                    representation: r.representation.iter().cloned().collect(),
                    usage: r.usage.iter().cloned().collect(),
                }
            });

            Some(SemanticsModuleRecordV5 {
                cautions,
                concepts,
                dependencies: SemanticsModuleDependenciesV5 {
                    incoming: inc,
                    outgoing: out,
                },
                evolution,
                file_kind: module.file_kind,
                graph: facts,
                gravity: module.gravity,
                id: module.id.clone(),
                package: pkg.to_owned(),
                path: module.id.clone(),
                role: module.role.map(|r| r.kind),
            })
        })
        .collect();
    records.sort_by(|a, b| js_locale_compare(&a.id, &b.id));
    records
}

#[must_use]
pub fn build_module_shards_v5(modules: &[SemanticsModuleRecordV5]) -> Vec<SemanticsModuleShardV5> {
    let mut by_package: BTreeMap<String, Vec<SemanticsModuleRecordV5>> = BTreeMap::new();
    for module in modules {
        by_package
            .entry(module.package.clone())
            .or_default()
            .push(module.clone());
    }
    by_package
        .into_iter()
        .map(|(package, mut mods)| {
            mods.sort_by(|a, b| js_locale_compare(&a.id, &b.id));
            SemanticsModuleShardV5 {
                modules: mods,
                package,
            }
        })
        .collect()
}

spyglass_core::wire_enum! {
    pub enum SemanticsModuleEdgeRelation {
        Dependency = "dependency",
    }
}

spyglass_core::wire_enum! {
    pub enum SemanticsModuleEdgeScope {
        IntraPackage = "intra-package",
        CrossPackage = "cross-package",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleEdgeV5 {
    pub id: String,
    pub relation: SemanticsModuleEdgeRelation,
    pub scope: SemanticsModuleEdgeScope,
    pub source: String,
    pub target: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub type_only: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleEdgeShardV5 {
    pub edges: Vec<SemanticsModuleEdgeV5>,
    pub package: String,
}

#[must_use]
pub fn build_module_edge_shards_v5(
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    workspace: &WorkspaceReport,
) -> Vec<SemanticsModuleEdgeShardV5> {
    let mut by_package: FxHashMap<String, FxHashMap<String, SemanticsModuleEdgeV5>> =
        FxHashMap::default();

    for (package_id, report) in surfaces {
        for edge in &report.dependency_gravity.internal_edges {
            let id = format!("{}→{}", edge.from_file, edge.to_file);
            by_package.entry(package_id.clone()).or_default().insert(
                id.clone(),
                SemanticsModuleEdgeV5 {
                    id,
                    relation: SemanticsModuleEdgeRelation::Dependency,
                    scope: SemanticsModuleEdgeScope::IntraPackage,
                    source: edge.from_file.clone(),
                    target: edge.to_file.clone(),
                    type_only: edge.type_only,
                },
            );
        }
    }

    for edge in &workspace.graph.module_edges {
        by_package
            .entry(edge.from_package.clone())
            .or_default()
            .insert(
                edge.id.clone(),
                SemanticsModuleEdgeV5 {
                    id: edge.id.clone(),
                    relation: SemanticsModuleEdgeRelation::Dependency,
                    scope: SemanticsModuleEdgeScope::CrossPackage,
                    source: edge.from.clone(),
                    target: edge.to.clone(),
                    type_only: edge.type_only,
                },
            );
    }

    let mut shards: Vec<SemanticsModuleEdgeShardV5> = by_package
        .into_iter()
        .map(|(package, edge_map)| {
            let mut edges: Vec<SemanticsModuleEdgeV5> = edge_map.into_values().collect();
            edges.sort_by(|a, b| js_locale_compare(&a.id, &b.id));
            SemanticsModuleEdgeShardV5 { edges, package }
        })
        .collect();
    shards.sort_by(|a, b| js_locale_compare(&a.package, &b.package));
    shards
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleMapPositionV5 {
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleIndexEntryV5 {
    pub fan_in: usize,
    pub fan_out: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_kind: Option<FileKind>,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub map_position: Option<SemanticsModuleMapPositionV5>,
    pub package: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<ModuleRoleKind>,
    pub shard: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleIndexCoverageV5 {
    pub module_edges: String,
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleIndexEdgeShardV5 {
    pub cross_package: usize,
    pub file: String,
    pub intra_package: usize,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleIndexShardV5 {
    pub count: usize,
    pub file: String,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticsModuleIndexV5 {
    pub coverage: SemanticsModuleIndexCoverageV5,
    pub edge_shards: Vec<SemanticsModuleIndexEdgeShardV5>,
    pub modules: Vec<SemanticsModuleIndexEntryV5>,
    pub schema_version: u32,
    pub shards: Vec<SemanticsModuleIndexShardV5>,
}

#[must_use]
pub fn build_module_index_v5(
    module_shards: &[SemanticsModuleShardV5],
    edge_shards: &[SemanticsModuleEdgeShardV5],
) -> SemanticsModuleIndexV5 {
    let mut fan_in: FxHashMap<&str, usize> = FxHashMap::default();
    let mut fan_out: FxHashMap<&str, usize> = FxHashMap::default();
    for shard in edge_shards {
        for edge in &shard.edges {
            *fan_in.entry(edge.target.as_str()).or_insert(0) += 1;
            *fan_out.entry(edge.source.as_str()).or_insert(0) += 1;
        }
    }

    let edge_shard_by_pkg: FxHashMap<&str, &[SemanticsModuleEdgeV5]> = edge_shards
        .iter()
        .map(|s| (s.package.as_str(), s.edges.as_slice()))
        .collect();

    let mut entries: Vec<SemanticsModuleIndexEntryV5> = Vec::new();
    for shard in module_shards {
        let pkg_edges = edge_shard_by_pkg
            .get(shard.package.as_str())
            .copied()
            .unwrap_or(&[]);
        let positions = compute_shard_map_positions(&shard.modules, pkg_edges);
        let shard_path = module_shard_file(&shard.package);

        for module in &shard.modules {
            entries.push(SemanticsModuleIndexEntryV5 {
                fan_in: fan_in.get(module.id.as_str()).copied().unwrap_or(0),
                fan_out: fan_out.get(module.id.as_str()).copied().unwrap_or(0),
                file_kind: module.file_kind,
                id: module.id.clone(),
                map_position: positions.get(module.id.as_str()).copied(),
                package: shard.package.clone(),
                path: module.path.clone(),
                role: module.role,
                shard: shard_path.clone(),
            });
        }
    }
    entries.sort_by(|a, b| js_locale_compare(&a.id, &b.id));

    let index_edge_shards = edge_shards
        .iter()
        .map(|shard| {
            let cross_package = shard
                .edges
                .iter()
                .filter(|e| e.scope == SemanticsModuleEdgeScope::CrossPackage)
                .count();
            let intra_package = shard
                .edges
                .iter()
                .filter(|e| e.scope == SemanticsModuleEdgeScope::IntraPackage)
                .count();
            SemanticsModuleIndexEdgeShardV5 {
                cross_package,
                file: module_edge_shard_file(&shard.package),
                intra_package,
                package: shard.package.clone(),
            }
        })
        .collect();

    let index_shards = module_shards
        .iter()
        .map(|shard| SemanticsModuleIndexShardV5 {
            count: shard.modules.len(),
            file: module_shard_file(&shard.package),
            package: shard.package.clone(),
        })
        .collect();

    SemanticsModuleIndexV5 {
        coverage: SemanticsModuleIndexCoverageV5 {
            module_edges: "sharded".to_owned(),
            note: MODULE_INDEX_COVERAGE_NOTE.to_owned(),
        },
        edge_shards: index_edge_shards,
        modules: entries,
        schema_version: DATASET_SCHEMA_VERSION,
        shards: index_shards,
    }
}

struct PlacementFile<'a> {
    directory: &'a str,
    id: &'a str,
    x: f64,
    y: f64,
}

fn file_footprint(size: usize) -> f64 {
    28.0 + 5.8 * (size as f64).sqrt()
}

fn placement_unit_parts(parts: &[&str]) -> f64 {
    let mut h: u32 = 2_166_136_261;
    for part in parts {
        for ch in part.chars() {
            let mut buf = [0u16; 2];
            let unit = u32::from(ch.encode_utf16(&mut buf)[0]);
            h = (h ^ unit).wrapping_mul(16_777_619);
        }
    }
    f64::from(h) / 4_294_967_296.0
}

fn placement_unit(id: &str) -> f64 {
    placement_unit_parts(&[id])
}

fn slice_to_last_slash(path: &str) -> &str {
    if let Some(idx) = path.rfind('/') {
        &path[..idx]
    } else if let Some((idx, _)) = path.char_indices().next_back() {
        &path[..idx]
    } else {
        ""
    }
}

pub(super) fn compute_shard_map_positions<'a>(
    modules: &'a [SemanticsModuleRecordV5],
    edges: &[SemanticsModuleEdgeV5],
) -> FxHashMap<&'a str, SemanticsModuleMapPositionV5> {
    let mut files: Vec<PlacementFile<'a>> = modules
        .iter()
        .map(|m| PlacementFile {
            directory: slice_to_last_slash(&m.path),
            id: m.id.as_str(),
            x: 0.0,
            y: 0.0,
        })
        .collect();
    files.sort_by(|a, b| js_locale_compare(a.id, b.id));

    let radius = file_footprint(files.len());
    let index_by_id: FxHashMap<&str, usize> =
        files.iter().enumerate().map(|(i, f)| (f.id, i)).collect();
    let links: Vec<(usize, usize)> = edges
        .iter()
        .filter_map(|e| {
            let a = *index_by_id.get(e.source.as_str())?;
            let b = *index_by_id.get(e.target.as_str())?;
            Some((a, b))
        })
        .collect();

    let anchors: Vec<(f64, f64)> = files
        .iter()
        .map(|f| {
            let angle = placement_unit(f.directory) * std::f64::consts::TAU;
            let distance = placement_unit_parts(&[f.directory, ":distance"]).sqrt() * radius * 0.62;
            (angle.cos() * distance, angle.sin() * distance)
        })
        .collect();

    for (i, f) in files.iter_mut().enumerate() {
        let (ax, ay) = anchors[i];
        let angle = placement_unit(f.id) * std::f64::consts::TAU;
        let distance = placement_unit_parts(&[f.id, ":distance"]).sqrt() * radius * 0.24;
        f.x = ax + angle.cos() * distance;
        f.y = ay + angle.sin() * distance;
    }

    const NEIGHBOUR_OFFSETS: [i64; 3] = [-1, 0, 1];
    let mut grid: FxHashMap<(i64, i64), Vec<usize>> = FxHashMap::default();
    for _ in 0..100 {
        for &(a, b) in &links {
            if a == b {
                continue;
            }
            let dx = (files[b].x - files[a].x) * 0.012;
            let dy = (files[b].y - files[a].y) * 0.012;
            files[a].x += dx;
            files[a].y += dy;
            files[b].x -= dx;
            files[b].y -= dy;
        }
        for bucket in grid.values_mut() {
            bucket.clear();
        }
        for i in 0..files.len() {
            let (ax, ay) = anchors[i];
            files[i].x += (ax - files[i].x) * 0.025;
            files[i].y += (ay - files[i].y) * 0.025;
            let gx = (files[i].x / 6.0).floor() as i64;
            let gy = (files[i].y / 6.0).floor() as i64;

            for ox in NEIGHBOUR_OFFSETS {
                for oy in NEIGHBOUR_OFFSETS {
                    if let Some(bucket) = grid.get(&(gx + ox, gy + oy)) {
                        for &other in bucket {
                            let raw_dx = files[i].x - files[other].x;
                            let raw_dy = files[i].y - files[other].y;
                            let dx = if raw_dx == 0.0 { 0.01 } else { raw_dx };
                            let dy = if raw_dy == 0.0 { 0.01 } else { raw_dy };
                            let d = dx.hypot(dy);
                            if d >= 5.0 {
                                continue;
                            }
                            let push = ((5.0 - d) / d) * 0.5;
                            files[i].x += dx * push;
                            files[i].y += dy * push;
                            files[other].x -= dx * push;
                            files[other].y -= dy * push;
                        }
                    }
                }
            }
            grid.entry((gx, gy)).or_default().push(i);
        }
    }

    files
        .into_iter()
        .map(|f| (f.id, SemanticsModuleMapPositionV5 { x: f.x, y: f.y }))
        .collect()
}
