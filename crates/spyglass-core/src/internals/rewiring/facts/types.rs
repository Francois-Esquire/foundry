use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::internals::composition::{CompositionRoleKind, ImportUses};
use crate::internals::locality::DeclarationPlacement;
use crate::internals::primitives::{ArchitecturalRole, ArchitecturalScopeClass};
use crate::internals::responsibilities::{
    ResponsibilityAmbiguityReason, ResponsibilityModuleStatus,
};
use crate::internals::topology::{ConceptRelationshipKind, InternalPackageRef};

use super::policy::InternalRewiringReportPolicy;

pub const INTERNAL_REWIRING_SCHEMA_VERSION: u32 = 1;

pub const CONTRACT_FAMILY: [ArchitecturalRole; 7] = [
    ArchitecturalRole::Contract,
    ArchitecturalRole::Type,
    ArchitecturalRole::Representation,
    ArchitecturalRole::Identifier,
    ArchitecturalRole::Configuration,
    ArchitecturalRole::Schema,
    ArchitecturalRole::Constant,
];

pub const EXECUTABLE_ROLES: [ArchitecturalRole; 5] = [
    ArchitecturalRole::Factory,
    ArchitecturalRole::Adapter,
    ArchitecturalRole::Implementation,
    ArchitecturalRole::Behavior,
    ArchitecturalRole::Utility,
];

pub const STRUCTURAL_ROLES: [ArchitecturalRole; 3] = [
    ArchitecturalRole::Contract,
    ArchitecturalRole::Adapter,
    ArchitecturalRole::Implementation,
];

pub const HOSTABLE_ROLES: [ArchitecturalRole; 8] = [
    ArchitecturalRole::Contract,
    ArchitecturalRole::Type,
    ArchitecturalRole::Representation,
    ArchitecturalRole::Identifier,
    ArchitecturalRole::Configuration,
    ArchitecturalRole::Schema,
    ArchitecturalRole::Constant,
    ArchitecturalRole::Utility,
];

pub const RELATIONSHIP_KINDS: [ConceptRelationshipKind; 8] = [
    ConceptRelationshipKind::Implements,
    ConceptRelationshipKind::Extends,
    ConceptRelationshipKind::Alias,
    ConceptRelationshipKind::TypeReference,
    ConceptRelationshipKind::ParameterType,
    ConceptRelationshipKind::ReturnType,
    ConceptRelationshipKind::PropertyType,
    ConceptRelationshipKind::Constructs,
];

crate::wire_enum! {
    ord
    pub enum InternalRewiringScenarioKind {
        PreserveCurrent = "preserve-current",
        DemotePrimitive = "demote-primitive",
        ColocatePrimitive = "colocate-primitive",
        PromotePrimitive = "promote-primitive",
        SplitModuleByResponsibility = "split-module-by-responsibility",
        SplitModuleByRole = "split-module-by-role",
        AlignWithConvention = "align-with-convention",
        FormalizeCrossResponsibilityContract = "formalize-cross-responsibility-contract",
        FormalizeResponsibilitySurface = "formalize-responsibility-surface",
        RedirectInternalDependency = "redirect-internal-dependency",
        CollapseIndirection = "collapse-indirection",
        PreservePackagePrimitive = "preserve-package-primitive",
        PreserveCompositionRoot = "preserve-composition-root",
        PreserveCrossResponsibilityContract = "preserve-cross-responsibility-contract",
    }
}

impl InternalRewiringScenarioKind {
    #[must_use]
    pub const fn kind_index(self) -> usize {
        match self {
            Self::PreserveCurrent => 0,
            Self::DemotePrimitive => 1,
            Self::ColocatePrimitive => 2,
            Self::PromotePrimitive => 3,
            Self::SplitModuleByResponsibility => 4,
            Self::SplitModuleByRole => 5,
            Self::AlignWithConvention => 6,
            Self::FormalizeCrossResponsibilityContract => 7,
            Self::FormalizeResponsibilitySurface => 8,
            Self::RedirectInternalDependency => 9,
            Self::CollapseIndirection => 10,
            Self::PreservePackagePrimitive => 11,
            Self::PreserveCompositionRoot => 12,
            Self::PreserveCrossResponsibilityContract => 13,
        }
    }

    #[must_use]
    pub const fn is_preserving(self) -> bool {
        matches!(
            self,
            Self::PreserveCurrent
                | Self::PreservePackagePrimitive
                | Self::PreserveCompositionRoot
                | Self::PreserveCrossResponsibilityContract
        )
    }

    #[must_use]
    pub const fn definition(self) -> &'static str {
        match self {
            Self::AlignWithConvention => {
                "symbols placed against a strong dedicated-role-module convention of their role and scope; place them in a dedicated-role module of the same scope"
            }
            Self::CollapseIndirection => {
                "a thin intermediary with one consumer, one or more providers, no contract, and no concept; let the consumer depend on the providers"
            }
            Self::ColocatePrimitive => {
                "a responsibility-local symbol declared in an unresolved module; place it within the responsibility it serves"
            }
            Self::DemotePrimitive => {
                "a responsibility-local symbol declared in a module placed in another responsibility; place it within the responsibility it serves"
            }
            Self::FormalizeCrossResponsibilityContract => {
                "contract-family symbols consumed across a responsibility relationship while declared beside behavior; expose them through an explicit contract surface of the owning responsibility"
            }
            Self::FormalizeResponsibilitySurface => {
                "one responsibility reaching several deep modules of another; expose a coherent internal surface of the target responsibility"
            }
            Self::PreserveCompositionRoot => {
                "a module whose role is wiring several responsibilities; keep it, and keep its breadth"
            }
            Self::PreserveCrossResponsibilityContract => {
                "a contract-family symbol shared by a few responsibilities and owned by one of them or by a hub; keep it"
            }
            Self::PreserveCurrent => "the baseline for every subject with a scenario",
            Self::PreservePackagePrimitive => {
                "a package-wide symbol; keep its broad scope where it is"
            }
            Self::PromotePrimitive => {
                "a cross-responsibility or package-wide symbol declared inside one placed responsibility; place it at the scope its consumers span"
            }
            Self::RedirectInternalDependency => {
                "the consumer edges that would follow a placement scenario: the same symbols, imported from their responsibility"
            }
            Self::SplitModuleByResponsibility => {
                "a mixed-scope module; separate its responsibility-local groups, keeping cross-responsibility and package-wide groups together"
            }
            Self::SplitModuleByRole => {
                "a mixed-role, single-scope module in a package that separates those roles elsewhere; group its exported symbols by role"
            }
        }
    }

    #[must_use]
    pub const fn eligibility_rule(self) -> &'static str {
        match self {
            Self::AlignWithConvention => {
                "an exception to a dedicated-role-module convention (single qualifying value) whose support is at least the ratio times its exceptions; the declaring module is not itself a split subject for that role"
            }
            Self::CollapseIndirection => {
                "a primary module with one consumer, at least one provider, few exports, little behavior, no declared concept, no cycle, and no contract, adapter, or implementation role"
            }
            Self::ColocatePrimitive => {
                "scope responsibility-local; declaring module unresolved; consumer evidence complete or partial"
            }
            Self::DemotePrimitive => {
                "scope responsibility-local; declaring module assigned or attached to a different responsibility; consumer evidence complete or partial"
            }
            Self::FormalizeCrossResponsibilityContract => {
                "a responsibility relationship carrying at least the minimum contract-family symbols declared in modules that also export behavior"
            }
            Self::FormalizeResponsibilitySurface => {
                "a responsibility relationship reaching at least the minimum distinct target modules with at least the minimum symbols"
            }
            Self::PreserveCompositionRoot => "meets every composition-root criterion",
            Self::PreserveCrossResponsibilityContract => {
                "scope cross-responsibility; contract-family role; declared in an unresolved module, a dedicated-role module, or a consuming responsibility"
            }
            Self::PreserveCurrent => "any subject with at least one other scenario",
            Self::PreservePackagePrimitive => "scope package-wide",
            Self::PromotePrimitive => {
                "scope cross-responsibility or package-wide; declaring module placed; at least two consumer responsibilities other than the declaring one"
            }
            Self::RedirectInternalDependency => {
                "an eligible demote or colocate scenario with at least one consumer edge"
            }
            Self::SplitModuleByResponsibility => {
                "module mixed-scope; at least one responsibility-local group at or above the minimum group size"
            }
            Self::SplitModuleByRole => {
                "module mixed-role with one scope group; at least two role groups at or above the minimum; an observed dedicated-role-module convention for one of those roles at that scope"
            }
        }
    }
}

crate::wire_enum! {
    ord
    pub enum ScenarioSubjectKind {
        SymbolGroup = "symbol-group",
        Module = "module",
        ResponsibilityRelationship = "responsibility-relationship",
        InternalDependency = "internal-dependency",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CandidateSource {
    DeclaredOutsideServedResponsibility,
    DeclaredInUnresolvedModule,
    CrossResponsibility,
    PackageWide,
    MixedScope,
    MixedRole,
    CompositionRoot,
    WideDependent,
    ConventionOutlier,
    DeepResponsibilityDependency,
    ContractBesideImplementation,
    Indirection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum LocalityRelation {
    DeclaredInServingResponsibility,
    DeclaredOutsideServingResponsibility,
    DeclaredInUnresolvedModule,
    DeclaredInOneServingResponsibility,
    DeclaredAtSharedScope,
    NotApplicable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProposedScope {
    Unchanged,
    ResponsibilityLocal,
    CrossResponsibility,
    PackageWide,
    DedicatedRoleModules,
    ResponsibilitySurface,
    CrossResponsibilitySurface,
    DirectDependency,
}

crate::wire_enum! {
    ord
    pub enum TargetEvidence {
        SameResponsibility = "same-responsibility",
        OnlyModuleInResponsibility = "only-module-in-responsibility",
        DedicatedRoleModule = "dedicated-role-module",
        MatchingConvention = "matching-convention",
        SameConcept = "same-concept",
        ExistingHub = "existing-hub",
    }
}

crate::wire_enum! {
    ord
    pub enum ConventionAlignment {
        MatchesConvention = "matches-convention",
        DiffersFromConvention = "differs-from-convention",
        CompetingConvention = "competing-convention",
        NoApplicableConvention = "no-applicable-convention",
    }
}

crate::wire_enum! {
    ord
    pub enum CycleOutcome {
        None = "none",
        Unchanged = "unchanged",
        MembershipRemoved = "membership-removed",
        PotentialNewCycle = "potential-new-cycle",
    }
}

crate::wire_enum! {
    ord
    pub enum ClosureRelationship {
        Annotation = "annotation",
        TypeQuery = "type-query",
        Callee = "callee",
        Alias = "alias",
        Constructs = "constructs",
        Extends = "extends",
        Implements = "implements",
        ParameterType = "parameter-type",
        PropertyType = "property-type",
        ReturnType = "return-type",
        TypeReference = "type-reference",
    }
}

impl From<ConceptRelationshipKind> for ClosureRelationship {
    fn from(kind: ConceptRelationshipKind) -> Self {
        match kind {
            ConceptRelationshipKind::Alias => Self::Alias,
            ConceptRelationshipKind::Constructs => Self::Constructs,
            ConceptRelationshipKind::Extends => Self::Extends,
            ConceptRelationshipKind::Implements => Self::Implements,
            ConceptRelationshipKind::ParameterType => Self::ParameterType,
            ConceptRelationshipKind::PropertyType => Self::PropertyType,
            ConceptRelationshipKind::ReturnType => Self::ReturnType,
            ConceptRelationshipKind::TypeReference => Self::TypeReference,
        }
    }
}

crate::wire_enum! {
    ord
    pub enum ClosureSize {
        Independent = "independent",
        Small = "small",
        Large = "large",
        Unresolved = "unresolved",
    }
}

impl ClosureSize {
    #[must_use]
    pub const fn order_index(self) -> usize {
        match self {
            Self::Independent => 0,
            Self::Small => 1,
            Self::Large => 2,
            Self::Unresolved => 3,
        }
    }
}

crate::wire_enum! {
    pub enum ClosureBlockerReason {
        SharedModuleLocalDependency = "shared-module-local-dependency",
        ReverseDependency = "reverse-dependency",
    }
}

crate::wire_enum! {
    ord
    pub enum RewiringPreservation {
        SymbolIdentity = "symbol-identity",
        ModuleIdentity = "module-identity",
        ResponsibilityOwnership = "responsibility-ownership",
        PackageWideScope = "package-wide-scope",
        CrossResponsibilityContract = "cross-responsibility-contract",
        CompositionRole = "composition-role",
        PublicExposure = "public-exposure",
        CycleAtomicity = "cycle-atomicity",
    }
}

crate::wire_enum! {
    ord
    pub enum ScenarioUncertaintyReason {
        UnresolvedConsumers = "unresolved-consumers",
        PackagePublicExternalImpact = "package-public-external-impact",
        NamespaceIdentityGap = "namespace-identity-gap",
        CompositionRoleUnclear = "composition-role-unclear",
        MovementClosureIncomplete = "movement-closure-incomplete",
        LargeClosure = "large-closure",
        ClosureBlocked = "closure-blocked",
        ClosureCrossesGroups = "closure-crosses-groups",
        CycleMembership = "cycle-membership",
        CompositionRootMembership = "composition-root-membership",
        TargetModuleUnresolved = "target-module-unresolved",
        InternalAnchorsUnavailable = "internal-anchors-unavailable",
    }
}

impl ScenarioUncertaintyReason {
    #[must_use]
    pub const fn order_index(self) -> usize {
        match self {
            Self::UnresolvedConsumers => 0,
            Self::PackagePublicExternalImpact => 1,
            Self::NamespaceIdentityGap => 2,
            Self::CompositionRoleUnclear => 3,
            Self::MovementClosureIncomplete => 4,
            Self::LargeClosure => 5,
            Self::ClosureBlocked => 6,
            Self::ClosureCrossesGroups => 7,
            Self::CycleMembership => 8,
            Self::CompositionRootMembership => 9,
            Self::TargetModuleUnresolved => 10,
            Self::InternalAnchorsUnavailable => 11,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EdgeBoundaryClass {
    Within,
    Cross,
    Unresolved,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewiringCompositionEvidence {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ambiguity: Option<ResponsibilityAmbiguityReason>,
    pub behavior_mass: usize,
    pub composition_root: bool,
    pub declared_symbols: usize,
    pub evidence: Vec<String>,
    pub exported_symbols: usize,
    pub fan_in: usize,
    pub fan_out: usize,
    pub module: String,
    pub provided_symbols: usize,
    pub responsibilities: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,
    pub roles: Vec<CompositionRoleKind>,
    pub status: ResponsibilityModuleStatus,
    pub unresolved_targets: usize,
    pub wired_responsibilities: Vec<String>,
    pub wiring: ImportUses,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioEdgeRef {
    pub source: String,
    pub target: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioRelationshipRef {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioSubject {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edges: Option<Vec<ScenarioEdgeRef>>,
    pub key: String,
    pub kind: ScenarioSubjectKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relationship: Option<ScenarioRelationshipRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub symbol_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeGroup {
    pub key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,
    pub roles: BTreeMap<ArchitecturalRole, usize>,
    pub scope: ArchitecturalScopeClass,
    pub symbol_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleGroup {
    pub role: ArchitecturalRole,
    pub symbol_ids: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentDependencyInfo {
    pub edges: usize,
    pub symbols: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentRelationshipInfo {
    pub module_edges: usize,
    pub symbol_flow: usize,
    pub source_modules: usize,
    pub target_modules: usize,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentArrangement {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub composition_roles: Option<Vec<CompositionRoleKind>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumer_modules: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub consumer_responsibilities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependency: Option<CurrentDependencyInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locality: Option<LocalityRelation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub module_status: Option<ResponsibilityModuleStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub placements: Option<BTreeMap<DeclarationPlacement, usize>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relationship: Option<CurrentRelationshipInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role_groups: Option<Vec<RoleGroup>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub roles: Option<BTreeMap<ArchitecturalRole, usize>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<ArchitecturalScopeClass>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope_groups: Option<Vec<ScopeGroup>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unresolved_consumers: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateModuleRef {
    pub module: String,
    pub evidence: Vec<TargetEvidence>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedCollapse {
    pub intermediary: String,
    pub consumer: String,
    pub providers: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedRedirect {
    pub source: String,
    pub target: String,
    pub symbol_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedSurface {
    pub responsibility: String,
    pub consumer_modules: Vec<String>,
    pub deep_modules: Vec<String>,
    pub symbol_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ProposedSeparated {
    ScopeGroups(Vec<ScopeGroup>),
    RoleGroups(Vec<RoleGroup>),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProposedArrangement {
    pub candidate_modules: Vec<CandidateModuleRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub collapse: Option<ProposedCollapse>,
    pub exact_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub redirect: Option<Vec<ProposedRedirect>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remainder: Option<Vec<ScopeGroup>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,
    pub scope: ProposedScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub separated: Option<ProposedSeparated>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub surface: Option<ProposedSurface>,
}

impl ProposedArrangement {
    #[must_use]
    pub fn deferred(scope: ProposedScope) -> Self {
        Self {
            candidate_modules: Vec::new(),
            collapse: None,
            exact_path: "deferred".to_owned(),
            redirect: None,
            remainder: None,
            responsibility: None,
            scope,
            separated: None,
            surface: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeforeAfter {
    pub after: usize,
    pub before: usize,
}

impl BeforeAfter {
    #[must_use]
    pub const fn same(value: usize) -> Self {
        Self {
            after: value,
            before: value,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionEffects {
    pub alignment: ConventionAlignment,
    pub convention_ids: Vec<String>,
}

impl ConventionEffects {
    #[must_use]
    pub fn none() -> Self {
        Self {
            alignment: ConventionAlignment::NoApplicableConvention,
            convention_ids: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CycleEffects {
    pub membership: Vec<String>,
    pub outcome: CycleOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleFanEffect {
    pub module: String,
    pub fan_in: BeforeAfter,
    pub fan_out: BeforeAfter,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyEffects {
    pub edges_removed: usize,
    pub edges_added: usize,
    pub edges_retargeted: usize,
    pub modules: Vec<ModuleFanEffect>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deep_imports: Option<BeforeAfter>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalityEffects {
    pub symbols: usize,
    pub before: LocalityRelation,
    pub after: LocalityRelation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleCompositionEffects {
    pub module: String,
    pub scope_groups: BeforeAfter,
    pub role_groups: BeforeAfter,
    pub modules: BeforeAfter,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResponsibilityBoundaryEffects {
    pub within_edges: BeforeAfter,
    pub cross_edges: BeforeAfter,
    pub unresolved_edges: BeforeAfter,
    pub crossing_symbols: BeforeAfter,
    pub responsibilities_touched: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalRewiringEffects {
    pub conventions: ConventionEffects,
    pub cycles: CycleEffects,
    pub dependencies: DependencyEffects,
    pub locality: LocalityEffects,
    pub module_composition: ModuleCompositionEffects,
    pub responsibility_boundaries: ResponsibilityBoundaryEffects,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosureBlocker {
    pub symbol_id: String,
    pub reason: ClosureBlockerReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosureDependency {
    pub symbol_id: String,
    pub relationships: Vec<ClosureRelationship>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolMovementClosure {
    pub blockers: Vec<ClosureBlocker>,
    pub optional: Vec<ClosureDependency>,
    pub required: Vec<ClosureDependency>,
    pub size: ClosureSize,
    pub subject: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioUncertainty {
    pub detail: String,
    pub reason: ScenarioUncertaintyReason,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioProvenance {
    pub locality: Vec<String>,
    pub primitives: Vec<String>,
    pub responsibilities: Vec<String>,
    pub topology: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioRationale {
    pub sources: Vec<CandidateSource>,
    pub facts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalRewiringScenario {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub closure: Option<SymbolMovementClosure>,
    pub current: CurrentArrangement,
    pub effects: InternalRewiringEffects,
    pub id: String,
    pub kind: InternalRewiringScenarioKind,
    pub preservations: Vec<RewiringPreservation>,
    pub proposed: ProposedArrangement,
    pub provenance: ScenarioProvenance,
    pub rationale: ScenarioRationale,
    pub subject: ScenarioSubject,
    pub uncertainties: Vec<ScenarioUncertainty>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioEligibility {
    pub eligible: bool,
    pub missing_evidence: Vec<String>,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioCandidate {
    pub eligibility: ScenarioEligibility,
    pub kind: InternalRewiringScenarioKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scenario_id: Option<String>,
    pub source: CandidateSource,
    pub subject: ScenarioSubject,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScenarioFamily {
    pub preservation_only: bool,
    pub scenario_ids: Vec<String>,
    pub subject: ScenarioSubject,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateCounts {
    pub total: usize,
    pub eligible: usize,
    pub ineligible: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WideDependentCounts {
    pub total: usize,
    pub roots: usize,
    pub unclear: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompositionSummary {
    pub modules: usize,
    pub by_role: BTreeMap<String, usize>,
    pub roots: usize,
    pub wide_dependents: WideDependentCounts,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectsSummary {
    pub cross_edges_reduced: usize,
    pub cross_edges_increased: usize,
    pub unresolved_edges_reduced: usize,
    pub local_declarations_moved: usize,
    pub package_wide_preserved: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FamilySummaryCounts {
    pub total: usize,
    pub with_alternatives: usize,
    pub preservation_only: usize,
    pub insufficient_evidence: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalRewiringSummary {
    pub by_kind: BTreeMap<InternalRewiringScenarioKind, usize>,
    pub by_preservation: BTreeMap<RewiringPreservation, usize>,
    pub by_subject_kind: BTreeMap<ScenarioSubjectKind, usize>,
    pub by_uncertainty: BTreeMap<ScenarioUncertaintyReason, usize>,
    pub candidates: CandidateCounts,
    pub closures: BTreeMap<ClosureSize, usize>,
    pub composition: CompositionSummary,
    pub conventions: BTreeMap<ConventionAlignment, usize>,
    pub cycles: BTreeMap<CycleOutcome, usize>,
    pub effects: EffectsSummary,
    pub families: FamilySummaryCounts,
    pub scenarios: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalRewiringReport {
    pub candidates: Vec<ScenarioCandidate>,
    pub composition: Vec<RewiringCompositionEvidence>,
    pub families: Vec<ScenarioFamily>,
    pub limitations: Vec<String>,
    pub package: InternalPackageRef,
    pub policy: InternalRewiringReportPolicy,
    pub scenarios: Vec<InternalRewiringScenario>,
    pub schema_version: u32,
    pub summary: InternalRewiringSummary,
}
