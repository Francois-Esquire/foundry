use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const SEMANTIC_CONTRACT_SCHEMA_VERSION: u32 = 1;

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CompilerOptionsInput {
    #[serde(default)]
    pub allow_js: Option<bool>,
    #[serde(default)]
    pub base_url: Option<String>,
    #[serde(default)]
    pub paths_base_path: Option<String>,
    #[serde(default)]
    pub paths: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub types: Option<Vec<String>>,
    #[serde(default)]
    pub strict: Option<bool>,
    #[serde(default)]
    pub skip_lib_check: Option<bool>,
    #[serde(default)]
    pub jsx: Option<String>,
    #[serde(default)]
    pub module: Option<String>,
    #[serde(default)]
    pub module_resolution: Option<String>,
    #[serde(default)]
    pub target: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryEntrypointInput {
    pub entrypoint: String,
    pub file: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryInput {
    pub path: String,
    #[serde(default)]
    pub name: Option<String>,
    pub boundary_type: String,
    #[serde(default)]
    pub export_subpaths: Option<Vec<String>>,
    #[serde(default)]
    pub entrypoints: Vec<BoundaryEntrypointInput>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtractionPolicy {
    #[serde(default = "default_seed_kinds")]
    pub concept_seed_kinds: Vec<String>,
    #[serde(default = "default_conversion_wrappers")]
    pub overlap_conversion_wrappers: Vec<String>,
    #[serde(default = "default_true")]
    pub count_logical_operators: bool,
    #[serde(default = "default_true")]
    pub count_nullish_coalescing: bool,
    #[serde(default)]
    pub skip_references: bool,
    #[serde(default = "default_true")]
    pub normalize_ts7_base_url: bool,
}

fn default_true() -> bool {
    true
}

fn default_seed_kinds() -> Vec<String> {
    vec![
        "interface".to_string(),
        "type".to_string(),
        "class".to_string(),
        "enum".to_string(),
    ]
}

fn default_conversion_wrappers() -> Vec<String> {
    vec![
        "Promise",
        "Array",
        "ReadonlyArray",
        "Set",
        "Iterable",
        "Readonly",
    ]
    .into_iter()
    .map(String::from)
    .collect()
}

impl Default for ExtractionPolicy {
    fn default() -> Self {
        Self {
            concept_seed_kinds: default_seed_kinds(),
            overlap_conversion_wrappers: default_conversion_wrappers(),
            count_logical_operators: true,
            count_nullish_coalescing: true,
            skip_references: false,
            normalize_ts7_base_url: true,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageSource {
    pub root: String,
    pub boundary: BoundaryInput,

    pub files: BTreeMap<String, String>,

    #[serde(default)]
    pub root_files: Vec<String>,
    #[serde(default)]
    pub compiler_paths: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub compiler_options: Option<CompilerOptionsInput>,
    #[serde(default)]
    pub tsconfig: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceInput {
    pub root: String,

    pub files: BTreeMap<String, String>,

    #[serde(default)]
    pub declarations: BTreeMap<String, String>,

    #[serde(default)]
    pub root_files: Vec<String>,
    pub boundaries: Vec<BoundaryInput>,
    #[serde(default)]
    pub compiler_paths: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub compiler_options: Option<CompilerOptionsInput>,
    #[serde(default)]
    pub tsconfig: Option<String>,

    #[serde(default)]
    pub mode: Option<String>,

    #[serde(default)]
    pub types_policy: Option<String>,

    #[serde(default)]
    pub include_module_edges: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SemanticDiagnostic {
    pub code: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclarationRecord {
    pub end_line: usize,
    pub end_offset: usize,
    pub exported: bool,
    pub kind: String,
    pub start_line: usize,
    pub start_offset: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalSymbolFact {
    pub declaration_file: String,
    pub declarations: Vec<DeclarationRecord>,
    pub end_line: usize,
    pub end_offset: usize,
    pub exported: bool,
    pub id: String,
    pub kind: String,
    pub name: String,
    pub package_public: bool,
    pub start_line: usize,
    pub start_offset: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSymbolFact {
    pub declaration_file: String,
    pub declarations: Vec<DeclarationRecord>,
    pub end_line: usize,
    pub end_offset: usize,
    pub exported: bool,
    pub exports_under_own_name: bool,
    pub id: String,
    pub kind: String,
    pub name: String,
    pub reference_findable: bool,
    pub start_line: usize,
    pub start_offset: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CalleeFact {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub specifier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberCountFact {
    pub methods: usize,
    pub properties: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalDeclarationFact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub r#abstract: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias_shape: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub annotation: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub as_const: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub callee: Option<CalleeFact>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub initializer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub jsx: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub members: Option<MemberCountFact>,
    pub symbol_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_queries: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultExportFact {
    pub module: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BindingUsesFact {
    pub argument: usize,
    pub called: usize,
    pub collected: usize,
    pub constructed: usize,
    pub rendered: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MemberOccurrenceFact {
    pub name: String,
    pub occurrences: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalImportFact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub binding_occurrences: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub imported_name: Option<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub members: Option<Vec<MemberOccurrenceFact>>,
    pub scope: String,
    pub source_module: String,
    pub specifier: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_module: Option<String>,
    pub type_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub uses: Option<BindingUsesFact>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEvidenceSourceFact {
    pub kind: String,
    pub name: String,
    pub symbol_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConceptEvidenceFact {
    pub file: String,
    pub kind: String,
    pub line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<ConceptEvidenceSourceFact>,
    pub start_offset: usize,
    pub target_id: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AsyncMetricsFact {
    pub r#async: bool,
    pub awaits: usize,
    pub generator: bool,
    pub yields: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallbackMetricsFact {
    pub max_depth: usize,
    pub nested_functions: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionMetricsFact {
    pub cases: usize,
    pub catches: usize,
    pub control_flow: usize,
    pub defaults: usize,
    pub else_ifs: usize,
    pub expression: usize,
    pub ifs: usize,
    pub logical: usize,
    pub loops: usize,
    pub switches: usize,
    pub ternaries: usize,
    pub total: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExceptionMetricsFact {
    pub catches: usize,
    pub finals: usize,
    pub tries: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExitMetricsFact {
    pub breaks: usize,
    pub continues: usize,
    pub returns: usize,
    pub throws: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopMetricsFact {
    pub do_while: usize,
    pub r#for: usize,
    pub for_in: usize,
    pub for_of: usize,
    pub total: usize,
    pub r#while: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NestingMetricsFact {
    pub max: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParameterMetricsFact {
    pub boolean: usize,
    pub defaulted: usize,
    pub optional: usize,
    pub rest: usize,
    pub total: usize,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalComplexityMetricsFact {
    pub r#async: AsyncMetricsFact,
    pub callbacks: CallbackMetricsFact,
    pub decisions: DecisionMetricsFact,
    pub exceptions: ExceptionMetricsFact,
    pub exits: ExitMetricsFact,
    pub loops: LoopMetricsFact,
    pub nesting: NestingMetricsFact,
    pub parameters: ParameterMetricsFact,
    pub statements: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FunctionComplexityFact {
    pub exported: bool,
    pub file: String,
    pub id: String,
    pub kind: String,
    pub line: usize,
    pub metrics: LocalComplexityMetricsFact,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_symbol_id: Option<String>,
    pub package_public: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleRoleFact {
    pub entrypoint: bool,
    pub kind: String,
    pub own_declarations: usize,
    pub re_exports: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageLocalFacts {
    pub concept_evidence: Vec<ConceptEvidenceFact>,
    pub declarations: Vec<PackageLocalDeclarationFact>,
    pub default_exports: Vec<DefaultExportFact>,
    pub diagnostics: Vec<SemanticDiagnostic>,
    pub functions: Vec<FunctionComplexityFact>,
    pub imports: Vec<PackageLocalImportFact>,
    pub module_roles: BTreeMap<String, ModuleRoleFact>,
    pub package_path: String,
    pub schema_version: u32,
    pub symbols: Vec<PackageLocalSymbolFact>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "kind")]
pub enum ClassifiedReferenceSite {
    #[serde(rename = "import-site", rename_all = "camelCase")]
    ImportSite {
        file: String,
        line: usize,
        re_export: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        specifier: Option<String>,
        start_offset: usize,
        type_only: bool,
    },
    #[serde(rename = "usage", rename_all = "camelCase")]
    Usage {
        context: String,
        file: String,
        line: usize,
        space: String,
        start_offset: usize,
    },
}

impl ClassifiedReferenceSite {
    pub fn file(&self) -> &str {
        match self {
            Self::ImportSite { file, .. } | Self::Usage { file, .. } => file,
        }
    }

    pub fn start_offset(&self) -> usize {
        match self {
            Self::ImportSite { start_offset, .. } | Self::Usage { start_offset, .. } => {
                *start_offset
            }
        }
    }

    pub fn kind_str(&self) -> &'static str {
        match self {
            Self::ImportSite { .. } => "import-site",
            Self::Usage { .. } => "usage",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileImportRecord {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolved_file: Option<String>,
    pub specifier: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CruisedDependencyFact {
    pub core_module: bool,
    pub could_not_resolve: bool,
    pub dependency_types: Vec<String>,
    pub resolved: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CruisedModuleFact {
    pub dependencies: Vec<CruisedDependencyFact>,
    pub source: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutgoingImportFact {
    pub declaration_module: String,
    pub imported_file: String,
    pub source_module: String,
    pub symbol_key: String,
    pub symbol_name: String,
    pub type_declaration: bool,
    pub type_only: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlapDeclarationFact {
    pub declaration_key: String,
    pub file: String,
    pub id: String,
    pub kind: String,
    pub name: String,
    pub seed_of_packages: Vec<String>,
    pub start_line: usize,
    pub start_offset: usize,
    pub syntax_properties: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlapConversionFact {
    pub file: String,
    pub from_id: String,
    pub from_key: String,
    pub function: String,
    pub to_id: String,
    pub to_key: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOverlapFacts {
    pub conversions: Vec<OverlapConversionFact>,
    pub declarations: Vec<OverlapDeclarationFact>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipClassMemberFact {
    pub end_line: usize,
    pub kind: String,
    pub name: String,
    pub start_line: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipDeclarationFact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bodied_members: Option<Vec<OwnershipClassMemberFact>>,
    pub contract_like: bool,
    pub end_line: usize,
    pub kind: String,
    pub name: String,
    pub start_line: usize,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipFileDeclarationsFact {
    pub declarations: BTreeMap<String, OwnershipDeclarationFact>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntrypointNamedExportFact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    pub line: usize,
    pub name: String,
    pub type_only: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntrypointExportDeclarationFact {
    pub has_module_specifier: bool,
    pub line: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub module_specifier_file: Option<String>,
    pub named_exports: Vec<EntrypointNamedExportFact>,
    pub statement: String,
    pub type_only: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntrypointInternalImporterFact {
    pub file: String,
    pub form: String,
    pub test: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntrypointExportGraphFact {
    pub entrypoint: String,
    pub export_declarations: Vec<EntrypointExportDeclarationFact>,
    pub exposed_symbols: BTreeMap<String, Vec<String>>,
    pub file: String,
    pub internal_importers: BTreeMap<String, Vec<EntrypointInternalImporterFact>>,
    pub internally_imported_names: Vec<String>,
    pub namespace_imported: bool,
    pub resolved: bool,
    pub star_reexporters: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleExportNamedFact {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleExportDeclarationFact {
    pub has_module_specifier: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub module_specifier_file: Option<String>,
    pub named_exports: Vec<ModuleExportNamedFact>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleExportFacts {
    pub export_declarations: Vec<ModuleExportDeclarationFact>,
    pub exported_symbol_ids: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageExportGraphFacts {
    pub entrypoints: Vec<EntrypointExportGraphFact>,
    pub module_exports: BTreeMap<String, ModuleExportFacts>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspacePackageFacts {
    pub boolean_parameters: BTreeMap<String, usize>,
    pub concept_evidence: Vec<ConceptEvidenceFact>,
    pub export_graph: PackageExportGraphFacts,
    pub outgoing_imports: Vec<OutgoingImportFact>,
    pub path: String,
    pub references: BTreeMap<String, Vec<ClassifiedReferenceSite>>,
    pub symbols: Vec<WorkspaceSymbolFact>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTypeMetadata {
    pub config_diagnostics: Vec<String>,
    pub type_diagnostics: Vec<String>,
    pub types_option: Vec<String>,
    pub types_option_source: String,
    pub unresolved_packages: Vec<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    pub diagnostics: Vec<SemanticDiagnostic>,
    pub file_imports: BTreeMap<String, Vec<FileImportRecord>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub module_edges: Option<Vec<CruisedModuleFact>>,
    pub overlap: WorkspaceOverlapFacts,
    pub ownership_declarations: BTreeMap<String, OwnershipFileDeclarationsFact>,
    pub packages: BTreeMap<String, WorkspacePackageFacts>,
    pub program_files: Vec<String>,
    pub schema_version: u32,
    pub source_files: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub type_metadata: Option<WorkspaceTypeMetadata>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenWorkspaceReply {
    pub session_id: u64,
    pub snapshot: WorkspaceSnapshot,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlapPairQuery {
    pub left_key: String,
    pub right_key: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlapPairFacts {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignability: Option<String>,
    pub compatible_shared_properties: Vec<String>,
    pub has_structure: bool,
    pub left_data_like: bool,
    pub left_error_like: bool,
    pub left_key: String,
    pub left_only_properties: Vec<String>,
    pub left_property_count: usize,
    pub right_data_like: bool,
    pub right_error_like: bool,
    pub right_key: String,
    pub right_only_properties: Vec<String>,
    pub right_property_count: usize,
    pub shared_properties: Vec<String>,
}
