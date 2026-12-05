use std::collections::VecDeque;

use rustc_hash::{FxHashMap, FxHashSet};

use crate::internals::composition::CompositionRoleKind;
use crate::internals::primitives::{
    ArchitecturalRole, ArchitecturalRoleFinding, ArchitecturalScopeClass, ConventionDimension,
    ConventionStatus, ModuleRoleComposition, PrimitiveLimitation, PrimitiveModuleFinding,
};
use crate::internals::rewiring::facts::{
    BeforeAfter, CandidateModuleRef, ClosureBlocker, ClosureBlockerReason, ClosureDependency,
    ClosureRelationship, ClosureSize, ConventionAlignment, ConventionEffects, CycleEffects,
    CycleOutcome, DependencyEffects, EXECUTABLE_ROLES, HOSTABLE_ROLES, InternalRewiringEffects,
    LocalityEffects, LocalityRelation, ModuleCompositionEffects, ModuleFanEffect,
    RELATIONSHIP_KINDS, ResponsibilityBoundaryEffects, RewiringFacts, ScenarioProvenance,
    ScenarioUncertainty, ScenarioUncertaintyReason, SymbolMovementClosure, TargetEvidence,
    role_groups,
};
use crate::ordering::{js_locale_compare, sorted_unique_locale};

#[must_use]
pub fn local_dependencies(
    facts: &RewiringFacts<'_>,
    symbol_id: &str,
) -> Vec<(String, ClosureRelationship)> {
    let (Some(declaration), Some(finding)) = (
        facts.declaration_by_id.get(symbol_id).copied(),
        facts.finding_by_id.get(symbol_id).copied(),
    ) else {
        return Vec::new();
    };
    let module = finding.declaration.module.as_str();
    let in_module = |id: &str| -> bool {
        id != symbol_id
            && facts
                .finding_by_id
                .get(id)
                .is_some_and(|f| f.declaration.module == module)
    };

    let mut deps: Vec<(String, ClosureRelationship)> = Vec::new();
    if let Some(annotation) = declaration
        .annotation
        .as_deref()
        .filter(|&id| in_module(id))
    {
        deps.push((annotation.to_owned(), ClosureRelationship::Annotation));
    }
    if let Some(queries) = &declaration.type_queries {
        for id in queries {
            if in_module(id) {
                deps.push((id.clone(), ClosureRelationship::TypeQuery));
            }
        }
    }
    if let Some(callee_id) = declaration
        .callee
        .as_ref()
        .and_then(|c| c.symbol_id.as_deref())
        .filter(|&id| in_module(id))
    {
        deps.push((callee_id.to_owned(), ClosureRelationship::Callee));
    }
    for concept in &declaration.concepts {
        if !in_module(&concept.concept_id) {
            continue;
        }
        for kind in RELATIONSHIP_KINDS {
            if concept.relationships.get(&kind).copied().unwrap_or(0) > 0 {
                deps.push((concept.concept_id.clone(), ClosureRelationship::from(kind)));
            }
        }
    }
    deps
}

#[must_use]
pub fn closure_of(
    facts: &RewiringFacts<'_>,
    group: &[String],
    module: &str,
) -> SymbolMovementClosure {
    let moving: FxHashSet<&str> = group.iter().map(String::as_str).collect();
    let all = facts
        .findings_by_module
        .get(module)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    let staying: Vec<&ArchitecturalRoleFinding> = all
        .iter()
        .copied()
        .filter(|f| !moving.contains(f.symbol_id.as_str()))
        .collect();

    let mut depends_on: FxHashMap<&str, FxHashMap<String, FxHashSet<ClosureRelationship>>> =
        FxHashMap::default();
    for &finding in all {
        let mut by_target: FxHashMap<String, FxHashSet<ClosureRelationship>> = FxHashMap::default();
        for (dep_id, rel) in local_dependencies(facts, &finding.symbol_id) {
            by_target.entry(dep_id).or_default().insert(rel);
        }
        depends_on.insert(finding.symbol_id.as_str(), by_target);
    }

    let mut required: FxHashMap<String, FxHashSet<ClosureRelationship>> = FxHashMap::default();
    let mut optional: FxHashMap<String, FxHashSet<ClosureRelationship>> = FxHashMap::default();
    let mut blockers: FxHashMap<String, ClosureBlockerReason> = FxHashMap::default();

    let staying_deps: FxHashSet<&str> = staying
        .iter()
        .filter_map(|f| depends_on.get(f.symbol_id.as_str()))
        .flat_map(|deps| deps.keys().map(String::as_str))
        .collect();

    let mut queue: VecDeque<String> = group.iter().cloned().collect();
    let mut visited: FxHashSet<String> = FxHashSet::default();
    while let Some(current) = queue.pop_front() {
        if !visited.insert(current.clone()) {
            continue;
        }
        if let Some(targets) = depends_on.get(current.as_str()) {
            for (target, kinds) in targets {
                if moving.contains(target.as_str()) {
                    continue;
                }
                let is_exported = facts
                    .finding_by_id
                    .get(target.as_str())
                    .is_some_and(|f| f.exported);
                if is_exported {
                    optional
                        .entry(target.clone())
                        .or_default()
                        .extend(kinds.iter().copied());
                } else if staying_deps.contains(target.as_str()) {
                    blockers.insert(
                        target.clone(),
                        ClosureBlockerReason::SharedModuleLocalDependency,
                    );
                } else {
                    required
                        .entry(target.clone())
                        .or_default()
                        .extend(kinds.iter().copied());
                    queue.push_back(target.clone());
                }
            }
        }
    }

    for finding in &staying {
        if required.contains_key(&finding.symbol_id) {
            continue;
        }
        if depends_on
            .get(finding.symbol_id.as_str())
            .is_some_and(|deps| deps.keys().any(|id| moving.contains(id.as_str())))
        {
            blockers.insert(
                finding.symbol_id.clone(),
                ClosureBlockerReason::ReverseDependency,
            );
        }
    }

    let to_entries =
        |map: FxHashMap<String, FxHashSet<ClosureRelationship>>| -> Vec<ClosureDependency> {
            let mut out: Vec<ClosureDependency> = map
                .into_iter()
                .map(|(symbol_id, kinds)| {
                    let mut relationships: Vec<ClosureRelationship> = kinds.into_iter().collect();
                    relationships.sort();
                    ClosureDependency {
                        symbol_id,
                        relationships,
                    }
                })
                .collect();
            out.sort_by(|a, b| js_locale_compare(&a.symbol_id, &b.symbol_id));
            out
        };

    let pulled = group.len() + required.len() + optional.len();
    let size = if !blockers.is_empty() {
        ClosureSize::Unresolved
    } else if required.is_empty() && optional.is_empty() {
        ClosureSize::Independent
    } else if !all.is_empty()
        && (pulled as f64 / all.len() as f64) >= facts.policy.closure.large_share
    {
        ClosureSize::Large
    } else {
        ClosureSize::Small
    };

    let mut blocker_list: Vec<ClosureBlocker> = blockers
        .into_iter()
        .map(|(symbol_id, reason)| ClosureBlocker { reason, symbol_id })
        .collect();
    blocker_list.sort_by(|a, b| js_locale_compare(&a.symbol_id, &b.symbol_id));

    SymbolMovementClosure {
        blockers: blocker_list,
        optional: to_entries(optional),
        required: to_entries(required),
        size,
        subject: sorted_unique_locale(group.iter().cloned()),
    }
}

#[must_use]
pub fn alignment_of(
    facts: &RewiringFacts<'_>,
    role: ArchitecturalRole,
    scope: ArchitecturalScopeClass,
    dimension: ConventionDimension,
    matching: &[&str],
) -> ConventionEffects {
    let Some(group) = facts.convention_group(role, scope, dimension) else {
        return ConventionEffects::none();
    };
    match group.status {
        ConventionStatus::InsufficientEvidence => ConventionEffects::none(),
        ConventionStatus::Competing => ConventionEffects {
            alignment: ConventionAlignment::CompetingConvention,
            convention_ids: group.conventions.clone(),
        },
        ConventionStatus::Convention => {
            let id = group.conventions.first().cloned().unwrap_or_default();
            let value = facts
                .convention_by_id
                .get(id.as_str())
                .map_or("", |c| c.value.as_str());
            ConventionEffects {
                alignment: if matching.contains(&value) {
                    ConventionAlignment::MatchesConvention
                } else {
                    ConventionAlignment::DiffersFromConvention
                },
                convention_ids: vec![id],
            }
        }
    }
}

#[must_use]
pub fn dominant_role(findings: &[&ArchitecturalRoleFinding]) -> ArchitecturalRole {
    role_groups(findings)
        .first()
        .map_or(ArchitecturalRole::Unknown, |g| g.role)
}

#[must_use]
pub fn dedicated_modules_in<'a>(
    facts: &RewiringFacts<'a>,
    region: &str,
    roles: &FxHashSet<ArchitecturalRole>,
) -> Vec<&'a PrimitiveModuleFinding> {
    let Some(reg) = facts.region_by_id.get(region) else {
        return Vec::new();
    };
    reg.modules
        .iter()
        .filter_map(|m| facts.module_finding.get(m.as_str()).copied())
        .filter(|m| {
            m.composition.roles == ModuleRoleComposition::SingleRole
                && m.composition
                    .dominant_role
                    .is_some_and(|dom| roles.contains(&dom.role))
        })
        .collect()
}

#[must_use]
pub fn candidate_modules_for(
    facts: &RewiringFacts<'_>,
    group: &[&ArchitecturalRoleFinding],
    region: Option<&str>,
    scope: ArchitecturalScopeClass,
) -> Vec<CandidateModuleRef> {
    let roles: FxHashSet<ArchitecturalRole> = group
        .iter()
        .map(|f| f.primary_role)
        .filter(|r| HOSTABLE_ROLES.contains(r))
        .collect();
    let mut found: FxHashMap<String, FxHashSet<TargetEvidence>> = FxHashMap::default();
    let mut add = |module: &str, evidence: TargetEvidence| {
        if group.iter().any(|f| f.declaration.module == module) {
            return;
        }
        found.entry(module.to_owned()).or_default().insert(evidence);
    };

    if let Some(region_id) = region {
        let members: &[String] = facts
            .region_by_id
            .get(region_id)
            .map_or(&[], |r| r.modules.as_slice());
        if members.len() == 1 {
            add(&members[0], TargetEvidence::OnlyModuleInResponsibility);
        }
        for module in dedicated_modules_in(facts, region_id, &roles) {
            add(&module.module, TargetEvidence::DedicatedRoleModule);
            add(&module.module, TargetEvidence::SameResponsibility);
            let dom_role = module
                .composition
                .dominant_role
                .map_or(ArchitecturalRole::Unknown, |d| d.role);
            if let Some(conv) = facts.convention_group(dom_role, scope, ConventionDimension::Module)
            {
                let first_id = conv.conventions.first().map(String::as_str).unwrap_or("");
                if conv.status == ConventionStatus::Convention
                    && facts
                        .convention_by_id
                        .get(first_id)
                        .is_some_and(|c| c.value == "dedicated-role-module")
                {
                    add(&module.module, TargetEvidence::MatchingConvention);
                }
            }
        }
        for &finding in group {
            if let Some(decl) = facts.declaration_by_id.get(finding.symbol_id.as_str()) {
                for concept in &decl.concepts {
                    if let Some(declaring) = facts
                        .finding_by_id
                        .get(concept.concept_id.as_str())
                        .map(|f| f.declaration.module.as_str())
                        .filter(|&d| members.iter().any(|m| m == d))
                    {
                        add(declaring, TargetEvidence::SameConcept);
                    }
                }
            }
        }
    } else {
        for module in &facts.primitives.modules {
            if !module.shapes.iter().any(|s| s.as_str().ends_with("-hub")) {
                continue;
            }
            let has_exported = facts
                .findings_by_module
                .get(module.module.as_str())
                .is_some_and(|list| {
                    list.iter()
                        .any(|f| f.exported && f.scope == scope && roles.contains(&f.primary_role))
                });
            if !has_exported {
                continue;
            }
            add(&module.module, TargetEvidence::ExistingHub);
            if module.composition.roles == ModuleRoleComposition::SingleRole
                && module
                    .composition
                    .dominant_role
                    .is_some_and(|dom| roles.contains(&dom.role))
            {
                add(&module.module, TargetEvidence::DedicatedRoleModule);
            }
        }
    }

    let mut out: Vec<CandidateModuleRef> = found
        .into_iter()
        .map(|(module, ev)| {
            let mut evidence: Vec<TargetEvidence> = ev.into_iter().collect();
            evidence.sort();
            CandidateModuleRef { evidence, module }
        })
        .collect();
    out.sort_by(|a, b| {
        b.evidence
            .len()
            .cmp(&a.evidence.len())
            .then_with(|| js_locale_compare(&a.module, &b.module))
    });
    out.truncate(facts.policy.candidate_modules);
    out
}

#[must_use]
pub fn no_effects(
    facts: &RewiringFacts<'_>,
    module: Option<&str>,
    symbols: usize,
    relation_locality: LocalityRelation,
    conventions: ConventionEffects,
) -> InternalRewiringEffects {
    let node = module.and_then(|m| facts.module_node.get(m).copied());
    let finding = module.and_then(|m| facts.module_finding.get(m).copied());
    let mut exported_roles: FxHashSet<ArchitecturalRole> = FxHashSet::default();
    if let Some(list) = module.and_then(|m| facts.findings_by_module.get(m)) {
        for f in list {
            if f.exported && f.primary_role != ArchitecturalRole::Unknown {
                exported_roles.insert(f.primary_role);
            }
        }
    }

    let cycles = match node.and_then(|n| n.cycle.as_ref()) {
        None => CycleEffects {
            membership: Vec::new(),
            outcome: CycleOutcome::None,
            detail: None,
        },
        Some(cycle) => CycleEffects {
            membership: vec![cycle.clone()],
            outcome: CycleOutcome::Unchanged,
            detail: None,
        },
    };

    let modules = match node {
        None => Vec::new(),
        Some(n) => vec![ModuleFanEffect {
            fan_in: BeforeAfter::same(n.fan_in),
            fan_out: BeforeAfter::same(n.fan_out),
            module: n.id.clone(),
        }],
    };

    InternalRewiringEffects {
        conventions,
        cycles,
        dependencies: DependencyEffects {
            edges_added: 0,
            edges_removed: 0,
            edges_retargeted: 0,
            modules,
            deep_imports: None,
        },
        locality: LocalityEffects {
            after: relation_locality,
            before: relation_locality,
            symbols,
        },
        module_composition: ModuleCompositionEffects {
            module: module.unwrap_or("").to_owned(),
            modules: BeforeAfter::same(facts.primary_modules.len()),
            role_groups: BeforeAfter::same(exported_roles.len()),
            scope_groups: BeforeAfter::same(finding.map_or(0, |f| f.composition.scope_groups)),
        },
        responsibility_boundaries: ResponsibilityBoundaryEffects {
            cross_edges: BeforeAfter::same(0),
            crossing_symbols: BeforeAfter::same(0),
            responsibilities_touched: Vec::new(),
            unresolved_edges: BeforeAfter::same(0),
            within_edges: BeforeAfter::same(0),
        },
    }
}

#[must_use]
pub fn locality_of(finding: &ArchitecturalRoleFinding) -> LocalityRelation {
    match finding.scope {
        ArchitecturalScopeClass::ResponsibilityLocal => {
            if !finding.declaration.placed {
                LocalityRelation::DeclaredInUnresolvedModule
            } else if finding
                .served
                .as_ref()
                .is_some_and(|s| s.declaration_agrees)
            {
                LocalityRelation::DeclaredInServingResponsibility
            } else {
                LocalityRelation::DeclaredOutsideServingResponsibility
            }
        }
        ArchitecturalScopeClass::CrossResponsibility | ArchitecturalScopeClass::PackageWide => {
            if !finding.declaration.placed {
                LocalityRelation::DeclaredAtSharedScope
            } else {
                let decl_resp = finding.declaration.responsibility.as_deref().unwrap_or("");
                if finding
                    .consumers
                    .responsibilities
                    .iter()
                    .any(|r| r == decl_resp)
                {
                    LocalityRelation::DeclaredInOneServingResponsibility
                } else {
                    LocalityRelation::DeclaredOutsideServingResponsibility
                }
            }
        }
        _ => LocalityRelation::NotApplicable,
    }
}

#[must_use]
pub fn symbol_uncertainties(
    facts: &RewiringFacts<'_>,
    group: &[&ArchitecturalRoleFinding],
    module: &str,
    closure: Option<&SymbolMovementClosure>,
    movement: bool,
    target_known: bool,
) -> Vec<ScenarioUncertainty> {
    let mut out: Vec<ScenarioUncertainty> = Vec::new();
    let unresolved: usize = group.iter().map(|f| f.consumers.unresolved_modules).sum();
    if unresolved > 0 {
        out.push(ScenarioUncertainty {
            detail: format!("{unresolved} consumer modules outside any responsibility"),
            reason: ScenarioUncertaintyReason::UnresolvedConsumers,
        });
    }
    let public_count = group
        .iter()
        .filter(|f| facts.package_public.contains(f.symbol_id.as_str()))
        .count();
    if public_count > 0 {
        out.push(ScenarioUncertainty {
            detail: format!(
                "{public_count} package-public symbols; external surface impact not evaluated in package-local analysis"
            ),
            reason: ScenarioUncertaintyReason::PackagePublicExternalImpact,
        });
    }
    if group.iter().any(|f| {
        f.limitations
            .contains(&PrimitiveLimitation::NamespaceDerived)
    }) {
        out.push(ScenarioUncertainty {
            detail: "some consumer evidence is a namespace member access".to_owned(),
            reason: ScenarioUncertaintyReason::NamespaceIdentityGap,
        });
    }
    if facts
        .composition_by_module
        .get(module)
        .is_some_and(|c| c.roles.contains(&CompositionRoleKind::Unclear))
    {
        out.push(ScenarioUncertainty {
            detail: format!("{module} is wide-dependent without wiring evidence"),
            reason: ScenarioUncertaintyReason::CompositionRoleUnclear,
        });
    }

    if movement {
        let ids: FxHashSet<&str> = group.iter().map(|f| f.symbol_id.as_str()).collect();
        let staying_executable = facts.findings_by_module.get(module).map_or(0, |list| {
            list.iter()
                .filter(|f| {
                    !ids.contains(f.symbol_id.as_str())
                        && EXECUTABLE_ROLES.contains(&f.primary_role)
                })
                .count()
        });
        if staying_executable > 0 {
            out.push(ScenarioUncertainty {
                detail: format!(
                    "{staying_executable} executable declarations stay in {module}; references inside function bodies are not measured"
                ),
                reason: ScenarioUncertaintyReason::MovementClosureIncomplete,
            });
        }
        if let Some(c) = closure {
            if c.size == ClosureSize::Large {
                out.push(ScenarioUncertainty {
                    detail: format!(
                        "moving {} symbols pulls {} required and {} optional declarations",
                        c.subject.len(),
                        c.required.len(),
                        c.optional.len()
                    ),
                    reason: ScenarioUncertaintyReason::LargeClosure,
                });
            }
            if c.size == ClosureSize::Unresolved {
                let detail = c
                    .blockers
                    .iter()
                    .map(|b| {
                        let short = b.symbol_id.split('#').nth(1).unwrap_or(&b.symbol_id);
                        format!("{short}: {}", b.reason.as_str())
                    })
                    .collect::<Vec<_>>()
                    .join("; ");
                out.push(ScenarioUncertainty {
                    detail,
                    reason: ScenarioUncertaintyReason::ClosureBlocked,
                });
            }
        }
        if let Some(cycle) = facts
            .module_node
            .get(module)
            .and_then(|n| n.cycle.as_deref())
        {
            out.push(ScenarioUncertainty {
                detail: format!("{module} is a member of {cycle}"),
                reason: ScenarioUncertaintyReason::CycleMembership,
            });
        }
        if facts.is_root(module) {
            out.push(ScenarioUncertainty {
                detail: format!(
                    "{module} is a composition root; the move leaves its wiring in place"
                ),
                reason: ScenarioUncertaintyReason::CompositionRootMembership,
            });
        }
        if !target_known {
            out.push(ScenarioUncertainty {
                detail: "no existing module matches the intended role and scope".to_owned(),
                reason: ScenarioUncertaintyReason::TargetModuleUnresolved,
            });
        }
        out.push(ScenarioUncertainty {
            detail: "no internal anchor model; a boundary that is intentional cannot be told from one that is incidental".to_owned(),
            reason: ScenarioUncertaintyReason::InternalAnchorsUnavailable,
        });
    }

    out
}

#[must_use]
pub fn provenance_of(
    facts: &RewiringFacts<'_>,
    group: &[&ArchitecturalRoleFinding],
    modules: &[&str],
    edges: &[(&str, &str)],
    regions: &[Option<&str>],
    convention_ids: &[&str],
) -> ScenarioProvenance {
    let locality = sorted_unique_locale(
        group
            .iter()
            .filter(|f| facts.locality_by_id.contains_key(f.symbol_id.as_str()))
            .map(|f| f.symbol_id.as_str()),
    );
    let primitives = sorted_unique_locale(
        group
            .iter()
            .map(|f| f.symbol_id.as_str())
            .chain(modules.iter().copied())
            .chain(convention_ids.iter().copied()),
    );
    let responsibilities = sorted_unique_locale(regions.iter().flatten().copied());
    let topology = sorted_unique_locale(
        modules
            .iter()
            .map(|&m| m.to_owned())
            .chain(edges.iter().map(|(s, t)| format!("{s}→{t}")))
            .chain(
                modules
                    .iter()
                    .filter_map(|&m| facts.module_node.get(m).and_then(|n| n.cycle.clone())),
            ),
    );
    ScenarioProvenance {
        locality,
        primitives,
        responsibilities,
        topology,
    }
}
