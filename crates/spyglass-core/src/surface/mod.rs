pub mod boundary_interactions;
pub mod dependencies;
pub mod gravity;
pub mod opportunities;
pub mod pressure;
pub mod profile;

pub use boundary_interactions::{
    BoundaryInteraction, BoundaryInteractionInput, BoundaryInteractionReport,
    BoundaryInteractionSummary, BoundarySurfaceSymbol, OutgoingImportSite, UsageNamespace,
    analyze_boundary_interactions,
};
pub use dependencies::{
    PackageConsumer, PackageDependency, PackageShapeSignal, SurfaceDependencies,
};
pub use gravity::{
    Condensation, DirectedGraph, GravityMetrics, TarjanArticulation, articulation_points, condense,
    longest_path_lengths, measure_gravity,
};
pub use opportunities::{
    FailedGate, IneligibleOperation, Opportunity, OpportunityCaution, ReductionOperation,
};
pub use pressure::{
    ArchitecturalIntentProfile, BoundaryPressureShape, BoundaryPressureSignal, EvidenceValue,
    PressureDimension, PressureEvidence, PressureScope, StructuralPressureInput,
    StructuralPressureKind, StructuralPressureResult, StructuralPressureSignal,
    analyze_structural_pressure,
};
pub use profile::ArchitecturalProfileSignal;
