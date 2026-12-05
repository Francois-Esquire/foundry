pub mod composition;
pub mod locality;
pub mod pipeline;
pub mod primitives;
pub mod responsibilities;
pub mod review;
pub mod rewiring;
pub mod topology;

pub use composition::{
    CompositionEvidence, CompositionRoleKind, ImportUses, ModuleCompositionInput,
    analyze_composition_roles,
};
pub use locality::{SymbolLocalityFinding, SymbolLocalityReport, analyze_symbol_locality};
pub use pipeline::{
    InternalAnalysisStage, PackageInternals, PackageInternalsPartial, analyze_internals_through,
    package_internals,
};
pub use primitives::{
    ArchitecturalRole, ArchitecturalRoleFinding, PrimitiveConventionReport, PrimitiveModuleFinding,
    analyze_primitive_conventions,
};
pub use responsibilities::{
    InternalResponsibilityReport, ResponsibilityAmbiguityReason, ResponsibilityJoinReason,
    ResponsibilityRegion, ResponsibilityRelationship, analyze_internal_responsibilities,
    responsibility_id,
};
pub use review::{
    FamilyReviewDisposition, PACKAGE_ARCHITECTURE_REVIEW_SCHEMA_VERSION, PackageArchitectureReview,
    ReviewedRewiringScenario, ScenarioFamilyReview, SubjectArchitectureReview,
    review_package_architecture, review_package_architecture_with_policy,
};
pub use rewiring::{
    INTERNAL_REWIRING_SCHEMA_VERSION, InternalRewiringPolicy, InternalRewiringReport,
    InternalRewiringScenario, InternalRewiringScenarioKind, RewiringCompositionEvidence,
    analyze_internal_rewiring, analyze_internal_rewiring_with_policy,
};
pub use topology::{
    InternalModuleRole, InternalPackageTopology, PackageLocalReport,
    analyze_internal_package_topology, path_region_of,
};
