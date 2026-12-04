use std::collections::BTreeMap;

use crate::workspace::ingest::WorkspaceReport;
use crate::workspace::intelligence::WorkspaceIntelligence;

use super::context::{WorkspaceProjectionContext, create_projection_context};
use super::graph::project_workspace_graph;
use super::matrix::project_workspace_matrix;
use super::overview::project_workspace_overview;
use super::package::project_workspace_package;
use super::pattern::list_workspace_patterns;
use super::rank::list_concept_directions;
use super::types::{
    BoundaryLoadMetric, ConceptDirectionFilter, PatternListFilter, ProjectionDetail,
    WORKSPACE_PROJECTION_SCHEMA_VERSION, WorkspaceGraphFilter, WorkspaceGraphPreset,
    WorkspaceMatrixKind, WorkspaceMatrixMetric, WorkspaceProjectionManifest,
    WorkspaceProjectionScope, WorkspaceProjections, WorkspaceQueryKind,
};

#[must_use]
pub fn workspace_projection_manifest(
    context: &WorkspaceProjectionContext<'_>,
) -> WorkspaceProjectionManifest {
    WorkspaceProjectionManifest {
        available_scopes: WorkspaceProjectionScope::ALL.to_vec(),
        matrices: WorkspaceMatrixKind::ALL.to_vec(),
        presets: WorkspaceGraphPreset::ALL.to_vec(),
        projection_schema_version: WORKSPACE_PROJECTION_SCHEMA_VERSION,
        query_capabilities: WorkspaceQueryKind::ALL.to_vec(),
        workspace_schema_version: context.workspace.workspace_schema_version,
    }
}

#[must_use]
pub fn build_all_projections(
    workspace: &WorkspaceReport,
    intelligence: &WorkspaceIntelligence,
) -> WorkspaceProjections {
    let context = create_projection_context(workspace, intelligence);
    let default_graph_filter = WorkspaceGraphFilter::default();

    let manifest = workspace_projection_manifest(&context);
    let overview = project_workspace_overview(&context);
    let package_roles =
        project_workspace_matrix(&context, WorkspaceMatrixMetric::PackageConceptRoles);
    let directions = list_concept_directions(&context, &ConceptDirectionFilter::default());
    let boundaries = project_workspace_matrix(
        &context,
        WorkspaceMatrixMetric::BoundaryConceptLoad {
            metric: BoundaryLoadMetric::Concepts,
        },
    );
    let dependency_graph = project_workspace_graph(
        &context,
        WorkspaceGraphPreset::DependencyTopology,
        &default_graph_filter,
    );
    let implementation_flow = project_workspace_graph(
        &context,
        WorkspaceGraphPreset::ImplementationFlow,
        &default_graph_filter,
    );
    let behavior_flow = project_workspace_graph(
        &context,
        WorkspaceGraphPreset::BehaviorFlow,
        &default_graph_filter,
    );
    let patterns = list_workspace_patterns(&context, &PatternListFilter::default());

    let mut packages = BTreeMap::new();
    for pkg in workspace
        .packages
        .packages
        .iter()
        .filter(|pkg| pkg.analyzed)
    {
        if let Some(proj) = project_workspace_package(&context, &pkg.id, ProjectionDetail::Standard)
        {
            packages.insert(pkg.id.clone(), proj);
        }
    }

    WorkspaceProjections {
        manifest,
        overview,
        package_roles,
        directions,
        boundaries,
        dependency_graph,
        implementation_flow,
        behavior_flow,
        patterns,
        packages,
    }
}
