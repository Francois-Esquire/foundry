pub mod domains;
pub mod facets;
pub mod policy;
pub mod rules;
pub mod workspace;

pub use domains::{DomainDeclaration, DomainError, FlatDomain, flatten_domains, validate_domains};
pub use facets::{FacetError, covers, validate_facet};
pub use policy::{ANALYSIS_POLICY_VERSION, AnalysisPolicy, WORKSPACE_INTELLIGENCE_POLICY_VERSION};
pub use rules::{
    Rule, RuleEffect, RuleError, RuleOperator, RulePermission, RulePermits, RuleRefusal,
    canonical_rules, permits, rule_fingerprint, validate_rules,
};
pub use workspace::{HistoryConfig, HistoryStrategy, WorkspaceConfig};
