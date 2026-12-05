use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::internals::locality::{DeclarationPlacement, SymbolDistributionShape, SymbolUsage};
use crate::internals::responsibilities::{
    ResponsibilityAmbiguityReason, ResponsibilityModuleStatus, ResponsibilitySymbolLocality,
};
use crate::internals::topology::{InternalPackageRef, SymbolKind};
use crate::lenses::file_roles::FileRoleEvidence;

pub const PRIMITIVE_CONVENTION_SCHEMA_VERSION: u32 = 1;
pub const DEFAULT_PRIMITIVES_TOP_CONVENTIONS: usize = 8;

crate::wire_enum! {
    ord
    pub enum ArchitecturalRole {
        Identifier = "identifier",
        Constant = "constant",
        Configuration = "configuration",
        Contract = "contract",
        Schema = "schema",
        Factory = "factory",
        Adapter = "adapter",
        Implementation = "implementation",
        Representation = "representation",
        Utility = "utility",
        Behavior = "behavior",
        Type = "type",
        Value = "value",
        Unknown = "unknown",
    }
}

impl ArchitecturalRole {
    pub const PRECEDENCE: [Self; 14] = [
        Self::Identifier,
        Self::Schema,
        Self::Configuration,
        Self::Constant,
        Self::Contract,
        Self::Adapter,
        Self::Factory,
        Self::Implementation,
        Self::Representation,
        Self::Utility,
        Self::Behavior,
        Self::Type,
        Self::Value,
        Self::Unknown,
    ];

    pub const PRIMITIVE_ROLES: [Self; 7] = [
        Self::Identifier,
        Self::Constant,
        Self::Configuration,
        Self::Contract,
        Self::Type,
        Self::Schema,
        Self::Utility,
    ];

    pub const EXECUTABLE_ROLES: [Self; 5] = [
        Self::Factory,
        Self::Adapter,
        Self::Implementation,
        Self::Behavior,
        Self::Utility,
    ];

    pub const TYPE_FAMILY: [Self; 6] = [
        Self::Contract,
        Self::Type,
        Self::Representation,
        Self::Identifier,
        Self::Configuration,
        Self::Schema,
    ];

    #[must_use]
    pub const fn precedence_index(self) -> usize {
        match self {
            Self::Identifier => 0,
            Self::Schema => 1,
            Self::Configuration => 2,
            Self::Constant => 3,
            Self::Contract => 4,
            Self::Adapter => 5,
            Self::Factory => 6,
            Self::Implementation => 7,
            Self::Representation => 8,
            Self::Utility => 9,
            Self::Behavior => 10,
            Self::Type => 11,
            Self::Value => 12,
            Self::Unknown => 13,
        }
    }

    #[must_use]
    pub const fn definition(self) -> &'static str {
        match self {
            Self::Adapter => "an implementation holding another local contract as a property type",
            Self::Behavior => "any other executable declaration",
            Self::Configuration => {
                "a constant object or array annotated with, or named as, a config, options, settings, or policy type; and the data-only type such a value is annotated with"
            }
            Self::Constant => {
                "an enum, or a const whose initializer is a literal, array, or object"
            }
            Self::Contract => {
                "an interface or abstract class with callable members, or one that a local declaration implements"
            }
            Self::Factory => {
                "a function that constructs the local class it returns, or that constructs or returns a local seed under a create/make/build name"
            }
            Self::Identifier => {
                "a type alias branding a primitive, or a scalar alias named as an id"
            }
            Self::Implementation => {
                "a class implementing or extending a local seed, or an object annotated with a local contract"
            }
            Self::Representation => {
                "a data-only type derived from a local seed by extension or alias, or from a schema through typeof"
            }
            Self::Schema => {
                "a const initialized by calling a known schema library, or by calling another schema"
            }
            Self::Type => "any other type-level declaration",
            Self::Unknown => "a namespace or a declaration with no role evidence",
            Self::Utility => {
                "a free function without JSX, with no concept relationship, few statements, and several consumer modules"
            }
            Self::Value => "any other runtime value: instances, call results, references",
        }
    }
}

crate::wire_enum! {
    ord
    pub enum ArchitecturalScopeClass {
        ModuleLocal = "module-local",
        ResponsibilityLocal = "responsibility-local",
        CrossResponsibility = "cross-responsibility",
        PackageWide = "package-wide",
        Unplaced = "unplaced",
        Unclear = "unclear",
    }
}

impl ArchitecturalScopeClass {
    #[must_use]
    pub const fn definition(self) -> &'static str {
        match self {
            Self::CrossResponsibility => {
                "placed consumers in several responsibilities, below the package-wide threshold"
            }
            Self::ModuleLocal => "not exported from its module",
            Self::PackageWide => "placed consumers in at least the threshold's responsibilities",
            Self::ResponsibilityLocal => "every placed consumer sits in one responsibility",
            Self::Unclear => "exported with no internal consumer, or no placed consumer",
            Self::Unplaced => "declaring module unresolved in V13.2 and no consumer placed either",
        }
    }
}

crate::wire_enum! {
    pub enum ConventionScope {
        ModuleLocal = "module-local",
        ResponsibilityLocal = "responsibility-local",
        CrossResponsibility = "cross-responsibility",
        PackageWide = "package-wide",
        Unplaced = "unplaced",
        Unclear = "unclear",
        Any = "any",
    }
}

impl From<ArchitecturalScopeClass> for ConventionScope {
    fn from(scope: ArchitecturalScopeClass) -> Self {
        match scope {
            ArchitecturalScopeClass::ModuleLocal => Self::ModuleLocal,
            ArchitecturalScopeClass::ResponsibilityLocal => Self::ResponsibilityLocal,
            ArchitecturalScopeClass::CrossResponsibility => Self::CrossResponsibility,
            ArchitecturalScopeClass::PackageWide => Self::PackageWide,
            ArchitecturalScopeClass::Unplaced => Self::Unplaced,
            ArchitecturalScopeClass::Unclear => Self::Unclear,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RoleEvidenceKind {
    DeclarationKind,
    Initializer,
    Members,
    AliasShape,
    ConceptRelationship,
    Annotation,
    TypeQuery,
    SchemaLibrary,
    Behavior,
    Usage,
    Naming,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleEvidence {
    pub detail: String,
    pub kind: RoleEvidenceKind,
    pub role: ArchitecturalRole,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScopeEvidence {
    Complete,
    Partial,
    Structural,
    None,
}

crate::wire_enum! {
    ord
    pub enum PrimitiveLimitation {
        IntraModuleUsageUnmeasured = "intra-module-usage-unmeasured",
        UnresolvedConsumers = "unresolved-consumers",
        NoInternalConsumers = "no-internal-consumers",
        DeclarationUnplaced = "declaration-unplaced",
        NamespaceDerived = "namespace-derived",
    }
}

crate::wire_enum! {
    pub enum PlacementModuleShape {
        DedicatedRoleModule = "dedicated-role-module",
        MixedRoleModule = "mixed-role-module",
    }
}

crate::wire_enum! {
    pub enum PlacementDirectoryShape {
        PackageRoot = "package-root",
        DedicatedRoleDirectory = "dedicated-role-directory",
        OutsideResponsibility = "outside-responsibility",
        ResponsibilityRoot = "responsibility-root",
        InsideResponsibility = "inside-responsibility",
        NoResponsibility = "no-responsibility",
    }
}

crate::wire_enum! {
    pub enum PlacementColocationShape {
        WithBehavior = "with-behavior",
        WithoutBehavior = "without-behavior",
        WithTypes = "with-types",
        WithoutTypes = "without-types",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolPlacement {
    pub aggregator_exposed: bool,
    pub basename: String,
    pub colocation: PlacementColocationShape,
    pub directory: PlacementDirectoryShape,
    pub module: PlacementModuleShape,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleConsumersInfo {
    pub modules: usize,
    pub responsibilities: Vec<String>,
    pub unresolved_modules: usize,
    pub path_regions: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleDeclarationInfo {
    pub module: String,
    pub directory: String,
    pub path_region: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,
    pub placed: bool,
    pub status: ResponsibilityModuleStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleEvidenceSummary {
    pub roles: Vec<RoleEvidence>,
    pub scope: ScopeEvidence,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleLocalitySummary {
    pub distribution: SymbolDistributionShape,
    pub placement: DeclarationPlacement,
    pub usage: SymbolUsage,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColocationSplit {
    pub colocated: usize,
    pub elsewhere: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleRelations {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub implementers: Option<ColocationSplit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub derived_types: Option<ColocationSplit>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServedResponsibility {
    pub responsibility: String,
    pub declaration_agrees: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalRoleFinding {
    pub concept_seed: bool,
    pub consumers: RoleConsumersInfo,
    pub declaration: RoleDeclarationInfo,
    pub evidence: RoleEvidenceSummary,
    pub exported: bool,
    pub kind: SymbolKind,
    pub limitations: Vec<PrimitiveLimitation>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locality: Option<RoleLocalitySummary>,
    pub name: String,
    pub placement: SymbolPlacement,
    pub primary_role: ArchitecturalRole,
    pub relations: RoleRelations,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibility_context: Option<ResponsibilitySymbolLocality>,
    pub roles: Vec<ArchitecturalRole>,
    pub scope: ArchitecturalScopeClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub served: Option<ServedResponsibility>,
    pub symbol_id: String,
}

crate::wire_enum! {
    ord
    pub enum PrimitiveModuleShape {
        PrimitiveHub = "primitive-hub",
        ContractHub = "contract-hub",
        ConfigurationHub = "configuration-hub",
        ImplementationModule = "implementation-module",
        Aggregator = "aggregator",
    }
}

crate::wire_enum! {
    ord
    pub enum ColocationPattern {
        ContractImplementation = "contract+implementation",
        SchemaType = "schema+type",
        TypeBehavior = "type+behavior",
        ConstantBehavior = "constant+behavior",
    }
}

crate::wire_enum! {
    ord
    pub enum ModuleRoleComposition {
        SingleRole = "single-role",
        MixedRole = "mixed-role",
        None = "none",
    }
}

crate::wire_enum! {
    ord
    pub enum ModuleScopeComposition {
        SingleScope = "single-scope",
        MixedScope = "mixed-scope",
        None = "none",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DominantRoleInfo {
    pub role: ArchitecturalRole,
    pub share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleCompositionSummary {
    pub roles: ModuleRoleComposition,
    pub scopes: ModuleScopeComposition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dominant_role: Option<DominantRoleInfo>,
    pub scope_groups: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleFragmentation {
    pub local_groups: usize,
    pub cross_responsibility: usize,
    pub package_wide: usize,
    pub unplaced: usize,
    pub unclear: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleResponsibilityCount {
    pub id: String,
    pub symbols: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimitiveModuleFinding {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ambiguity: Option<ResponsibilityAmbiguityReason>,
    pub basename: String,
    pub colocations: Vec<ColocationPattern>,
    pub composition: ModuleCompositionSummary,
    pub directory: String,
    pub exported_symbols: usize,
    pub fragmentation: ModuleFragmentation,
    pub module: String,
    pub path_region: String,
    pub responsibilities: Vec<ModuleResponsibilityCount>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,
    pub role_basename: bool,
    pub roles: BTreeMap<ArchitecturalRole, usize>,
    pub scopes: BTreeMap<ArchitecturalScopeClass, usize>,
    pub shapes: Vec<PrimitiveModuleShape>,
    pub status: ResponsibilityModuleStatus,
    pub symbols: usize,
    pub unresolved_symbols: usize,
}

impl PrimitiveModuleFinding {
    #[must_use]
    pub fn to_file_role_evidence(&self, composition_root: bool) -> FileRoleEvidence {
        FileRoleEvidence {
            composition_root,
            mixed_scope: self.composition.scopes == ModuleScopeComposition::MixedScope,
            local_groups: self.fragmentation.local_groups,
            cross_responsibility: self.fragmentation.cross_responsibility,
            package_wide: self.fragmentation.package_wide,
            symbols: self.symbols,
            unresolved_symbols: self.unresolved_symbols,
        }
    }
}

crate::wire_enum! {
    ord
    pub enum ConventionDimension {
        Colocation = "colocation",
        Directory = "directory",
        Module = "module",
    }
}

impl ConventionDimension {
    pub const ORDERED: [Self; 3] = [Self::Module, Self::Directory, Self::Colocation];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConventionStatus {
    Convention,
    Competing,
    InsufficientEvidence,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionExceptions {
    pub symbols: usize,
    pub symbol_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionBasenameCount {
    pub basename: String,
    pub symbols: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionProvenance {
    pub basenames: Vec<ConventionBasenameCount>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionSupport {
    pub symbols: usize,
    pub modules: usize,
    pub responsibilities: usize,
    pub symbol_ids: Vec<String>,
    pub module_ids: Vec<String>,
    pub responsibility_ids: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementConvention {
    pub dimension: ConventionDimension,
    pub exceptions: ConventionExceptions,
    pub id: String,
    pub provenance: ConventionProvenance,
    pub role: ArchitecturalRole,
    pub scope: ConventionScope,
    pub support: ConventionSupport,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionDimensionValue {
    pub value: String,
    pub symbols: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionDimensionSummary {
    pub status: ConventionStatus,
    pub conventions: Vec<String>,
    pub values: Vec<ConventionDimensionValue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionGroup {
    pub dimensions: BTreeMap<ConventionDimension, ConventionDimensionSummary>,
    pub role: ArchitecturalRole,
    pub scope: ConventionScope,
    pub symbols: usize,
}

crate::wire_enum! {
    ord
    pub enum PrimitiveAmbiguityReason {
        NoRoleEvidence = "no-role-evidence",
        NamingDisagrees = "naming-disagrees",
        NoPlacedConsumers = "no-placed-consumers",
        NoInternalConsumers = "no-internal-consumers",
    }
}

impl PrimitiveAmbiguityReason {
    #[must_use]
    pub const fn order_index(self) -> usize {
        match self {
            Self::NoRoleEvidence => 0,
            Self::NamingDisagrees => 1,
            Self::NoPlacedConsumers => 2,
            Self::NoInternalConsumers => 3,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimitiveAmbiguity {
    pub detail: String,
    pub reason: PrimitiveAmbiguityReason,
    pub symbol_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleCompositionCounts {
    pub roles: BTreeMap<ModuleRoleComposition, usize>,
    pub scopes: BTreeMap<ModuleScopeComposition, usize>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub struct ConventionStatusCounts {
    pub competing: usize,
    pub convention: usize,
    pub insufficient_evidence: usize,
    pub observed: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionSummaryCounts {
    pub role_and_scope: ConventionStatusCounts,
    pub role_alone: ConventionStatusCounts,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnresolvedModulesSummary {
    pub total: usize,
    pub explained: usize,
    pub by_shape: BTreeMap<PrimitiveModuleShape, usize>,
    pub mixed_scope: usize,
    pub unexplained: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimitiveConventionSummary {
    pub by_ambiguity: BTreeMap<PrimitiveAmbiguityReason, usize>,
    pub by_colocation: BTreeMap<ColocationPattern, usize>,
    pub by_module_composition: ModuleCompositionCounts,
    pub by_module_shape: BTreeMap<PrimitiveModuleShape, usize>,
    pub by_role: BTreeMap<ArchitecturalRole, usize>,
    pub by_scope: BTreeMap<ArchitecturalScopeClass, usize>,
    pub conventions: ConventionSummaryCounts,
    pub exported_symbols: usize,
    pub limitations: BTreeMap<PrimitiveLimitation, usize>,
    pub matrix: BTreeMap<ArchitecturalRole, BTreeMap<ArchitecturalScopeClass, usize>>,
    pub misleading_role_basenames: usize,
    pub modules: usize,
    pub multi_role_symbols: usize,
    pub symbols: usize,
    pub unresolved_modules: UnresolvedModulesSummary,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConventionsSupportPolicy {
    pub minimum_support: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HubPolicy {
    pub minimum_symbols: usize,
    pub minimum_responsibilities: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageWidePolicy {
    pub minimum_responsibilities: usize,
    pub responsibility_share: f64,
    pub threshold: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UtilityPolicy {
    pub maximum_statements: usize,
    pub minimum_consumers: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimitiveConventionReportPolicy {
    pub conventions: ConventionsSupportPolicy,
    pub dedicated_role_share: f64,
    pub hub: HubPolicy,
    pub module_shape_universe: String,
    pub naming: String,
    pub package_wide: PackageWidePolicy,
    pub role_basenames: Vec<String>,
    pub role_definitions: BTreeMap<ArchitecturalRole, String>,
    pub role_precedence: Vec<ArchitecturalRole>,
    pub roles: Vec<ArchitecturalRole>,
    pub schema_libraries: Vec<String>,
    pub scope_definitions: BTreeMap<ArchitecturalScopeClass, String>,
    pub scopes: Vec<ArchitecturalScopeClass>,
    pub symbol_universe: String,
    pub technical_roots: Vec<String>,
    pub utility: UtilityPolicy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimitiveConventionReport {
    pub convention_groups: Vec<ConventionGroup>,
    pub conventions: Vec<PlacementConvention>,
    pub limitations: Vec<String>,
    pub modules: Vec<PrimitiveModuleFinding>,
    pub package: InternalPackageRef,
    pub policy: PrimitiveConventionReportPolicy,
    pub schema_version: u32,
    pub summary: PrimitiveConventionSummary,
    pub symbols: Vec<ArchitecturalRoleFinding>,
    pub unresolved: Vec<PrimitiveAmbiguity>,
}
