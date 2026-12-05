use serde::{Deserialize, Serialize};

use crate::config::policy::WorkspaceGraphPolicy;

use super::concepts::{
    WorkspaceConceptIntelligence, WorkspaceConceptsPolicy, analyze_workspace_concepts_with_policy,
};
use super::graph::{
    WORKSPACE_INTELLIGENCE_POLICY_VERSION, WorkspaceGraphAnalysis,
    analyze_workspace_graph_from_report_with_policy,
};
use super::ingest::WorkspaceReport;
use super::patterns::{
    WorkspaceArchitecturalPatterns, WorkspacePatternsPolicy, analyze_workspace_patterns_with_policy,
};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceIntelligence {
    pub concepts: WorkspaceConceptIntelligence,
    pub graph: WorkspaceGraphAnalysis,
    pub patterns: WorkspaceArchitecturalPatterns,
    pub policy_version: u32,
}

#[must_use]
pub fn analyze_workspace_intelligence(
    workspace: &WorkspaceReport,
    graph_policy: &WorkspaceGraphPolicy,
) -> WorkspaceIntelligence {
    analyze_workspace_intelligence_with_policies(
        workspace,
        graph_policy,
        &WorkspaceConceptsPolicy::default(),
        &WorkspacePatternsPolicy::default(),
    )
}

#[must_use]
pub fn analyze_workspace_intelligence_with_policies(
    workspace: &WorkspaceReport,
    graph_policy: &WorkspaceGraphPolicy,
    concepts_policy: &WorkspaceConceptsPolicy,
    patterns_policy: &WorkspacePatternsPolicy,
) -> WorkspaceIntelligence {
    let graph = analyze_workspace_graph_from_report_with_policy(workspace, graph_policy);
    let concepts = analyze_workspace_concepts_with_policy(workspace, &graph, concepts_policy);
    let patterns =
        analyze_workspace_patterns_with_policy(workspace, &graph, &concepts, patterns_policy);
    WorkspaceIntelligence {
        concepts,
        graph,
        patterns,
        policy_version: WORKSPACE_INTELLIGENCE_POLICY_VERSION,
    }
}

#[must_use]
pub fn analyze_workspace(
    mut workspace: WorkspaceReport,
    graph_policy: &WorkspaceGraphPolicy,
) -> WorkspaceReport {
    let intelligence = analyze_workspace_intelligence(&workspace, graph_policy);
    workspace.intelligence = Some(intelligence);
    workspace
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::ingest::{
        ingest_workspace_reports, test_fixtures::three_package_surface_reports,
    };

    #[test]
    fn computes_and_attaches_full_workspace_intelligence() {
        let ingested = ingest_workspace_reports(&three_package_surface_reports());
        let policy = WorkspaceGraphPolicy::default();
        let intelligence = analyze_workspace_intelligence(&ingested, &policy);

        assert_eq!(
            intelligence.policy_version,
            WORKSPACE_INTELLIGENCE_POLICY_VERSION
        );
        assert_eq!(intelligence.graph.summary.packages, 3);
        assert_eq!(intelligence.concepts.summary.concepts, 1);
        assert_eq!(intelligence.patterns.packages.len(), 3);

        let enriched = analyze_workspace(ingested, &policy);
        assert!(enriched.intelligence.is_some());

        let json = serde_json::to_value(&enriched).expect("serialize WorkspaceReport");
        assert_eq!(json["workspaceSchemaVersion"], 7);
        assert_eq!(
            json["intelligence"]["policyVersion"],
            WORKSPACE_INTELLIGENCE_POLICY_VERSION
        );
        assert!(json["intelligence"]["graph"].is_object());
        assert!(json["intelligence"]["concepts"].is_object());
        assert!(json["intelligence"]["patterns"].is_object());
    }
}
