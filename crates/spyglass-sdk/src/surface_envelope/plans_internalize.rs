use std::collections::BTreeMap;

use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::Serialize;
use spyglass_core::discovery::{FileKind, classify_file};
use spyglass_core::hash::sha256_prefix16;
use spyglass_core::ordering::js_locale_compare;
use spyglass_core::surface::opportunities::ReductionOperation;
use spyglass_ts::types::{EntrypointExportGraphFact, ModuleExportFacts};

use super::opportunities::{ReductionOpportunityV35, ReductionSubjectV35};
use super::symbols::SurfaceSymbolV35;
use super::types::{
    InternalizeSymbolPlanV35, PlanBlockerV35, PlanPackageRefV35, PlanStatusV35,
    PlannedChangeKindV35, PlannedChangeV35, PublicExposureRouteV35, PublicRouteKindV35,
    StructuralDeltaV35, SurfaceCoreInputV35,
};

const MAX_CHAIN_DEPTH: usize = 16;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InternalizeFpChange<'a> {
    file: &'a str,
    kind: PlannedChangeKindV35,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InternalizeFpRoute<'a> {
    chain: &'a [String],
    entrypoint: &'a str,
    exported_name: &'a str,
    file: &'a str,
    kind: PublicRouteKindV35,
    statement: Option<&'a str>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InternalizeFpSubject<'a> {
    id: &'a str,
    name: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InternalizeFpFacts<'a> {
    blockers: Vec<&'a str>,
    changes: Vec<InternalizeFpChange<'a>>,
    operation: ReductionOperation,
    routes: Vec<InternalizeFpRoute<'a>>,
    status: PlanStatusV35,
    subject: InternalizeFpSubject<'a>,
    target: &'a PlanPackageRefV35,
}

fn internalize_plan_fingerprint(
    blockers: &[PlanBlockerV35],
    planned_changes: &[PlannedChangeV35],
    public_routes: &[PublicExposureRouteV35],
    status: PlanStatusV35,
    subject: &ReductionSubjectV35,
    target: &PlanPackageRefV35,
) -> String {
    let facts = InternalizeFpFacts {
        blockers: blockers.iter().map(|b| b.reason.as_str()).collect(),
        changes: planned_changes
            .iter()
            .map(|c| InternalizeFpChange {
                file: c.file.as_str(),
                kind: c.kind,
            })
            .collect(),
        operation: ReductionOperation::InternalizeSymbol,
        routes: public_routes
            .iter()
            .map(|r| InternalizeFpRoute {
                chain: &r.chain,
                entrypoint: r.entrypoint.as_str(),
                exported_name: r.exported_name.as_str(),
                file: r.file.as_str(),
                kind: r.kind,
                statement: r.statement.as_deref(),
            })
            .collect(),
        status,
        subject: InternalizeFpSubject {
            id: subject.id.as_str(),
            name: subject.name.as_str(),
        },
        target,
    };
    let encoded = serde_json::to_string(&facts)
        .expect("canonical internalize plan fingerprint struct serialization is infallible");
    sha256_prefix16(encoded.as_bytes())
}

struct ResolvedRouteEntry<'a> {
    context: &'a EntrypointExportGraphFact,
    direct: bool,
    has_module_specifier: bool,
    named_export_count: usize,
    route: PublicExposureRouteV35,
}

struct RouteRefusal {
    blockers: Vec<PlanBlockerV35>,
    change: String,
}

pub(super) fn normalize_entrypoint_name(raw: &str, pkg_name: Option<&str>) -> String {
    let Some(name) = pkg_name else {
        return raw.to_owned();
    };
    if raw == "." || raw.is_empty() {
        name.to_owned()
    } else if let Some(sub) = raw.strip_prefix("./") {
        format!("{name}/{sub}")
    } else {
        raw.to_owned()
    }
}

fn chain_for_reexport(
    ep_file: &str,
    first_target: Option<&str>,
    local_name: &str,
    symbol_id: &str,
    declaration_file: &str,
    module_exports: &BTreeMap<String, ModuleExportFacts>,
) -> Vec<String> {
    let mut chain = vec![ep_file.to_owned()];
    let mut current = first_target;
    let mut name = local_name.to_owned();

    for _ in 0..MAX_CHAIN_DEPTH {
        let Some(cur) = current else {
            break;
        };
        if chain.iter().any(|item| item == cur) {
            break;
        }
        chain.push(cur.to_owned());
        if cur == declaration_file {
            return chain;
        }
        let mut next: Option<&str> = None;
        if let Some(mod_facts) = module_exports.get(cur) {
            for exported in &mod_facts.export_declarations {
                if !exported.has_module_specifier {
                    continue;
                }
                if let Some(spec) = exported
                    .named_exports
                    .iter()
                    .find(|spec| spec.alias.as_deref().unwrap_or(&spec.name) == name)
                {
                    name = spec.name.clone();
                    next = exported.module_specifier_file.as_deref();
                    break;
                }
            }
            if next.is_none() {
                for exported in &mod_facts.export_declarations {
                    if !exported.named_exports.is_empty() {
                        continue;
                    }
                    if let Some(target) = exported.module_specifier_file.as_deref()
                        && module_exports
                            .get(target)
                            .is_some_and(|m| m.exported_symbol_ids.iter().any(|id| id == symbol_id))
                    {
                        next = Some(target);
                        break;
                    }
                }
            }
        }
        let Some(next_file) = next else {
            break;
        };
        current = Some(next_file);
    }

    if chain.last().map(String::as_str) == Some(declaration_file) {
        chain
    } else {
        vec![ep_file.to_owned(), declaration_file.to_owned()]
    }
}

fn resolve_route_for_entrypoint<'a>(
    context: &'a EntrypointExportGraphFact,
    entrypoint_name: &str,
    root_entrypoint: bool,
    symbol: &SurfaceSymbolV35,
    start_line: Option<usize>,
    exported_name: &str,
    module_exports: &BTreeMap<String, ModuleExportFacts>,
) -> ResolvedRouteEntry<'a> {
    for decl in &context.export_declarations {
        if let Some(spec) = decl
            .named_exports
            .iter()
            .find(|s| s.alias.as_deref().unwrap_or(&s.name) == exported_name)
        {
            let type_only = decl.type_only || spec.type_only;
            let kind = if type_only {
                PublicRouteKindV35::TypeExport
            } else if !decl.has_module_specifier {
                PublicRouteKindV35::NamedExport
            } else {
                PublicRouteKindV35::NamedReexport
            };
            return ResolvedRouteEntry {
                context,
                direct: false,
                has_module_specifier: decl.has_module_specifier,
                named_export_count: decl.named_exports.len(),
                route: PublicExposureRouteV35 {
                    chain: chain_for_reexport(
                        &context.file,
                        decl.module_specifier_file.as_deref(),
                        &spec.name,
                        &symbol.id,
                        &symbol.declaration_file,
                        module_exports,
                    ),
                    entrypoint: entrypoint_name.to_owned(),
                    exported_name: exported_name.to_owned(),
                    file: context.file.clone(),
                    kind,
                    line: Some(spec.line),
                    statement: Some(decl.statement.clone()),
                },
            };
        }
    }

    if symbol.declaration_file == context.file && exported_name == symbol.name {
        return ResolvedRouteEntry {
            context,
            direct: true,
            has_module_specifier: false,
            named_export_count: 0,
            route: PublicExposureRouteV35 {
                chain: vec![context.file.clone()],
                entrypoint: entrypoint_name.to_owned(),
                exported_name: exported_name.to_owned(),
                file: context.file.clone(),
                kind: if root_entrypoint {
                    PublicRouteKindV35::NamedExport
                } else {
                    PublicRouteKindV35::SubpathExport
                },
                line: start_line,
                statement: None,
            },
        };
    }

    for decl in &context.export_declarations {
        if !decl.named_exports.is_empty() {
            continue;
        }
        if let Some(target) = decl.module_specifier_file.as_deref()
            && module_exports
                .get(target)
                .is_some_and(|m| m.exported_symbol_ids.iter().any(|id| id == &symbol.id))
        {
            return ResolvedRouteEntry {
                context,
                direct: false,
                has_module_specifier: decl.has_module_specifier,
                named_export_count: 0,
                route: PublicExposureRouteV35 {
                    chain: vec![context.file.clone(), target.to_owned()],
                    entrypoint: entrypoint_name.to_owned(),
                    exported_name: exported_name.to_owned(),
                    file: context.file.clone(),
                    kind: PublicRouteKindV35::StarExport,
                    line: Some(decl.line),
                    statement: Some(decl.statement.clone()),
                },
            };
        }
    }

    ResolvedRouteEntry {
        context,
        direct: false,
        has_module_specifier: false,
        named_export_count: 0,
        route: PublicExposureRouteV35 {
            chain: vec![context.file.clone()],
            entrypoint: entrypoint_name.to_owned(),
            exported_name: exported_name.to_owned(),
            file: context.file.clone(),
            kind: PublicRouteKindV35::Other,
            line: None,
            statement: None,
        },
    }
}

fn route_form_refusal(
    route: &PublicExposureRouteV35,
    symbol: &SurfaceSymbolV35,
) -> Option<RouteRefusal> {
    match route.kind {
        PublicRouteKindV35::StarExport => Some(RouteRefusal {
            blockers: vec![PlanBlockerV35 {
                detail: format!(
                    "{} is exposed through \"{}\" in {}; selective internalization would require rewriting the star export.",
                    symbol.name,
                    route.statement.as_deref().unwrap_or("export *"),
                    route.file
                ),
                reason: "star-export".to_owned(),
            }],
            change: format!(
                "No precise change: {} is exposed through a star export.",
                symbol.name
            ),
        }),
        PublicRouteKindV35::Other => Some(RouteRefusal {
            blockers: vec![PlanBlockerV35 {
                detail: format!(
                    "The exposure of {} from {} does not match a recognized export form.",
                    symbol.name, route.file
                ),
                reason: "unrecognized-route".to_owned(),
            }],
            change: format!(
                "No precise change: the exposure of {} is not a recognized export form.",
                symbol.name
            ),
        }),
        _ => None,
    }
}

fn entrypoint_refusal(
    entry: &ResolvedRouteEntry<'_>,
    symbol: &SurfaceSymbolV35,
) -> Option<RouteRefusal> {
    if entry.context.namespace_imported {
        return Some(RouteRefusal {
            blockers: vec![PlanBlockerV35 {
                detail: format!(
                    "{} is namespace-imported inside the package; internal use of {} cannot be ruled out.",
                    entry.route.file, symbol.name
                ),
                reason: "namespace-import".to_owned(),
            }],
            change: format!(
                "No precise change: {} is namespace-imported inside the package.",
                entry.route.file
            ),
        });
    }
    if !entry.context.star_reexporters.is_empty() {
        let mut sorted = entry.context.star_reexporters.clone();
        sorted.sort_by(|a, b| js_locale_compare(a, b));
        let suffix = if sorted.len() == 1 { "s" } else { "" };
        return Some(RouteRefusal {
            blockers: vec![PlanBlockerV35 {
                detail: format!(
                    "{} re-export{suffix} everything from the entrypoint {}; removing {} would break their importers.",
                    sorted.join(", "),
                    entry.route.file,
                    entry.route.exported_name
                ),
                reason: "internal-entrypoint-import".to_owned(),
            }],
            change: format!(
                "No precise change: {} is star re-exported inside the package.",
                entry.route.file
            ),
        });
    }
    None
}

fn sorted_unique_importer_files<'a, I>(files: I) -> Vec<String>
where
    I: IntoIterator<Item = &'a str>,
{
    let mut set: FxHashSet<&str> = FxHashSet::default();
    let mut out: Vec<String> = Vec::new();
    for file in files {
        if set.insert(file) {
            out.push(file.to_owned());
        }
    }
    out.sort_by(|a, b| js_locale_compare(a, b));
    out
}

fn importer_refusal(
    entry: &ResolvedRouteEntry<'_>,
    symbol: &SurfaceSymbolV35,
    declaration_exports_name: bool,
    declaration_keeps_export: bool,
) -> Option<RouteRefusal> {
    let name = entry.route.exported_name.as_str();
    let change_msg =
        format!("No precise change: {name} is imported from the entrypoint inside the package.");

    if entry.direct {
        return entry
            .context
            .internally_imported_names
            .iter()
            .any(|n| n == name)
            .then(|| RouteRefusal {
                blockers: vec![PlanBlockerV35 {
                    detail: format!(
                        "{name} is imported from the entrypoint by other modules in the package; removing its public export would break them."
                    ),
                    reason: "internal-entrypoint-import".to_owned(),
                }],
                change: change_msg,
            });
    }

    let importers = entry.context.internal_importers.get(name)?;
    if importers.is_empty() {
        return None;
    }

    let mut obstacles: Vec<String> = Vec::new();
    if !entry.has_module_specifier {
        obstacles.push(format!(
            "{name} is imported from the entrypoint by other modules in the package, and {} exports it without re-exporting it from another module; removing its public export would break them.",
            entry.route.file
        ));
    }
    let defaults = sorted_unique_importer_files(
        importers
            .iter()
            .filter(|i| i.form == "default")
            .map(|i| i.file.as_str()),
    );
    if !defaults.is_empty() {
        let suffix = if defaults.len() == 1 { "s" } else { "" };
        obstacles.push(format!(
            "{} default-import{suffix} {name} from the entrypoint {}; only named imports are repointed.",
            defaults.join(", "),
            entry.route.file
        ));
    }
    let reexporters = sorted_unique_importer_files(
        importers
            .iter()
            .filter(|i| i.form == "reexport")
            .map(|i| i.file.as_str()),
    );
    if !reexporters.is_empty() {
        let suffix = if reexporters.len() == 1 { "s" } else { "" };
        obstacles.push(format!(
            "{} re-export{suffix} {name} from the entrypoint {}; re-exports inside the package are not repointed.",
            reexporters.join(", "),
            entry.route.file
        ));
    }
    if importers.iter().any(|i| i.file == symbol.declaration_file) {
        obstacles.push(format!(
            "{} declares {} and imports {name} from the entrypoint {}; it cannot import the symbol from itself.",
            symbol.declaration_file, symbol.name, entry.route.file
        ));
    }
    if !declaration_exports_name {
        obstacles.push(format!(
            "{} does not export {} under that name, so the importers of {name} cannot import it from there.",
            symbol.declaration_file, symbol.name
        ));
    } else if !declaration_keeps_export {
        obstacles.push(format!(
            "{} is itself an entrypoint declaring {}, and the plan removes that export, so the importers of {name} cannot import it from there.",
            symbol.declaration_file, symbol.name
        ));
    }

    if !obstacles.is_empty() {
        return Some(RouteRefusal {
            blockers: obstacles
                .into_iter()
                .map(|detail| PlanBlockerV35 {
                    detail,
                    reason: "internal-entrypoint-import".to_owned(),
                })
                .collect(),
            change: change_msg,
        });
    }

    let tests = sorted_unique_importer_files(
        importers
            .iter()
            .filter(|i| i.test || classify_file(&i.file) == FileKind::Test)
            .map(|i| i.file.as_str()),
    );
    if !tests.is_empty() {
        let label = if tests.len() == 1 {
            "the test"
        } else {
            "the tests"
        };
        return Some(RouteRefusal {
            blockers: vec![PlanBlockerV35 {
                detail: format!(
                    "{name} is imported from the entrypoint {} by {label} {}; repointing a test at {} would keep it passing while it no longer checks the entrypoint.",
                    entry.route.file,
                    tests.join(", "),
                    symbol.declaration_file
                ),
                reason: "internal-entrypoint-test-import".to_owned(),
            }],
            change: change_msg,
        });
    }

    None
}

pub(super) fn build_internalization_plans_v35(
    input: &SurfaceCoreInputV35<'_>,
    symbols: &[SurfaceSymbolV35],
    opportunities: &[ReductionOpportunityV35],
) -> Vec<InternalizeSymbolPlanV35> {
    let internalize: Vec<&ReductionOpportunityV35> = opportunities
        .iter()
        .filter(|o| o.operation == ReductionOperation::InternalizeSymbol)
        .collect();
    if internalize.is_empty() {
        return Vec::new();
    }

    let pkg = input.pkg;
    let symbols_by_id: FxHashMap<&str, &SurfaceSymbolV35> =
        symbols.iter().map(|s| (s.id.as_str(), s)).collect();
    let ws_sym_by_id: FxHashMap<&str, &spyglass_ts::types::WorkspaceSymbolFact> = input
        .pkg_facts
        .map(|pf| pf.symbols.iter().map(|s| (s.id.as_str(), s)).collect())
        .unwrap_or_default();
    let local_start_line_by_id: FxHashMap<&str, usize> = input
        .local_facts
        .map(|lf| {
            lf.symbols
                .iter()
                .map(|s| (s.id.as_str(), s.start_line))
                .collect()
        })
        .unwrap_or_default();

    let empty_module_exports: BTreeMap<String, ModuleExportFacts> = BTreeMap::new();
    let module_exports = input
        .pkg_facts
        .map_or(&empty_module_exports, |pf| &pf.export_graph.module_exports);

    let mut ordered_eps: Vec<(String, &EntrypointExportGraphFact)> = input
        .pkg_facts
        .map(|pf| {
            pf.export_graph
                .entrypoints
                .iter()
                .map(|ep| {
                    (
                        normalize_entrypoint_name(&ep.entrypoint, pkg.name.as_deref()),
                        ep,
                    )
                })
                .collect()
        })
        .unwrap_or_default();
    ordered_eps.sort_by(|a, b| js_locale_compare(&a.0, &b.0));

    let mut resolved_eps: Vec<(String, &EntrypointExportGraphFact)> = Vec::new();
    let mut unresolved_files: Vec<String> = Vec::new();
    for (norm_name, ep) in ordered_eps {
        if ep.resolved {
            resolved_eps.push((norm_name, ep));
        } else {
            unresolved_files.push(ep.file.clone());
        }
    }

    let mut package_blockers: Vec<PlanBlockerV35> = Vec::new();
    if pkg.export_subpaths.iter().any(|s| s.contains('*')) {
        package_blockers.push(PlanBlockerV35 {
            detail: "Package declares wildcard exports subpaths; public routes cannot be fully enumerated.".to_owned(),
            reason: "wildcard-exports".to_owned(),
        });
    }
    for file in &unresolved_files {
        package_blockers.push(PlanBlockerV35 {
            detail: format!("Entrypoint {file} could not be resolved to an analyzed source file."),
            reason: "unresolved-entrypoint".to_owned(),
        });
    }
    let fully_enumerable = package_blockers.is_empty();

    let mut plans = Vec::with_capacity(internalize.len());
    for opp in internalize {
        let Some(&symbol) = symbols_by_id.get(opp.subject.id.as_str()) else {
            continue;
        };
        let ws_sym = ws_sym_by_id.get(symbol.id.as_str()).copied();
        let start_line = ws_sym
            .map(|s| s.start_line)
            .or_else(|| local_start_line_by_id.get(symbol.id.as_str()).copied());
        let declaration_exports_name = ws_sym.is_some_and(|s| s.exports_under_own_name);

        let mut resolved_routes: Vec<ResolvedRouteEntry<'_>> = Vec::new();
        for (ep_name, ctx) in &resolved_eps {
            let root_entrypoint = pkg.name.as_deref() == Some(ep_name.as_str());
            let Some(raw_names) = ctx.exposed_symbols.get(&symbol.id) else {
                continue;
            };
            let mut names = raw_names.clone();
            names.sort_by(|a, b| js_locale_compare(a, b));
            for exported_name in names {
                resolved_routes.push(resolve_route_for_entrypoint(
                    ctx,
                    ep_name,
                    root_entrypoint,
                    symbol,
                    start_line,
                    &exported_name,
                    module_exports,
                ));
            }
        }

        let mut blockers = package_blockers.clone();
        let mut planned_changes: Vec<PlannedChangeV35> = Vec::new();
        let mut unsupported = !fully_enumerable;
        let mut has_direct = false;
        let declaration_keeps_export =
            declaration_exports_name && !resolved_routes.iter().any(|entry| entry.direct);

        for entry in &resolved_routes {
            let refusal = route_form_refusal(&entry.route, symbol)
                .or_else(|| entrypoint_refusal(entry, symbol))
                .or_else(|| {
                    importer_refusal(
                        entry,
                        symbol,
                        declaration_exports_name,
                        declaration_keeps_export,
                    )
                });
            if let Some(refusal) = refusal {
                unsupported = true;
                blockers.extend(refusal.blockers);
                planned_changes.push(PlannedChangeV35 {
                    description: refusal.change,
                    file: entry.route.file.clone(),
                    kind: PlannedChangeKindV35::Unsupported,
                });
                continue;
            }

            if entry.direct {
                has_direct = true;
                planned_changes.push(PlannedChangeV35 {
                    description: format!(
                        "Remove the export modifier from the declaration of {}.",
                        symbol.name
                    ),
                    file: entry.route.file.clone(),
                    kind: PlannedChangeKindV35::RemovePublicExport,
                });
                continue;
            }

            let name = entry.route.exported_name.as_str();
            let binding = if name == symbol.name {
                name.to_owned()
            } else {
                format!("{} (exposed as {name})", symbol.name)
            };
            if let Some(importers) = entry.context.internal_importers.get(name) {
                for file in sorted_unique_importer_files(importers.iter().map(|i| i.file.as_str()))
                {
                    planned_changes.push(PlannedChangeV35 {
                        description: format!(
                            "Import {binding} from {} instead of the entrypoint {}.",
                            symbol.declaration_file, entry.route.file
                        ),
                        file,
                        kind: PlannedChangeKindV35::RewriteImport,
                    });
                }
            }

            let statement = entry.route.statement.as_deref().unwrap_or("");
            if entry.named_export_count > 1 {
                planned_changes.push(PlannedChangeV35 {
                    description: format!("Remove {} from: {statement}", entry.route.exported_name),
                    file: entry.route.file.clone(),
                    kind: PlannedChangeKindV35::RewritePublicExport,
                });
            } else {
                planned_changes.push(PlannedChangeV35 {
                    description: format!("Remove the statement: {statement}"),
                    file: entry.route.file.clone(),
                    kind: PlannedChangeKindV35::RemovePublicExport,
                });
            }
        }

        if fully_enumerable && resolved_routes.is_empty() {
            unsupported = true;
            blockers.push(PlanBlockerV35 {
                detail: format!(
                    "{} is module-exported but no route through the declared package entrypoints exposes it; it may already be package-internal.",
                    symbol.name
                ),
                reason: "no-public-route".to_owned(),
            });
        }

        if pkg.explicitly_publishable {
            blockers.push(PlanBlockerV35 {
                detail: "Package appears independently publishable (\"private\": false); consumers outside this repository are invisible to the analyzer.".to_owned(),
                reason: "publishable".to_owned(),
            });
        }

        let status = if unsupported {
            PlanStatusV35::Unsupported
        } else if pkg.explicitly_publishable {
            PlanStatusV35::Blocked
        } else {
            PlanStatusV35::Ready
        };

        let repointed = sorted_unique_importer_files(
            planned_changes
                .iter()
                .filter(|c| c.kind == PlannedChangeKindV35::RewriteImport)
                .map(|c| c.file.as_str()),
        );
        let preserved_behavior = if status == PlanStatusV35::Unsupported {
            Vec::new()
        } else {
            let mut list = vec![format!(
                "Declaration remains in {}",
                symbol.declaration_file
            )];
            if repointed.is_empty() {
                list.push("Internal imports and references remain unchanged".to_owned());
            } else {
                list.push(format!(
                    "{} import {} from {} instead of the entrypoint",
                    repointed.join(", "),
                    symbol.name,
                    symbol.declaration_file
                ));
                list.push("Other internal imports and references remain unchanged".to_owned());
            }
            if !has_direct {
                list.push("Internal module exports remain unchanged".to_owned());
            }
            list.push("Runtime behavior unchanged".to_owned());
            list
        };

        let predicted_delta = if status == PlanStatusV35::Unsupported {
            StructuralDeltaV35 {
                exported_symbols: Some(0),
                externally_used_symbols: Some(0),
                total_symbols: Some(0),
                unused_external_exports: Some(0),
                ..StructuralDeltaV35::default()
            }
        } else {
            StructuralDeltaV35 {
                exported_symbols: Some(-1),
                externally_used_symbols: Some(0),
                total_symbols: Some(0),
                unused_external_exports: Some(-1),
                ..StructuralDeltaV35::default()
            }
        };

        let mut public_routes: Vec<PublicExposureRouteV35> =
            resolved_routes.into_iter().map(|e| e.route).collect();
        public_routes.sort_by(|a, b| {
            js_locale_compare(&a.entrypoint, &b.entrypoint)
                .then_with(|| js_locale_compare(&a.file, &b.file))
                .then_with(|| a.line.unwrap_or(0).cmp(&b.line.unwrap_or(0)))
        });

        planned_changes.sort_by(|a, b| {
            js_locale_compare(&a.file, &b.file)
                .then_with(|| js_locale_compare(&a.description, &b.description))
        });

        let mut unique_blockers_map: IndexMap<(String, String), PlanBlockerV35> = IndexMap::new();
        for blocker in blockers {
            unique_blockers_map.insert((blocker.reason.clone(), blocker.detail.clone()), blocker);
        }
        let mut unique_blockers: Vec<PlanBlockerV35> = unique_blockers_map.into_values().collect();
        unique_blockers.sort_by(|a, b| {
            js_locale_compare(&a.reason, &b.reason)
                .then_with(|| js_locale_compare(&a.detail, &b.detail))
        });

        let target = PlanPackageRefV35 {
            package: pkg.name.clone().unwrap_or_else(|| pkg.path.clone()),
            path: pkg.path.clone(),
        };
        let fingerprint = internalize_plan_fingerprint(
            &unique_blockers,
            &planned_changes,
            &public_routes,
            status,
            &opp.subject,
            &target,
        );

        plans.push(InternalizeSymbolPlanV35 {
            blockers: unique_blockers,
            evidence: opp.evidence.clone(),
            fingerprint,
            id: format!("plan:{}", opp.id),
            intelligence: None,
            operation: ReductionOperation::InternalizeSymbol,
            planned_changes,
            predicted_delta,
            preserved_behavior,
            public_routes,
            status,
            subject: opp.subject.clone(),
            target,
        });
    }

    plans
}
