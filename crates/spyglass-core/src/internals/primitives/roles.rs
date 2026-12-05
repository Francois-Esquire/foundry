use std::collections::VecDeque;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::locality::{SymbolLocalityFinding, SymbolLocalityLimitation};
use crate::internals::responsibilities::{
    ResponsibilityModuleEvidence, ResponsibilitySymbolContext,
};
use crate::internals::topology::{
    ConceptRelationshipKind, ConceptSeedKind, PackageLocalAliasShape, PackageLocalDeclaration,
    PackageLocalInitializer, PackageLocalSymbol, ROOT_DIRECTORY, SymbolKind,
};
use crate::ordering::sorted_unique_locale;

use super::PrimitivesContext;
use super::types::{
    ArchitecturalRole, ArchitecturalScopeClass, PrimitiveLimitation, RoleEvidence,
    RoleEvidenceKind, ScopeEvidence, ServedResponsibility,
};

pub(super) struct SymbolFacts<'a> {
    pub(super) context: Option<&'a ResponsibilitySymbolContext>,
    pub(super) declaration: &'a PackageLocalDeclaration,
    pub(super) finding: Option<&'a SymbolLocalityFinding>,
    pub(super) functions: usize,
    pub(super) module: String,
    pub(super) statements: usize,
    pub(super) symbol: &'a PackageLocalSymbol,
}

#[derive(Default)]
struct RoleResult {
    evidence: Vec<RoleEvidence>,
    roles: Vec<ArchitecturalRole>,
}

impl RoleResult {
    fn add(&mut self, role: ArchitecturalRole, kind: RoleEvidenceKind, detail: String) {
        if !self.roles.contains(&role) {
            self.roles.push(role);
        }
        self.evidence.push(RoleEvidence { detail, kind, role });
    }
}

pub(super) struct Classified<'a> {
    pub(super) facts_idx: usize,
    pub(super) consumer_responsibilities: Vec<String>,
    pub(super) limitations: Vec<PrimitiveLimitation>,
    pub(super) module_evidence: Option<&'a ResponsibilityModuleEvidence>,
    pub(super) naming_disagrees: Option<ArchitecturalRole>,
    pub(super) primary_role: ArchitecturalRole,
    pub(super) role_evidence: Vec<RoleEvidence>,
    pub(super) roles: Vec<ArchitecturalRole>,
    pub(super) scope: ArchitecturalScopeClass,
    pub(super) scope_evidence: ScopeEvidence,
    pub(super) served: Option<ServedResponsibility>,
    pub(super) unresolved_consumers: usize,
}

pub(super) fn is_identifier_name(name: &str) -> bool {
    name.ends_with("Id") || name.ends_with("ID")
}

fn is_configuration_suffix(name: &str) -> bool {
    name.ends_with("_CONFIG")
        || name.ends_with("Config")
        || name.ends_with("Options")
        || name.ends_with("Settings")
        || name.ends_with("Policy")
}

pub(super) fn is_configuration_name(name: &str) -> bool {
    is_configuration_suffix(name) || name.starts_with("DEFAULT_")
}

pub(super) fn is_screaming_snake_case(name: &str) -> bool {
    let mut parts = name.split('_');
    let Some(first) = parts.next() else {
        return false;
    };
    let mut first_bytes = first.bytes();
    if !first_bytes.next().is_some_and(|b| b.is_ascii_uppercase()) {
        return false;
    }
    if !first_bytes.all(|b| b.is_ascii_uppercase() || b.is_ascii_digit()) {
        return false;
    }
    let mut extra = 0usize;
    for part in parts {
        if part.is_empty()
            || !part
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
        {
            return false;
        }
        extra += 1;
    }
    extra >= 1
}

pub(super) fn is_factory_name(name: &str) -> bool {
    for prefix in ["create", "make", "build"] {
        if let Some(rest) = name.strip_prefix(prefix)
            && rest.as_bytes().first().is_some_and(u8::is_ascii_uppercase)
        {
            return true;
        }
    }
    false
}

fn naming_hints_for(kind: SymbolKind, name: &str) -> Vec<ArchitecturalRole> {
    let mut hints = Vec::new();
    if matches!(kind, SymbolKind::Type | SymbolKind::Interface) && is_identifier_name(name) {
        hints.push(ArchitecturalRole::Identifier);
    }
    if matches!(
        kind,
        SymbolKind::Variable | SymbolKind::Type | SymbolKind::Interface
    ) && is_configuration_suffix(name)
    {
        hints.push(ArchitecturalRole::Configuration);
    }
    if kind == SymbolKind::Variable && name.starts_with("DEFAULT_") {
        hints.push(ArchitecturalRole::Configuration);
    }
    if kind == SymbolKind::Variable && is_screaming_snake_case(name) {
        hints.push(ArchitecturalRole::Constant);
    }
    if matches!(kind, SymbolKind::Function | SymbolKind::Variable) && is_factory_name(name) {
        hints.push(ArchitecturalRole::Factory);
    }
    if matches!(kind, SymbolKind::Class | SymbolKind::Variable) && name.ends_with("Adapter") {
        hints.push(ArchitecturalRole::Adapter);
    }
    if kind == SymbolKind::Variable && name.ends_with("Schema") {
        hints.push(ArchitecturalRole::Schema);
    }
    hints
}

pub(super) fn basename_of(module: &str) -> String {
    let file = module.rsplit_once('/').map_or(module, |(_, f)| f);
    file.split_once('.')
        .map_or(file, |(stem, _)| stem)
        .to_owned()
}

pub(super) fn depth_of(directory: &str) -> usize {
    if directory == ROOT_DIRECTORY || directory.is_empty() {
        0
    } else {
        directory.split('/').count()
    }
}

fn has_callable_members(declaration: &PackageLocalDeclaration) -> bool {
    declaration.members.is_some_and(|m| m.methods > 0)
}

fn concept_ids_with(
    declaration: &PackageLocalDeclaration,
    kind: ConceptRelationshipKind,
) -> Vec<&str> {
    declaration
        .concepts
        .iter()
        .filter(|c| c.relationships.get(&kind).copied().unwrap_or(0) > 0)
        .map(|c| c.concept_id.as_str())
        .collect()
}

pub(super) fn classify_all_symbols<'a>(
    ctx: &PrimitivesContext<'a>,
) -> (Vec<Classified<'a>>, FxHashSet<String>) {
    let schema_symbols = propagate_schema_symbols(ctx);

    let mut role_of: FxHashMap<String, RoleResult> = FxHashMap::default();
    for entry in &ctx.facts {
        if matches!(
            entry.symbol.kind,
            SymbolKind::Variable | SymbolKind::Function | SymbolKind::Class | SymbolKind::Enum
        ) {
            let result = classify_runtime(entry, ctx, &schema_symbols);
            role_of.insert(entry.symbol.id.clone(), result);
        }
    }

    let mut configuration_types: FxHashSet<String> = FxHashSet::default();
    for entry in &ctx.facts {
        if role_of
            .get(&entry.symbol.id)
            .is_some_and(|r| r.roles.contains(&ArchitecturalRole::Configuration))
            && let Some(ann) = entry.declaration.annotation.as_ref()
        {
            configuration_types.insert(ann.clone());
        }
    }

    for entry in &ctx.facts {
        if matches!(entry.symbol.kind, SymbolKind::Interface | SymbolKind::Type) {
            let result = classify_type(
                entry,
                &ctx.implementers_of,
                &schema_symbols,
                &configuration_types,
            );
            role_of.insert(entry.symbol.id.clone(), result);
        }
    }

    let classified: Vec<Classified<'a>> = ctx
        .facts
        .iter()
        .enumerate()
        .map(|(facts_idx, entry)| classify_symbol_scope(facts_idx, entry, ctx, &role_of))
        .collect();

    (classified, schema_symbols)
}

fn propagate_schema_symbols(ctx: &PrimitivesContext<'_>) -> FxHashSet<String> {
    let is_schema_library = |specifier: &str| -> bool {
        ctx.policy.schema_libraries.iter().any(|lib| {
            specifier == lib.as_str()
                || specifier
                    .strip_prefix(lib.as_str())
                    .is_some_and(|rest| rest.starts_with('/'))
        })
    };

    let mut schema_symbols: FxHashSet<String> = FxHashSet::default();
    let mut queue: VecDeque<&str> = VecDeque::new();
    let mut callers_of: FxHashMap<&str, Vec<&str>> = FxHashMap::default();

    for entry in &ctx.facts {
        if entry.symbol.kind != SymbolKind::Variable
            || entry.declaration.initializer != Some(PackageLocalInitializer::Call)
        {
            continue;
        }
        let Some(callee) = entry.declaration.callee.as_ref() else {
            continue;
        };
        if callee.specifier.as_deref().is_some_and(is_schema_library) {
            if schema_symbols.insert(entry.symbol.id.clone()) {
                queue.push_back(entry.symbol.id.as_str());
            }
        } else if let Some(callee_id) = callee.symbol_id.as_deref() {
            callers_of
                .entry(callee_id)
                .or_default()
                .push(entry.symbol.id.as_str());
        }
    }

    while let Some(current) = queue.pop_front() {
        if let Some(callers) = callers_of.get(current) {
            for &caller in callers {
                if schema_symbols.insert(caller.to_owned()) {
                    queue.push_back(caller);
                }
            }
        }
    }

    schema_symbols
}

fn classify_runtime(
    entry: &SymbolFacts<'_>,
    ctx: &PrimitivesContext<'_>,
    schema_symbols: &FxHashSet<String>,
) -> RoleResult {
    let mut out = RoleResult::default();
    let symbol = entry.symbol;
    let declaration = entry.declaration;

    let is_contract_seed = |id: &str| -> bool {
        let Some(&idx) = ctx.facts_idx_by_id.get(id) else {
            return false;
        };
        let target = &ctx.facts[idx];
        matches!(
            target.symbol.kind,
            SymbolKind::Interface | SymbolKind::Class | SymbolKind::Type
        ) && (has_callable_members(target.declaration)
            || target.declaration.r#abstract == Some(true)
            || ctx.implementers_of.contains_key(id))
    };

    if symbol.kind == SymbolKind::Enum {
        out.add(
            ArchitecturalRole::Constant,
            RoleEvidenceKind::DeclarationKind,
            "enum".to_owned(),
        );
        return out;
    }

    if symbol.kind == SymbolKind::Class {
        let mut implemented = concept_ids_with(declaration, ConceptRelationshipKind::Implements);
        implemented.extend(concept_ids_with(
            declaration,
            ConceptRelationshipKind::Extends,
        ));
        if declaration.r#abstract == Some(true) {
            out.add(
                ArchitecturalRole::Contract,
                RoleEvidenceKind::DeclarationKind,
                "abstract class".to_owned(),
            );
        }
        if !implemented.is_empty() {
            out.add(
                ArchitecturalRole::Implementation,
                RoleEvidenceKind::ConceptRelationship,
                format!(
                    "implements/extends {}",
                    sorted_unique_locale(implemented.iter().copied()).join(", ")
                ),
            );
            let held: Vec<&str> =
                concept_ids_with(declaration, ConceptRelationshipKind::PropertyType)
                    .into_iter()
                    .filter(|cid| !implemented.contains(cid) && is_contract_seed(cid))
                    .collect();
            if !held.is_empty() {
                out.add(
                    ArchitecturalRole::Adapter,
                    RoleEvidenceKind::ConceptRelationship,
                    format!(
                        "holds {} as property type",
                        sorted_unique_locale(held).join(", ")
                    ),
                );
            }
        }
        if out.roles.is_empty() {
            if has_callable_members(declaration) || entry.functions > 0 {
                let methods = declaration.members.map_or(0, |m| m.methods);
                out.add(
                    ArchitecturalRole::Behavior,
                    RoleEvidenceKind::Members,
                    format!("{methods} methods"),
                );
            } else {
                out.add(
                    ArchitecturalRole::Value,
                    RoleEvidenceKind::Members,
                    "data-only class".to_owned(),
                );
            }
        }
        return out;
    }

    let is_function = symbol.kind == SymbolKind::Function
        || (symbol.kind == SymbolKind::Variable
            && declaration.initializer == Some(PackageLocalInitializer::Function));
    if is_function {
        let constructs: Vec<&str> =
            concept_ids_with(declaration, ConceptRelationshipKind::Constructs)
                .into_iter()
                .filter(|cid| ctx.seed_kind.get(cid) == Some(&ConceptSeedKind::Class))
                .collect();
        let returns: Vec<&str> = concept_ids_with(declaration, ConceptRelationshipKind::ReturnType)
            .into_iter()
            .filter(|cid| ctx.seed_kind.contains_key(cid))
            .collect();
        let constructs_and_returns: Vec<&str> = constructs
            .iter()
            .copied()
            .filter(|cid| returns.contains(cid))
            .collect();
        let named = is_factory_name(&symbol.name);
        if !constructs_and_returns.is_empty() {
            out.add(
                ArchitecturalRole::Factory,
                RoleEvidenceKind::ConceptRelationship,
                format!(
                    "constructs and returns {}",
                    sorted_unique_locale(constructs_and_returns).join(", ")
                ),
            );
        } else if named && (!constructs.is_empty() || !returns.is_empty()) {
            let detail = if !constructs.is_empty() {
                format!("constructs {}", sorted_unique_locale(constructs).join(", "))
            } else {
                format!("returns {}", sorted_unique_locale(returns).join(", "))
            };
            out.add(
                ArchitecturalRole::Factory,
                RoleEvidenceKind::ConceptRelationship,
                detail,
            );
            out.evidence.push(RoleEvidence {
                detail: symbol.name.clone(),
                kind: RoleEvidenceKind::Naming,
                role: ArchitecturalRole::Factory,
            });
        }
        if out.roles.is_empty() {
            let consumers = entry.finding.map_or(0, |f| f.consumers.modules);
            if declaration.concepts.is_empty()
                && declaration.jsx != Some(true)
                && consumers >= ctx.policy.utility_min_consumers
                && entry.statements <= ctx.policy.utility_max_statements
            {
                out.add(
                    ArchitecturalRole::Utility,
                    RoleEvidenceKind::Behavior,
                    format!("{} statements, no concept relationship", entry.statements),
                );
                out.evidence.push(RoleEvidence {
                    detail: format!("{consumers} consumer modules"),
                    kind: RoleEvidenceKind::Usage,
                    role: ArchitecturalRole::Utility,
                });
            } else {
                let detail = if symbol.kind == SymbolKind::Function {
                    "function"
                } else {
                    "function-valued const"
                };
                out.add(
                    ArchitecturalRole::Behavior,
                    RoleEvidenceKind::DeclarationKind,
                    detail.to_owned(),
                );
            }
        }
        return out;
    }

    if symbol.kind == SymbolKind::Variable {
        let initializer = declaration
            .initializer
            .unwrap_or(PackageLocalInitializer::None);
        if schema_symbols.contains(&symbol.id) {
            let detail = match declaration.callee.as_ref() {
                Some(callee) => match callee.specifier.as_deref() {
                    Some(spec) => format!("{} from {spec}", callee.name),
                    None => format!("{} chains a schema", callee.name),
                },
                None => "? chains a schema".to_owned(),
            };
            out.add(
                ArchitecturalRole::Schema,
                RoleEvidenceKind::SchemaLibrary,
                detail,
            );
            return out;
        }
        let annotation = declaration.annotation.as_deref();
        let annotated = annotation
            .and_then(|ann| ctx.facts_idx_by_id.get(ann))
            .map(|&idx| &ctx.facts[idx]);
        if initializer == PackageLocalInitializer::Object
            && let Some(ann) = annotation
            && is_contract_seed(ann)
        {
            out.add(
                ArchitecturalRole::Implementation,
                RoleEvidenceKind::Annotation,
                format!("object annotated with contract {ann}"),
            );
            return out;
        }
        if matches!(
            initializer,
            PackageLocalInitializer::Literal
                | PackageLocalInitializer::Array
                | PackageLocalInitializer::Object
        ) {
            let config_by_annotation =
                annotated.is_some_and(|a| is_configuration_name(&a.symbol.name));
            let config_by_name = is_configuration_name(&symbol.name);
            if initializer != PackageLocalInitializer::Literal
                && (config_by_annotation || config_by_name)
            {
                let (kind, detail) = if config_by_annotation {
                    (
                        RoleEvidenceKind::Annotation,
                        format!("annotated with {}", annotation.unwrap_or("")),
                    )
                } else {
                    (RoleEvidenceKind::Naming, symbol.name.clone())
                };
                out.add(ArchitecturalRole::Configuration, kind, detail);
            }
            let suffix = if declaration.as_const == Some(true) {
                " as const"
            } else {
                ""
            };
            out.add(
                ArchitecturalRole::Constant,
                RoleEvidenceKind::Initializer,
                format!("{}{suffix}", initializer.as_str()),
            );
            return out;
        }
        out.add(
            ArchitecturalRole::Value,
            RoleEvidenceKind::Initializer,
            initializer.as_str().to_owned(),
        );
    }

    out
}

fn classify_type(
    entry: &SymbolFacts<'_>,
    implementers_of: &FxHashMap<&str, Vec<String>>,
    schema_symbols: &FxHashSet<String>,
    configuration_types: &FxHashSet<String>,
) -> RoleResult {
    let mut out = RoleResult::default();
    let symbol = entry.symbol;
    let declaration = entry.declaration;

    if symbol.kind == SymbolKind::Type {
        let shape = declaration
            .alias_shape
            .unwrap_or(PackageLocalAliasShape::Other);
        if shape == PackageLocalAliasShape::Brand {
            out.add(
                ArchitecturalRole::Identifier,
                RoleEvidenceKind::AliasShape,
                "branded primitive".to_owned(),
            );
            return out;
        }
        if shape == PackageLocalAliasShape::Scalar && is_identifier_name(&symbol.name) {
            out.add(
                ArchitecturalRole::Identifier,
                RoleEvidenceKind::AliasShape,
                "scalar alias".to_owned(),
            );
            out.evidence.push(RoleEvidence {
                detail: symbol.name.clone(),
                kind: RoleEvidenceKind::Naming,
                role: ArchitecturalRole::Identifier,
            });
            return out;
        }
        if let Some(queries) = declaration.type_queries.as_deref() {
            let schema_queries: Vec<&str> = queries
                .iter()
                .filter(|id| schema_symbols.contains(id.as_str()))
                .map(String::as_str)
                .collect();
            if !schema_queries.is_empty() {
                out.add(
                    ArchitecturalRole::Representation,
                    RoleEvidenceKind::TypeQuery,
                    format!("derived from {}", schema_queries.join(", ")),
                );
                return out;
            }
        }
    }

    if matches!(symbol.kind, SymbolKind::Interface | SymbolKind::Type) {
        if has_callable_members(declaration) {
            let methods = declaration.members.map_or(0, |m| m.methods);
            out.add(
                ArchitecturalRole::Contract,
                RoleEvidenceKind::Members,
                format!("{methods} callable members"),
            );
            return out;
        }
        let implementers = implementers_of
            .get(symbol.id.as_str())
            .map_or(&[][..], Vec::as_slice);
        if !implementers.is_empty() && symbol.kind == SymbolKind::Interface {
            out.add(
                ArchitecturalRole::Contract,
                RoleEvidenceKind::ConceptRelationship,
                format!("implemented by {}", implementers.len()),
            );
            return out;
        }
        if configuration_types.contains(&symbol.id) {
            out.add(
                ArchitecturalRole::Configuration,
                RoleEvidenceKind::Annotation,
                "annotates a configuration value".to_owned(),
            );
            return out;
        }
        if is_configuration_name(&symbol.name) {
            out.add(
                ArchitecturalRole::Configuration,
                RoleEvidenceKind::Naming,
                symbol.name.clone(),
            );
            return out;
        }
        let derived_from_seed: Vec<&str> = declaration
            .concepts
            .iter()
            .filter(|c| {
                c.relationships
                    .get(&ConceptRelationshipKind::Extends)
                    .copied()
                    .unwrap_or(0)
                    > 0
                    || c.relationships
                        .get(&ConceptRelationshipKind::Alias)
                        .copied()
                        .unwrap_or(0)
                        > 0
            })
            .map(|c| c.concept_id.as_str())
            .collect();
        if !derived_from_seed.is_empty() {
            out.add(
                ArchitecturalRole::Representation,
                RoleEvidenceKind::ConceptRelationship,
                format!(
                    "derived from {}",
                    sorted_unique_locale(derived_from_seed).join(", ")
                ),
            );
            return out;
        }
        out.add(
            ArchitecturalRole::Type,
            RoleEvidenceKind::DeclarationKind,
            symbol.kind.as_str().to_owned(),
        );
    }

    out
}

fn classify_symbol_scope<'a>(
    facts_idx: usize,
    entry: &SymbolFacts<'a>,
    ctx: &PrimitivesContext<'a>,
    role_of: &FxHashMap<String, RoleResult>,
) -> Classified<'a> {
    let result = role_of.get(&entry.symbol.id);
    let roles: Vec<ArchitecturalRole> = match result {
        Some(r) if !r.roles.is_empty() => r.roles.clone(),
        _ => vec![ArchitecturalRole::Unknown],
    };
    let primary_role = ArchitecturalRole::PRECEDENCE
        .iter()
        .copied()
        .find(|r| roles.contains(r))
        .unwrap_or(ArchitecturalRole::Unknown);
    let mut evidence: Vec<RoleEvidence> = result.map_or_else(Vec::new, |r| r.evidence.clone());
    let mut naming_disagrees: Option<ArchitecturalRole> = None;

    for hint_role in naming_hints_for(entry.symbol.kind, &entry.symbol.name) {
        if !evidence
            .iter()
            .any(|e| e.kind == RoleEvidenceKind::Naming && e.role == hint_role)
        {
            evidence.push(RoleEvidence {
                detail: entry.symbol.name.clone(),
                kind: RoleEvidenceKind::Naming,
                role: hint_role,
            });
        }
        if !roles.contains(&hint_role)
            && primary_role != ArchitecturalRole::Unknown
            && naming_disagrees.is_none()
        {
            naming_disagrees = Some(hint_role);
        }
    }

    let mod_ev = ctx.module_evidence.get(entry.module.as_str()).copied();
    let placed = mod_ev.and_then(|m| m.region.as_ref()).is_some();
    let mut limitations = Vec::new();
    let consumer_responsibilities: Vec<String> = entry
        .context
        .map_or_else(Vec::new, |c| c.consumer_regions.clone());
    let unresolved_consumers = entry.context.map_or(0, |c| c.unresolved_consumers);

    let (scope, scope_evidence, served) = if !entry.symbol.exported {
        limitations.push(PrimitiveLimitation::IntraModuleUsageUnmeasured);
        (
            ArchitecturalScopeClass::ModuleLocal,
            ScopeEvidence::Structural,
            None,
        )
    } else if entry.context.is_none() {
        limitations.push(PrimitiveLimitation::NoInternalConsumers);
        (ArchitecturalScopeClass::Unclear, ScopeEvidence::None, None)
    } else if consumer_responsibilities.is_empty() {
        if unresolved_consumers > 0 {
            limitations.push(PrimitiveLimitation::UnresolvedConsumers);
        }
        let sc = if placed {
            ArchitecturalScopeClass::Unclear
        } else {
            ArchitecturalScopeClass::Unplaced
        };
        (sc, ScopeEvidence::None, None)
    } else {
        let count = consumer_responsibilities.len();
        let (sc, srv) = if count >= ctx.package_wide_threshold {
            (ArchitecturalScopeClass::PackageWide, None)
        } else if count >= 2 {
            (ArchitecturalScopeClass::CrossResponsibility, None)
        } else {
            let resp = consumer_responsibilities
                .first()
                .cloned()
                .unwrap_or_default();
            let agrees = mod_ev
                .and_then(|m| m.region.as_deref())
                .is_some_and(|r| r == resp.as_str());
            (
                ArchitecturalScopeClass::ResponsibilityLocal,
                Some(ServedResponsibility {
                    responsibility: resp,
                    declaration_agrees: agrees,
                }),
            )
        };
        let sc_ev = if unresolved_consumers > 0 {
            limitations.push(PrimitiveLimitation::UnresolvedConsumers);
            ScopeEvidence::Partial
        } else {
            ScopeEvidence::Complete
        };
        (sc, sc_ev, srv)
    };

    if entry.symbol.exported && !placed {
        limitations.push(PrimitiveLimitation::DeclarationUnplaced);
    }
    if entry.finding.is_some_and(|f| {
        f.limitations.iter().any(|l| {
            matches!(
                l,
                SymbolLocalityLimitation::NamespaceMemberDerived
                    | SymbolLocalityLimitation::NamespaceBareUse
            )
        })
    }) {
        limitations.push(PrimitiveLimitation::NamespaceDerived);
    }

    Classified {
        facts_idx,
        consumer_responsibilities,
        limitations,
        module_evidence: mod_ev,
        naming_disagrees,
        primary_role,
        role_evidence: evidence,
        roles,
        scope,
        scope_evidence,
        served,
        unresolved_consumers,
    }
}
