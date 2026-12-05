use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, BTreeSet};

use serde::Serialize;

use crate::hash::sha256_prefix16;

use super::types::{
    WorkspaceArchitecturalReview, WorkspaceBoundary, WorkspaceConcept, WorkspaceConceptOverlap,
    WorkspaceConflict, WorkspaceConflictObservation, WorkspaceConflictResolution,
    WorkspaceCouplingPair, WorkspaceDependencyEdge, WorkspaceDiagnostic, WorkspaceDiagnosticKind,
    WorkspaceEntityKind, WorkspaceFileChurn, WorkspaceHotspot, WorkspaceModuleEdge,
    WorkspaceModuleNode, WorkspaceObservationDensity, WorkspacePackage,
    WorkspacePackageArchitecture, WorkspacePackageCoupling, WorkspacePackageRadius,
    WorkspaceProvenance, WorkspaceRecenteringFinding, WorkspaceRecenteringScenario,
    WorkspaceScenarioImpact,
};

pub(super) struct Observed<T> {
    pub(super) observed_by: BTreeSet<String>,
    pub(super) value: T,
}

#[derive(Default)]
pub(super) struct Ledger {
    pub(super) conflicts: Vec<WorkspaceConflict>,
    pub(super) diagnostics: Vec<WorkspaceDiagnostic>,
    pub(super) naive: BTreeMap<WorkspaceEntityKind, usize>,
}

impl Ledger {
    pub(super) fn count(&mut self, entity: WorkspaceEntityKind) {
        *self.naive.entry(entity).or_insert(0) += 1;
    }

    pub(super) fn conflict(
        &mut self,
        entity: WorkspaceEntityKind,
        entity_id: &str,
        field: &str,
        observations: Vec<WorkspaceConflictObservation>,
        resolution: WorkspaceConflictResolution,
    ) {
        self.conflicts.push(WorkspaceConflict {
            entity: entity.as_str().to_owned(),
            entity_id: entity_id.to_owned(),
            field: field.to_owned(),
            observations,
            resolution,
        });
    }

    pub(super) fn diagnostic(
        &mut self,
        kind: WorkspaceDiagnosticKind,
        detail: impl Into<String>,
        source: Option<String>,
    ) {
        self.diagnostics.push(WorkspaceDiagnostic {
            detail: detail.into(),
            kind,
            source,
        });
    }

    pub(super) fn cross_check(
        &mut self,
        entity: WorkspaceEntityKind,
        id: &str,
        field: &str,
        observations: Vec<WorkspaceConflictObservation>,
        resolution: WorkspaceConflictResolution,
    ) -> bool {
        let Some(first) = observations.first() else {
            return true;
        };
        if observations[1..].iter().all(|obs| obs.value == first.value) {
            return true;
        }
        self.conflict(entity, id, field, observations, resolution);
        false
    }
}

pub(super) struct Table<T> {
    entity: WorkspaceEntityKind,
    pub(super) entries: BTreeMap<String, Observed<T>>,
}

impl<T> Table<T> {
    pub(super) fn new(entity: WorkspaceEntityKind) -> Self {
        Self {
            entity,
            entries: BTreeMap::new(),
        }
    }

    pub(super) fn observe_keep(&mut self, ledger: &mut Ledger, id: String, source: &str, value: T) {
        ledger.count(self.entity);
        match self.entries.entry(id) {
            Entry::Vacant(slot) => {
                let mut observed_by = BTreeSet::new();
                observed_by.insert(source.to_owned());
                slot.insert(Observed { observed_by, value });
            }
            Entry::Occupied(mut slot) => {
                slot.get_mut().observed_by.insert(source.to_owned());
            }
        }
    }

    pub(super) fn observe<F>(
        &mut self,
        ledger: &mut Ledger,
        id: String,
        source: &str,
        value: T,
        reconcile: F,
    ) where
        F: FnOnce(&mut Ledger, &mut T, T, (&str, &str)),
    {
        ledger.count(self.entity);
        match self.entries.entry(id) {
            Entry::Vacant(slot) => {
                let mut observed_by = BTreeSet::new();
                observed_by.insert(source.to_owned());
                slot.insert(Observed { observed_by, value });
            }
            Entry::Occupied(mut slot) => {
                let existing = slot.get_mut();
                let previous = existing
                    .observed_by
                    .iter()
                    .next()
                    .map_or(source, String::as_str)
                    .to_owned();
                reconcile(ledger, &mut existing.value, value, (&previous, source));
                existing.observed_by.insert(source.to_owned());
            }
        }
    }

    pub(super) fn density(&self) -> WorkspaceObservationDensity {
        let mut density = WorkspaceObservationDensity::default();
        for entry in self.entries.values() {
            match entry.observed_by.len() {
                0 | 1 => density.one += 1,
                2 => density.two += 1,
                _ => density.three_plus += 1,
            }
        }
        density
    }
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct NormalizedModuleEdge {
    pub(super) from: String,
    pub(super) to: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) type_only: Option<bool>,
}

pub(super) struct Tables {
    pub(super) packages: Table<WorkspacePackage>,
    pub(super) modules: Table<WorkspaceModuleNode>,
    pub(super) module_edges: Table<WorkspaceModuleEdge>,
    pub(super) dependency_edges: Table<WorkspaceDependencyEdge>,
    pub(super) dependency_edge_members: BTreeMap<String, Vec<NormalizedModuleEdge>>,
    pub(super) boundaries: Table<WorkspaceBoundary>,
    pub(super) concepts: Table<WorkspaceConcept>,
    pub(super) overlaps: Table<WorkspaceConceptOverlap>,
    pub(super) churn: Table<WorkspaceFileChurn>,
    pub(super) hotspots: Table<WorkspaceHotspot>,
    pub(super) couplings: Table<WorkspaceCouplingPair>,
    pub(super) package_couplings: Table<WorkspacePackageCoupling>,
    pub(super) radius: Table<WorkspacePackageRadius>,
    pub(super) architecture: Table<WorkspacePackageArchitecture>,
    pub(super) findings: Table<WorkspaceRecenteringFinding>,
    pub(super) scenarios: Table<WorkspaceRecenteringScenario>,
    pub(super) impacts: Table<WorkspaceScenarioImpact>,
    pub(super) reviews: Table<WorkspaceArchitecturalReview>,
}

impl Tables {
    pub(super) fn new() -> Self {
        Self {
            packages: Table::new(WorkspaceEntityKind::Package),
            modules: Table::new(WorkspaceEntityKind::Module),
            module_edges: Table::new(WorkspaceEntityKind::ModuleEdge),
            dependency_edges: Table::new(WorkspaceEntityKind::DependencyEdge),
            dependency_edge_members: BTreeMap::new(),
            boundaries: Table::new(WorkspaceEntityKind::Boundary),
            concepts: Table::new(WorkspaceEntityKind::Concept),
            overlaps: Table::new(WorkspaceEntityKind::Overlap),
            churn: Table::new(WorkspaceEntityKind::Churn),
            hotspots: Table::new(WorkspaceEntityKind::Hotspot),
            couplings: Table::new(WorkspaceEntityKind::Coupling),
            package_couplings: Table::new(WorkspaceEntityKind::PackageCoupling),
            radius: Table::new(WorkspaceEntityKind::Package),
            architecture: Table::new(WorkspaceEntityKind::Package),
            findings: Table::new(WorkspaceEntityKind::Finding),
            scenarios: Table::new(WorkspaceEntityKind::Scenario),
            impacts: Table::new(WorkspaceEntityKind::Impact),
            reviews: Table::new(WorkspaceEntityKind::Review),
        }
    }
}

pub(super) fn hash_json<T: Serialize>(facts: &T) -> String {
    let bytes = serde_json::to_vec(facts).unwrap_or_default();
    sha256_prefix16(&bytes)
}

pub(super) fn to_json_val<T: Serialize>(value: &T) -> serde_json::Value {
    serde_json::to_value(value).unwrap_or(serde_json::Value::Null)
}

pub(super) fn entity_facts_json<T: Serialize>(
    value: &T,
    strip_verified: bool,
) -> serde_json::Value {
    let mut json = to_json_val(value);
    if let Some(map) = json.as_object_mut() {
        map.remove("provenance");
        if strip_verified {
            map.remove("verified");
        }
    }
    json
}

pub(super) fn reconcile_verified_pair<T: Serialize>(
    ledger: &mut Ledger,
    entity: WorkspaceEntityKind,
    id: &str,
    field: &str,
    resolution: WorkspaceConflictResolution,
    (existing, incoming): (&T, &T),
    (prev_src, cur_src): (&str, &str),
) -> bool {
    ledger.cross_check(
        entity,
        id,
        field,
        vec![
            WorkspaceConflictObservation {
                source_package: prev_src.to_owned(),
                value: entity_facts_json(existing, true),
            },
            WorkspaceConflictObservation {
                source_package: cur_src.to_owned(),
                value: entity_facts_json(incoming, true),
            },
        ],
        resolution,
    )
}

fn provenance_of<T>(obs: &Observed<T>) -> WorkspaceProvenance {
    WorkspaceProvenance {
        observed_by: obs.observed_by.iter().cloned().collect(),
    }
}

pub(super) fn materialize<T>(
    table: Table<T>,
    set_prov: impl Fn(&mut T, WorkspaceProvenance),
) -> Vec<T> {
    table
        .entries
        .into_values()
        .map(|mut obs| {
            let prov = provenance_of(&obs);
            set_prov(&mut obs.value, prov);
            obs.value
        })
        .collect()
}

pub(super) struct TableMetrics {
    pub(super) naive: BTreeMap<WorkspaceEntityKind, usize>,
    pub(super) canonical: BTreeMap<WorkspaceEntityKind, usize>,
    pub(super) density: BTreeMap<WorkspaceEntityKind, WorkspaceObservationDensity>,
}

pub(super) fn collect_table_metrics(t: &Tables, ledger: &Ledger) -> TableMetrics {
    let mut naive = BTreeMap::new();
    let mut canonical = BTreeMap::new();
    let mut density = BTreeMap::new();

    for &kind in WorkspaceEntityKind::ALL {
        naive.insert(kind, ledger.naive.get(&kind).copied().unwrap_or(0));
    }
    macro_rules! record_table {
        ($kind:expr, $table:expr) => {
            canonical.insert($kind, $table.entries.len());
            density.insert($kind, $table.density());
        };
    }
    record_table!(WorkspaceEntityKind::Package, t.packages);
    record_table!(WorkspaceEntityKind::Module, t.modules);
    record_table!(WorkspaceEntityKind::ModuleEdge, t.module_edges);
    record_table!(WorkspaceEntityKind::DependencyEdge, t.dependency_edges);
    record_table!(WorkspaceEntityKind::Boundary, t.boundaries);
    record_table!(WorkspaceEntityKind::Concept, t.concepts);
    record_table!(WorkspaceEntityKind::Overlap, t.overlaps);
    record_table!(WorkspaceEntityKind::Churn, t.churn);
    record_table!(WorkspaceEntityKind::Hotspot, t.hotspots);
    record_table!(WorkspaceEntityKind::Coupling, t.couplings);
    record_table!(WorkspaceEntityKind::PackageCoupling, t.package_couplings);
    record_table!(WorkspaceEntityKind::Finding, t.findings);
    record_table!(WorkspaceEntityKind::Scenario, t.scenarios);
    record_table!(WorkspaceEntityKind::Impact, t.impacts);
    record_table!(WorkspaceEntityKind::Review, t.reviews);

    TableMetrics {
        naive,
        canonical,
        density,
    }
}
