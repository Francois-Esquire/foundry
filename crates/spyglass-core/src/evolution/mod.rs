pub mod churn;
pub mod coupling;
pub mod git_log;
pub mod hotspots;
pub mod pressure;
pub mod radius;

pub use churn::{
    AvailableGitHistory, ChurnReport, ChurnReportData, EligibleCommit, EvolutionTarget, GitHistory,
    GitHistoryUnavailableReason, ModuleDependencyEdge, WorkspaceModuleGraph, analyze_churn,
    collect_eligible_commits,
};
pub use coupling::{
    ChangeCouplingPair, ChangeCouplingReport, ChangeCouplingReportData, CouplingContext,
    CouplingScope, StaticPathRelation, StaticRelation, analyze_change_coupling,
    coupling_context_of,
};
pub use git_log::{
    CommitComposition, GitCommit, GitFileChange, classify_commit_composition, parse_git_log,
    resolve_rename_aliases,
};
pub use hotspots::{FileHotspot, HotspotSignal};
pub use pressure::{
    ArchitecturalTension, ArchitecturalTensionKind, EvolutionaryPressureInput,
    EvolutionaryPressureKind, EvolutionaryPressureReport, EvolutionaryPressureReportData,
    EvolutionaryPressureSignal, analyze_evolutionary_pressure,
};
pub use radius::{
    ChangeRadiusReport, ChangeRadiusReportData, CommitRadius, PackageCombination,
    analyze_change_radius,
};
