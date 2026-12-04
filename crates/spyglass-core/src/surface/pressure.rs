use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};

use crate::config::policy::StructuralPressurePolicy;
use crate::ordering::js_locale_compare;
use crate::surface::boundary_interactions::{BoundaryInteraction, BoundaryInteractionReport};

crate::wire_enum! {
    pub enum StructuralPressureKind {
        SurfacePressure = "surface-pressure",
        IntegrationPressure = "integration-pressure",
        CentralizationPressure = "centralization-pressure",
        InternalStructurePressure = "internal-structure-pressure",
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PressureDimension {
    Surface,
    Consumption,
    Gravity,
    Boundary,
    Complexity,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BoundaryPressureShape {
    Broad,
    Concentrated,
    Mixed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum EvidenceValue {
    Bool(bool),
    Int(u64),
    Signed(i64),
    Float(f64),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PressureEvidence {
    pub dimension: PressureDimension,
    pub metric: String,
    pub value: EvidenceValue,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArchitecturalIntentProfile {
    pub anchored: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub designed_exports: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publishable: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PressureScope {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuralPressureSignal {
    pub id: String,
    pub kind: StructuralPressureKind,
    pub scope: PressureScope,
    pub dimensions: Vec<PressureDimension>,
    pub intent: ArchitecturalIntentProfile,
    pub evidence: Vec<PressureEvidence>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundaryPressureSignal {
    pub from: String,
    pub to: String,
    pub shape: BoundaryPressureShape,
    pub evidence: Vec<PressureEvidence>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct StructuralPressureInput {
    pub target_id: String,
    pub intent: ArchitecturalIntentProfile,
    pub package_public_symbols: usize,
    pub export_utilization: f64,
    pub unused_external_exports: usize,
    pub primary_consumer_package: Option<String>,
    pub primary_consumer_share: Option<f64>,
    pub consumer_packages: usize,
    pub fan_in: usize,
    pub fan_out: usize,
    pub dependency_reach: f64,
    pub upstream_depth: usize,
    pub downstream_depth: usize,
    pub max_module_depth: usize,
    pub top_internal_module: Option<(String, usize)>,
    pub branch_heavy_functions: usize,
    pub boundary_interactions: BoundaryInteractionReport,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StructuralPressureResult {
    pub target: String,
    pub signals: Vec<StructuralPressureSignal>,
    pub boundaries: Vec<BoundaryPressureSignal>,
}

fn dimensions_of(evidence: &[PressureEvidence]) -> Vec<PressureDimension> {
    let mut seen = Vec::new();
    for item in evidence {
        if !seen.contains(&item.dimension) {
            seen.push(item.dimension);
        }
    }
    seen
}

fn ev(dimension: PressureDimension, metric: &str, value: EvidenceValue) -> PressureEvidence {
    PressureEvidence {
        dimension,
        metric: metric.to_owned(),
        value,
    }
}

fn incoming_destination(report: &BoundaryInteractionReport) -> (String, f64) {
    let mut sites: FxHashMap<&str, usize> = FxHashMap::default();
    for boundary in &report.incoming {
        for contribution in &boundary.destination_modules {
            *sites.entry(contribution.module.as_str()).or_insert(0) += contribution.import_sites;
        }
    }
    let mut entries: Vec<(&str, usize)> = sites.into_iter().collect();
    entries.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
    let total = report.summary.incoming.import_sites;
    let mut top_module = String::new();
    let mut top_share = 0.0_f64;
    for (module, count) in entries {
        let share = if total == 0 {
            0.0
        } else {
            count as f64 / total as f64
        };
        if share > top_share {
            top_module = module.to_owned();
            top_share = share;
        }
    }
    (top_module, top_share)
}

fn build_boundary_signal(
    boundary: &BoundaryInteraction,
    policy: &StructuralPressurePolicy,
) -> Option<BoundaryPressureSignal> {
    let volume = boundary.import_sites >= policy.boundary_min_import_sites
        || boundary
            .symbols
            .references
            .is_some_and(|refs| refs >= policy.boundary_min_references);
    let broad = volume && boundary.symbols.distinct >= policy.boundary_min_symbols;
    let concentrated = boundary.import_sites >= policy.boundary_concentrated_min_import_sites
        && boundary.concentration.destination_module_share >= policy.boundary_concentrated_share;
    let shape = match (broad, concentrated) {
        (true, true) => BoundaryPressureShape::Mixed,
        (true, false) => BoundaryPressureShape::Broad,
        (false, true) => BoundaryPressureShape::Concentrated,
        (false, false) => return None,
    };

    let top_destination = boundary
        .destination_modules
        .iter()
        .find(|contribution| contribution.import_sites > 0);

    let mut evidence = vec![
        ev(
            PressureDimension::Boundary,
            "importSites",
            EvidenceValue::Int(boundary.import_sites as u64),
        ),
        ev(
            PressureDimension::Boundary,
            "symbols",
            EvidenceValue::Int(boundary.symbols.distinct as u64),
        ),
    ];
    if let Some(refs) = boundary.symbols.references {
        evidence.push(ev(
            PressureDimension::Boundary,
            "references",
            EvidenceValue::Int(refs as u64),
        ));
    }
    if let Some(coverage) = boundary.surface_coverage {
        evidence.push(ev(
            PressureDimension::Boundary,
            "surfaceCoverage",
            EvidenceValue::Float(coverage),
        ));
    }
    evidence.push(ev(
        PressureDimension::Boundary,
        "destinationModules",
        EvidenceValue::Int(boundary.breadth.destination_modules as u64),
    ));
    if let Some(top_dst) = top_destination {
        evidence.push(ev(
            PressureDimension::Boundary,
            "topDestinationModule",
            EvidenceValue::Text(top_dst.module.clone()),
        ));
    }
    evidence.push(ev(
        PressureDimension::Boundary,
        "destinationConcentration",
        EvidenceValue::Float(boundary.concentration.destination_module_share),
    ));

    Some(BoundaryPressureSignal {
        from: boundary.from.clone(),
        to: boundary.to.clone(),
        shape,
        evidence,
    })
}

#[must_use]
pub fn analyze_structural_pressure(
    input: &StructuralPressureInput,
    policy: &StructuralPressurePolicy,
) -> StructuralPressureResult {
    let mut signals = Vec::new();
    let summary = &input.boundary_interactions.summary;

    let mut push_signal = |kind: StructuralPressureKind, evidence: Vec<PressureEvidence>| {
        let dimensions = dimensions_of(&evidence);
        signals.push(StructuralPressureSignal {
            id: format!("{}:{}", kind.as_str(), input.target_id),
            kind,
            scope: PressureScope {
                kind: "package".to_owned(),
                id: input.target_id.clone(),
            },
            dimensions,
            intent: input.intent.clone(),
            evidence,
        });
    };

    if input.package_public_symbols >= policy.surface_min_public_symbols
        && input.export_utilization <= policy.surface_max_export_utilization
        && input
            .primary_consumer_share
            .is_some_and(|share| share >= policy.surface_min_primary_consumer_share)
    {
        let externally_used = input
            .package_public_symbols
            .saturating_sub(input.unused_external_exports);
        push_signal(
            StructuralPressureKind::SurfacePressure,
            vec![
                ev(
                    PressureDimension::Surface,
                    "packagePublicSymbols",
                    EvidenceValue::Int(input.package_public_symbols as u64),
                ),
                ev(
                    PressureDimension::Surface,
                    "externallyUsedSymbols",
                    EvidenceValue::Int(externally_used as u64),
                ),
                ev(
                    PressureDimension::Surface,
                    "exportUtilization",
                    EvidenceValue::Float(input.export_utilization),
                ),
                ev(
                    PressureDimension::Consumption,
                    "consumerPackages",
                    EvidenceValue::Int(input.consumer_packages as u64),
                ),
                ev(
                    PressureDimension::Consumption,
                    "primaryConsumerShare",
                    EvidenceValue::Float(input.primary_consumer_share.unwrap_or(0.0)),
                ),
            ],
        );
    }

    if input.fan_out >= policy.integration_min_fan_out
        && input.dependency_reach >= policy.integration_min_dependency_reach
        && summary.outgoing.import_sites >= policy.integration_min_outgoing_import_sites
    {
        push_signal(
            StructuralPressureKind::IntegrationPressure,
            vec![
                ev(
                    PressureDimension::Gravity,
                    "fanOut",
                    EvidenceValue::Int(input.fan_out as u64),
                ),
                ev(
                    PressureDimension::Gravity,
                    "dependencyReach",
                    EvidenceValue::Float(input.dependency_reach),
                ),
                ev(
                    PressureDimension::Boundary,
                    "outgoingPackages",
                    EvidenceValue::Int(summary.outgoing.packages as u64),
                ),
                ev(
                    PressureDimension::Boundary,
                    "outgoingImportSites",
                    EvidenceValue::Int(summary.outgoing.import_sites as u64),
                ),
                ev(
                    PressureDimension::Boundary,
                    "outgoingSymbols",
                    EvidenceValue::Int(summary.outgoing.symbols as u64),
                ),
            ],
        );
    }

    let (dest_module, dest_share) = incoming_destination(&input.boundary_interactions);
    let incoming_references = summary.incoming.references.unwrap_or(0);
    if input.fan_in >= policy.centralization_min_fan_in
        && incoming_references >= policy.centralization_min_incoming_references
        && dest_share >= policy.centralization_min_destination_concentration
    {
        push_signal(
            StructuralPressureKind::CentralizationPressure,
            vec![
                ev(
                    PressureDimension::Gravity,
                    "fanIn",
                    EvidenceValue::Int(input.fan_in as u64),
                ),
                ev(
                    PressureDimension::Boundary,
                    "incomingPackages",
                    EvidenceValue::Int(summary.incoming.packages as u64),
                ),
                ev(
                    PressureDimension::Boundary,
                    "incomingImportSites",
                    EvidenceValue::Int(summary.incoming.import_sites as u64),
                ),
                ev(
                    PressureDimension::Boundary,
                    "incomingReferences",
                    EvidenceValue::Int(incoming_references as u64),
                ),
                ev(
                    PressureDimension::Boundary,
                    "destinationModule",
                    EvidenceValue::Text(dest_module),
                ),
                ev(
                    PressureDimension::Boundary,
                    "destinationConcentration",
                    EvidenceValue::Float(dest_share),
                ),
            ],
        );
    }

    let package_depth = input.upstream_depth.max(input.downstream_depth);
    let depth_delta = input.max_module_depth as i64 - package_depth as i64;
    if depth_delta >= policy.internal_min_depth_delta as i64
        && let Some((top_module, top_fan_in)) = &input.top_internal_module
        && *top_fan_in >= policy.internal_min_top_module_fan_in
        && input.branch_heavy_functions >= policy.internal_min_branch_heavy_functions
    {
        let depth_delta_value = if depth_delta >= 0 {
            EvidenceValue::Int(depth_delta as u64)
        } else {
            EvidenceValue::Signed(depth_delta)
        };
        push_signal(
            StructuralPressureKind::InternalStructurePressure,
            vec![
                ev(
                    PressureDimension::Gravity,
                    "packageDepth",
                    EvidenceValue::Int(package_depth as u64),
                ),
                ev(
                    PressureDimension::Gravity,
                    "maxModuleDepth",
                    EvidenceValue::Int(input.max_module_depth as u64),
                ),
                ev(PressureDimension::Gravity, "depthDelta", depth_delta_value),
                ev(
                    PressureDimension::Gravity,
                    "topInternalModule",
                    EvidenceValue::Text(top_module.clone()),
                ),
                ev(
                    PressureDimension::Gravity,
                    "topInternalModuleFanIn",
                    EvidenceValue::Int(*top_fan_in as u64),
                ),
                ev(
                    PressureDimension::Complexity,
                    "branchHeavyFunctions",
                    EvidenceValue::Int(input.branch_heavy_functions as u64),
                ),
            ],
        );
    }

    let mut boundaries = Vec::new();
    for boundary in input
        .boundary_interactions
        .incoming
        .iter()
        .chain(input.boundary_interactions.outgoing.iter())
    {
        if let Some(signal) = build_boundary_signal(boundary, policy) {
            boundaries.push(signal);
        }
    }

    StructuralPressureResult {
        target: input.target_id.clone(),
        signals,
        boundaries,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::surface::boundary_interactions::{
        BoundaryBreadth, BoundaryConcentration, BoundaryInteractionSummary,
        BoundaryInteractionTotals, BoundaryModuleContribution, BoundarySymbolsSummary,
        BoundaryUsageSummary, UsageNamespace,
    };

    fn make_boundary(
        from: &str,
        to: &str,
        import_sites: usize,
        distinct_symbols: usize,
        references: Option<usize>,
        surface_coverage: Option<f64>,
        dest_modules: Vec<(&str, usize, f64)>,
    ) -> BoundaryInteraction {
        let top_share = dest_modules.first().map_or(0.0, |m| m.2);
        let carrying = dest_modules.iter().filter(|m| m.1 > 0).count();
        BoundaryInteraction {
            from: from.to_owned(),
            to: to.to_owned(),
            module_edges: dest_modules.len(),
            import_sites,
            symbols: BoundarySymbolsSummary {
                distinct: distinct_symbols,
                package_public: references.map(|_| distinct_symbols),
                references,
                references_per_symbol: references.map(|r| {
                    if distinct_symbols == 0 {
                        0.0
                    } else {
                        r as f64 / distinct_symbols as f64
                    }
                }),
            },
            usage: BoundaryUsageSummary {
                namespace: UsageNamespace::Value,
                type_only_symbols: 0,
                value_only_symbols: distinct_symbols,
                both_symbols: 0,
            },
            surface_coverage,
            breadth: BoundaryBreadth {
                source_modules: 1,
                destination_modules: carrying,
            },
            concentration: BoundaryConcentration {
                source_module_share: 1.0,
                destination_module_share: top_share,
            },
            source_modules: Vec::new(),
            destination_modules: dest_modules
                .into_iter()
                .map(|(module, sites, share)| BoundaryModuleContribution {
                    module: module.to_owned(),
                    module_edges: 1,
                    import_sites: sites,
                    references: references.map(|_| sites),
                    symbols: 1,
                    share,
                })
                .collect(),
        }
    }

    fn base_input(boundary_interactions: BoundaryInteractionReport) -> StructuralPressureInput {
        StructuralPressureInput {
            target_id: "@acme/core".to_owned(),
            intent: ArchitecturalIntentProfile {
                anchored: true,
                anchor_reason: Some("public-sdk".to_owned()),
                designed_exports: Some(true),
                publishable: Some(true),
            },
            package_public_symbols: 0,
            export_utilization: 1.0,
            unused_external_exports: 0,
            primary_consumer_package: None,
            primary_consumer_share: None,
            consumer_packages: 0,
            fan_in: 0,
            fan_out: 0,
            dependency_reach: 0.0,
            upstream_depth: 0,
            downstream_depth: 0,
            max_module_depth: 0,
            top_internal_module: None,
            branch_heavy_functions: 0,
            boundary_interactions,
        }
    }

    fn empty_report(target: &str) -> BoundaryInteractionReport {
        BoundaryInteractionReport {
            target: target.to_owned(),
            summary: BoundaryInteractionSummary {
                incoming: BoundaryInteractionTotals {
                    import_sites: 0,
                    module_edges: 0,
                    packages: 0,
                    references: Some(0),
                    symbols: 0,
                },
                outgoing: BoundaryInteractionTotals {
                    import_sites: 0,
                    module_edges: 0,
                    packages: 0,
                    references: None,
                    symbols: 0,
                },
                through_paths: 0,
            },
            incoming: Vec::new(),
            outgoing: Vec::new(),
        }
    }

    #[test]
    fn emits_all_four_package_signals_with_aggregated_concentration_and_wire_schema() {
        let policy = StructuralPressurePolicy::default();
        let incoming = vec![
            make_boundary(
                "@acme/a",
                "@acme/core",
                6,
                4,
                Some(30),
                Some(0.2),
                vec![
                    ("packages/core/src/hub.ts", 4, 4.0 / 6.0),
                    ("packages/core/src/other.ts", 2, 2.0 / 6.0),
                ],
            ),
            make_boundary(
                "@acme/b",
                "@acme/core",
                4,
                3,
                Some(20),
                Some(0.15),
                vec![("packages/core/src/hub.ts", 4, 1.0)],
            ),
        ];
        let outgoing = vec![make_boundary(
            "@acme/core",
            "@acme/util",
            30,
            10,
            None,
            None,
            vec![("packages/util/src/index.ts", 50, 1.0)],
        )];
        let report = BoundaryInteractionReport {
            target: "@acme/core".to_owned(),
            summary: BoundaryInteractionSummary {
                incoming: BoundaryInteractionTotals {
                    import_sites: 10,
                    module_edges: 3,
                    packages: 2,
                    references: Some(120),
                    symbols: 6,
                },
                outgoing: BoundaryInteractionTotals {
                    import_sites: 50,
                    module_edges: 1,
                    packages: 1,
                    references: None,
                    symbols: 10,
                },
                through_paths: 2,
            },
            incoming,
            outgoing,
        };

        let mut input = base_input(report);
        input.package_public_symbols = 50;
        input.unused_external_exports = 40;
        input.export_utilization = 0.2;
        input.primary_consumer_package = Some("@acme/a".to_owned());
        input.primary_consumer_share = Some(0.9);
        input.consumer_packages = 2;
        input.fan_in = 5;
        input.fan_out = 5;
        input.dependency_reach = 0.75;
        input.upstream_depth = 1;
        input.downstream_depth = 1;
        input.max_module_depth = 12;
        input.top_internal_module = Some(("packages/core/src/engine.ts".to_owned(), 25));
        input.branch_heavy_functions = 10;

        let result = analyze_structural_pressure(&input, &policy);
        assert_eq!(result.target, "@acme/core");
        assert_eq!(result.signals.len(), 4);

        let surface = &result.signals[0];
        assert_eq!(surface.id, "surface-pressure:@acme/core");
        assert_eq!(surface.kind, StructuralPressureKind::SurfacePressure);
        assert_eq!(surface.scope.kind, "package");
        assert_eq!(surface.scope.id, "@acme/core");
        assert_eq!(
            surface.dimensions,
            vec![PressureDimension::Surface, PressureDimension::Consumption]
        );
        assert!(surface.intent.anchored);
        assert_eq!(
            surface.evidence[1],
            ev(
                PressureDimension::Surface,
                "externallyUsedSymbols",
                EvidenceValue::Int(10),
            )
        );

        let integration = &result.signals[1];
        assert_eq!(
            integration.kind,
            StructuralPressureKind::IntegrationPressure
        );
        assert_eq!(
            integration.dimensions,
            vec![PressureDimension::Gravity, PressureDimension::Boundary]
        );

        let centralization = &result.signals[2];
        assert_eq!(
            centralization.kind,
            StructuralPressureKind::CentralizationPressure
        );
        assert_eq!(
            centralization.evidence[4],
            ev(
                PressureDimension::Boundary,
                "destinationModule",
                EvidenceValue::Text("packages/core/src/hub.ts".to_owned()),
            )
        );
        assert_eq!(
            centralization.evidence[5],
            ev(
                PressureDimension::Boundary,
                "destinationConcentration",
                EvidenceValue::Float(0.8),
            )
        );

        let internal = &result.signals[3];
        assert_eq!(
            internal.kind,
            StructuralPressureKind::InternalStructurePressure
        );
        assert_eq!(
            internal.dimensions,
            vec![PressureDimension::Gravity, PressureDimension::Complexity]
        );
        assert_eq!(
            internal.evidence[2],
            ev(
                PressureDimension::Gravity,
                "depthDelta",
                EvidenceValue::Int(11),
            )
        );

        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json["signals"][0]["scope"]["type"], "package");
        assert_eq!(json["signals"][0]["kind"], "surface-pressure");
    }

    #[test]
    fn negative_depth_delta_does_not_trigger_internal_structure_when_min_delta_is_zero() {
        let policy = StructuralPressurePolicy {
            internal_min_depth_delta: 0,
            ..StructuralPressurePolicy::default()
        };

        let mut input = base_input(empty_report("@acme/core"));
        input.upstream_depth = 4;
        input.downstream_depth = 2;
        input.max_module_depth = 1;
        input.top_internal_module = Some(("packages/core/src/a.ts".to_owned(), 50));
        input.branch_heavy_functions = 20;

        let result = analyze_structural_pressure(&input, &policy);
        assert!(result.signals.is_empty());
    }

    #[test]
    fn classifies_broad_concentrated_and_mixed_boundary_shapes_with_evidence() {
        let policy = StructuralPressurePolicy::default();
        let broad_only = make_boundary(
            "@acme/broad",
            "@acme/core",
            60,
            26,
            Some(120),
            Some(0.4),
            vec![
                ("packages/core/src/a.ts", 20, 0.33),
                ("packages/core/src/b.ts", 20, 0.33),
                ("packages/core/src/c.ts", 20, 0.34),
            ],
        );
        let concentrated_only = make_boundary(
            "@acme/conc",
            "@acme/core",
            24,
            2,
            Some(24),
            Some(0.1),
            vec![("packages/core/src/hot.ts", 24, 1.0)],
        );
        let mixed = make_boundary(
            "@acme/core",
            "@acme/mixed",
            60,
            26,
            None,
            None,
            vec![("packages/mixed/src/hot.ts", 55, 0.92)],
        );
        let below_threshold = make_boundary(
            "@acme/core",
            "@acme/quiet",
            2,
            1,
            None,
            None,
            vec![("packages/quiet/src/a.ts", 2, 1.0)],
        );

        let report = BoundaryInteractionReport {
            target: "@acme/core".to_owned(),
            summary: BoundaryInteractionSummary {
                incoming: BoundaryInteractionTotals {
                    import_sites: 35,
                    module_edges: 3,
                    packages: 2,
                    references: Some(72),
                    symbols: 14,
                },
                outgoing: BoundaryInteractionTotals {
                    import_sites: 27,
                    module_edges: 2,
                    packages: 2,
                    references: None,
                    symbols: 13,
                },
                through_paths: 4,
            },
            incoming: vec![broad_only, concentrated_only],
            outgoing: vec![mixed, below_threshold],
        };

        let result = analyze_structural_pressure(&base_input(report), &policy);
        assert_eq!(result.boundaries.len(), 3);
        assert_eq!(result.boundaries[0].from, "@acme/broad");
        assert_eq!(result.boundaries[0].shape, BoundaryPressureShape::Broad);
        assert!(
            result.boundaries[0]
                .evidence
                .iter()
                .any(|e| e.metric == "references")
        );
        assert!(
            result.boundaries[0]
                .evidence
                .iter()
                .any(|e| e.metric == "surfaceCoverage")
        );

        assert_eq!(result.boundaries[1].from, "@acme/conc");
        assert_eq!(
            result.boundaries[1].shape,
            BoundaryPressureShape::Concentrated
        );
        assert!(
            result.boundaries[1]
                .evidence
                .iter()
                .any(|e| e.metric == "topDestinationModule"
                    && e.value == EvidenceValue::Text("packages/core/src/hot.ts".to_owned()))
        );

        assert_eq!(result.boundaries[2].to, "@acme/mixed");
        assert_eq!(result.boundaries[2].shape, BoundaryPressureShape::Mixed);
        assert!(
            !result.boundaries[2]
                .evidence
                .iter()
                .any(|e| e.metric == "references")
        );
    }
}
