mod assess;
mod generate;
mod types;

#[cfg(test)]
mod tests;

pub use assess::{analyze_concept_overlap, assess_overlap, sort_candidates};
pub use generate::{generate_overlap_pairs, name_affinity, name_tokens, stable_property_name};
pub use types::{
    COMMON_PROPERTY_NAMES, CONVERSION_WRAPPERS, ConceptAssignability, ConceptConversion,
    ConceptIdentity, ConceptNameAffinity, ConceptOverlapCandidate, ConceptOverlapDimension,
    ConceptOverlapDistributionContext, ConceptOverlapEvidence, ConceptOverlapEvidenceKind,
    ConceptOverlapEvidenceValue, ConceptOverlapGeneration, ConceptOverlapPolicy,
    ConceptOverlapReport, ConceptOverlapShape, ConceptOverlapSummary,
    ConceptOverlapTemporalContext, ConceptOverlapUsageContext, ConceptPropertyOverlap,
    ERROR_BASE_NAMES, GENERIC_TOKENS, OverlapConversionInput, OverlapDeclarationInput,
    OverlapFacts, OverlapPairPlan, OverlapPairStructuralInput, PairsGenerated, ProposedOverlapPair,
};
