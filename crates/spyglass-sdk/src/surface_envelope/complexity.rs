use serde::{Deserialize, Serialize};
use spyglass_core::ordering::{js_locale_compare, nearest_rank_usize, share};
use spyglass_ts::types::FunctionComplexityFact;

use super::types::SurfaceCoreInputV35;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricDistributionV35 {
    pub max: usize,
    pub p50: usize,
    pub p90: usize,
    pub p95: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetricAggregateV35 {
    pub average: f64,
    pub distribution: MetricDistributionV35,
    pub total: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalComplexitySummaryV35 {
    pub control_flow_decisions: MetricAggregateV35,
    pub decisions: MetricAggregateV35,
    pub functions_analyzed: usize,
    pub nesting: MetricAggregateV35,
    pub parameters: MetricAggregateV35,
    pub statements: MetricAggregateV35,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalComplexityReportV35 {
    pub functions: Vec<FunctionComplexityFact>,
    pub summary: LocalComplexitySummaryV35,
}

impl PartialEq for LocalComplexityReportV35 {
    fn eq(&self, other: &Self) -> bool {
        self.summary == other.summary
            && self.functions.len() == other.functions.len()
            && self
                .functions
                .iter()
                .zip(other.functions.iter())
                .all(|(a, b)| {
                    a.id == b.id
                        && a.file == b.file
                        && a.line == b.line
                        && a.name == b.name
                        && a.kind == b.kind
                        && a.exported == b.exported
                        && a.package_public == b.package_public
                        && a.owner_symbol_id == b.owner_symbol_id
                        && a.metrics.statements == b.metrics.statements
                        && serde_json::to_value(&a.metrics).ok()
                            == serde_json::to_value(&b.metrics).ok()
                })
    }
}

fn distribution_usize(values: &[usize]) -> MetricDistributionV35 {
    if values.is_empty() {
        return MetricDistributionV35 {
            max: 0,
            p50: 0,
            p90: 0,
            p95: 0,
        };
    }
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    MetricDistributionV35 {
        max: sorted.last().copied().unwrap_or(0),
        p50: nearest_rank_usize(&sorted, 0.5),
        p90: nearest_rank_usize(&sorted, 0.9),
        p95: nearest_rank_usize(&sorted, 0.95),
    }
}

fn aggregate_usize(values: &[usize]) -> MetricAggregateV35 {
    let total: usize = values.iter().sum();
    MetricAggregateV35 {
        average: share(total, values.len()),
        distribution: distribution_usize(values),
        total,
    }
}

pub(super) fn summarize_local_complexity_v35(
    functions: &[FunctionComplexityFact],
) -> LocalComplexitySummaryV35 {
    let cf: Vec<usize> = functions
        .iter()
        .map(|f| f.metrics.decisions.control_flow)
        .collect();
    let decisions: Vec<usize> = functions
        .iter()
        .map(|f| f.metrics.decisions.total)
        .collect();
    let nesting: Vec<usize> = functions.iter().map(|f| f.metrics.nesting.max).collect();
    let params: Vec<usize> = functions
        .iter()
        .map(|f| f.metrics.parameters.total)
        .collect();
    let statements: Vec<usize> = functions.iter().map(|f| f.metrics.statements).collect();

    LocalComplexitySummaryV35 {
        control_flow_decisions: aggregate_usize(&cf),
        decisions: aggregate_usize(&decisions),
        functions_analyzed: functions.len(),
        nesting: aggregate_usize(&nesting),
        parameters: aggregate_usize(&params),
        statements: aggregate_usize(&statements),
    }
}

pub(super) fn build_local_complexity_v35(
    input: &SurfaceCoreInputV35<'_>,
) -> LocalComplexityReportV35 {
    let mut functions: Vec<FunctionComplexityFact> = input
        .local_facts
        .map(|lf| lf.functions.clone())
        .unwrap_or_default();

    if let Some(pf) = input.pkg_facts {
        for func in &mut functions {
            if let Some(&bool_count) = pf.boolean_parameters.get(&func.id) {
                func.metrics.parameters.boolean = bool_count;
            }
        }
    }

    functions.sort_by(|a, b| {
        js_locale_compare(&a.file, &b.file)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| js_locale_compare(&a.name, &b.name))
    });

    let summary = summarize_local_complexity_v35(&functions);
    LocalComplexityReportV35 { functions, summary }
}
