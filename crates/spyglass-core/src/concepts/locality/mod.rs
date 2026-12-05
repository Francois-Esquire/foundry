mod assess;
mod traversal;
mod types;

#[cfg(test)]
mod tests;

pub use assess::{analyze_concept_behavioral_locality, assess_locality};
pub use types::{
    BehaviorRole, BehavioralLocalityCaution, BehavioralLocalityCautionKind,
    BehavioralLocalityModifier, BehavioralLocalityPolicy, BehavioralLocalityShape,
    BehavioralLocalityShapeResult, ConceptBehaviorConcentration, ConceptBehaviorCoupling,
    ConceptBehaviorHotspot, ConceptBehaviorMap, ConceptBehaviorModule, ConceptBehaviorPackage,
    ConceptBehaviorSpan, ConceptBehaviorTemporalContext, ConceptBehavioralLocality,
    ConceptBehavioralLocalityInput, ConceptBehavioralLocalityReport,
    ConceptBehavioralLocalitySummary, ConceptBoundaryEdge, ConceptChangeSurface, ConceptDistance,
    ConceptDistributionSlot, ConceptExternalCompanion, ConceptLocalityDistribution,
    ConceptReferenceHalo, ConceptTraversalContext, ConceptTraversalOrigin, LocalityFacts,
    ModuleEdgeInput, TemporalLocalityInput,
};
