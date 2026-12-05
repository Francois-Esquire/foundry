use std::collections::BTreeMap;

use crate::concepts::recentering::ArchitecturalReviewDisposition;
use crate::ordering::sorted_unique;
use crate::workspace::concepts::WorkspacePackageConceptRoleSummary;

use super::context::{
    WorkspaceProjectionContext, project_all_reviews, project_direction, projection_coverage,
    short_id,
};
use super::types::{
    BoundaryLoadMetric, ConceptDirectionProjection, ProjectionAxisEntity, ReviewMatrixMetric,
    WorkspaceMatrixCell, WorkspaceMatrixMetric, WorkspaceMatrixProjection,
};

fn axis(ids: impl IntoIterator<Item = String>, kind: &str) -> Vec<ProjectionAxisEntity> {
    sorted_unique(ids)
        .into_iter()
        .map(|id| {
            let label = if kind == "package" || kind == "boundary" {
                short_id(&id).to_owned()
            } else {
                id.clone()
            };
            ProjectionAxisEntity {
                id,
                kind: kind.to_owned(),
                label,
            }
        })
        .collect()
}

const ROLE_COLUMNS: &[&str] = &[
    "declared",
    "semanticCenters",
    "implementationCenters",
    "behaviorCenters",
    "representationCenters",
    "usageCenters",
    "implementing",
    "behaving",
    "representing",
    "using",
    "converting",
];

#[must_use]
pub fn project_workspace_matrix(
    context: &WorkspaceProjectionContext<'_>,
    metric: WorkspaceMatrixMetric,
) -> WorkspaceMatrixProjection {
    let (id, rows, columns, mut cells, metric_label) = match metric {
        WorkspaceMatrixMetric::PackageConceptRoles => {
            let active_rows: Vec<&WorkspacePackageConceptRoleSummary> = context
                .concepts
                .package_roles
                .iter()
                .filter(|r| r.declared_concepts > 0 || r.participating.total > 0)
                .collect();
            let mut cells = Vec::new();
            for row in &active_rows {
                let vals: [(&str, usize); 11] = [
                    ("declared", row.declared_concepts),
                    ("semanticCenters", row.semantic_centers),
                    ("implementationCenters", row.implementation_centers),
                    ("behaviorCenters", row.behavior_centers),
                    ("representationCenters", row.representation_centers),
                    ("usageCenters", row.usage_centers),
                    ("implementing", row.participating.implementing),
                    ("behaving", row.participating.behaving),
                    ("representing", row.participating.representing),
                    ("using", row.participating.using),
                    ("converting", row.participating.converting),
                ];
                for (col, val) in vals {
                    if val > 0 {
                        cells.push(WorkspaceMatrixCell {
                            column: col.to_owned(),
                            entity_ids: None,
                            row: row.package.clone(),
                            value: val,
                        });
                    }
                }
            }
            let columns: Vec<ProjectionAxisEntity> = ROLE_COLUMNS
                .iter()
                .map(|&c| ProjectionAxisEntity {
                    id: c.to_owned(),
                    kind: "role".to_owned(),
                    label: c.to_owned(),
                })
                .collect();
            let rows = axis(
                active_rows.into_iter().map(|r| r.package.clone()),
                "package",
            );
            (
                "package-concept-roles".to_owned(),
                rows,
                columns,
                cells,
                "distinct concepts per package and role".to_owned(),
            )
        }
        WorkspaceMatrixMetric::PackageDirection { metric: role } => {
            let dirs: Vec<ConceptDirectionProjection> = context
                .concepts
                .directions
                .iter()
                .map(project_direction)
                .filter(|d| d.role == role)
                .collect();
            let cells: Vec<WorkspaceMatrixCell> = dirs
                .iter()
                .map(|d| WorkspaceMatrixCell {
                    column: d.to.clone(),
                    entity_ids: Some(d.concepts.clone()),
                    row: d.from.clone(),
                    value: d.count,
                })
                .collect();
            let rows = axis(dirs.iter().map(|d| d.from.clone()), "package");
            let columns = axis(dirs.iter().map(|d| d.to.clone()), "package");
            (
                format!("package-direction:{}", role.as_str()),
                rows,
                columns,
                cells,
                format!(
                    "concepts declared in row and {} in column",
                    role.past_participle()
                ),
            )
        }
        WorkspaceMatrixMetric::BoundaryConceptLoad {
            metric: load_metric,
        } => {
            let boundaries = &context.workspace.boundaries.boundaries;
            let cells: Vec<WorkspaceMatrixCell> = boundaries
                .iter()
                .filter_map(|b| {
                    let load = context.load_by_boundary.get(b.id.as_str()).copied();
                    let edge = context.edge_by_id.get(b.id.as_str()).copied();
                    let (value, entity_ids) = match load_metric {
                        BoundaryLoadMetric::Concepts => (
                            load.map_or(0, |l| l.concept_count),
                            Some(load.map(|l| l.concepts.clone()).unwrap_or_default()),
                        ),
                        BoundaryLoadMetric::ImportSites => (b.import_sites, None),
                        BoundaryLoadMetric::ModuleEdges => (b.module_edges, None),
                        BoundaryLoadMetric::SeveredPairs => {
                            (edge.map_or(0, |e| e.severed_pairs), None)
                        }
                        BoundaryLoadMetric::Behavior => {
                            (load.map_or(0, |l| l.roles.behavior), None)
                        }
                        BoundaryLoadMetric::Implementation => {
                            (load.map_or(0, |l| l.roles.implementation), None)
                        }
                        BoundaryLoadMetric::Representation => {
                            (load.map_or(0, |l| l.roles.representation), None)
                        }
                        BoundaryLoadMetric::SemanticUse => {
                            (load.map_or(0, |l| l.roles.semantic_use), None)
                        }
                        BoundaryLoadMetric::Conversion => {
                            (load.map_or(0, |l| l.roles.conversion), None)
                        }
                    };
                    (value > 0).then(|| WorkspaceMatrixCell {
                        column: b.to.clone(),
                        entity_ids,
                        row: b.from.clone(),
                        value,
                    })
                })
                .collect();
            let rows = axis(boundaries.iter().map(|b| b.from.clone()), "package");
            let columns = axis(boundaries.iter().map(|b| b.to.clone()), "package");
            (
                format!("boundary-concept-load:{}", load_metric.as_str()),
                rows,
                columns,
                cells,
                format!("{} on the row→column boundary", load_metric.as_str()),
            )
        }
        WorkspaceMatrixMetric::Review { metric: rev_metric } => {
            let reviews = project_all_reviews(context);
            let mut cells_by_key: BTreeMap<(String, String), WorkspaceMatrixCell> = BTreeMap::new();
            for review in reviews {
                let counted = match rev_metric {
                    ReviewMatrixMetric::Reviewed => true,
                    ReviewMatrixMetric::CredibleAlternatives => {
                        review.disposition == ArchitecturalReviewDisposition::CredibleAlternative
                    }
                    ReviewMatrixMetric::DominatedBaselines => review.baseline_dominated,
                    ReviewMatrixMetric::PreserveCurrent => {
                        review.disposition == ArchitecturalReviewDisposition::PreserveCurrent
                    }
                    ReviewMatrixMetric::InsufficientEvidence => {
                        review.disposition == ArchitecturalReviewDisposition::InsufficientEvidence
                    }
                };
                if !counted {
                    continue;
                }
                let column = review
                    .gravity_center
                    .unwrap_or_else(|| "(no gravity center)".to_owned());
                let key = (review.declared_package.clone(), column.clone());
                let cell = cells_by_key
                    .entry(key)
                    .or_insert_with(|| WorkspaceMatrixCell {
                        column,
                        entity_ids: Some(Vec::new()),
                        row: review.declared_package,
                        value: 0,
                    });
                cell.value += 1;
                if let Some(ids) = cell.entity_ids.as_mut() {
                    ids.push(review.concept_id);
                }
            }
            let cells: Vec<WorkspaceMatrixCell> = cells_by_key
                .into_values()
                .map(|mut cell| {
                    if let Some(ids) = cell.entity_ids.as_mut() {
                        *ids = sorted_unique(ids.drain(..));
                    }
                    cell
                })
                .collect();
            let rows = axis(cells.iter().map(|c| c.row.clone()), "package");
            let columns = axis(cells.iter().map(|c| c.column.clone()), "package");
            (
                format!("review:{}", rev_metric.as_str()),
                rows,
                columns,
                cells,
                format!(
                    "{} reviews: declared package (row) vs gravity center (column)",
                    rev_metric.as_str()
                ),
            )
        }
    };

    cells.sort_by(|a, b| a.row.cmp(&b.row).then_with(|| a.column.cmp(&b.column)));
    WorkspaceMatrixProjection {
        cells,
        columns,
        coverage: projection_coverage(context),
        id,
        metric,
        metric_label,
        rows,
    }
}
