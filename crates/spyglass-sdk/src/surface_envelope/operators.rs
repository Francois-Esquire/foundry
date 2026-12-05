use std::collections::BTreeSet;

use indexmap::IndexMap;
use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::ordering::js_locale_compare;
use spyglass_core::surface::opportunities::ReductionOperation;

use super::opportunities::ReductionOpportunityV35;
use super::types::{PlanStatusV35, ReductionPlanV35};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorCapabilitiesV35 {
    pub apply: bool,
    pub plan: bool,
    pub validate: bool,
    pub verify: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorPlanCountsV35 {
    pub blocked: usize,
    pub ready: usize,
    pub unsupported: usize,
}

fn serialize_index_map<S>(map: &IndexMap<String, usize>, serializer: S) -> Result<S::Ok, S::Error>
where
    S: serde::Serializer,
{
    use serde::ser::SerializeMap;
    let mut ser = serializer.serialize_map(Some(map.len()))?;
    for (k, v) in map {
        ser.serialize_entry(k, v)?;
    }
    ser.end()
}

fn deserialize_index_map<'de, D>(deserializer: D) -> Result<IndexMap<String, usize>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    struct IndexMapVisitor;
    impl<'de> serde::de::Visitor<'de> for IndexMapVisitor {
        type Value = IndexMap<String, usize>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a map of reason strings to counts")
        }

        fn visit_map<M>(self, mut access: M) -> Result<Self::Value, M::Error>
        where
            M: serde::de::MapAccess<'de>,
        {
            let mut map = IndexMap::with_capacity(access.size_hint().unwrap_or(0));
            while let Some((k, v)) = access.next_entry()? {
                map.insert(k, v);
            }
            Ok(map)
        }
    }
    deserializer.deserialize_map(IndexMapVisitor)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OperatorSummaryV35 {
    pub capabilities: OperatorCapabilitiesV35,
    pub id: String,
    pub opportunities: usize,
    pub plans: OperatorPlanCountsV35,
    #[serde(
        serialize_with = "serialize_index_map",
        deserialize_with = "deserialize_index_map"
    )]
    pub unsupported_reasons: IndexMap<String, usize>,
}

pub(super) fn build_operator_summaries_v35(
    opportunities: &[ReductionOpportunityV35],
    plans: &[ReductionPlanV35],
) -> Vec<OperatorSummaryV35> {
    let specs = [
        (
            "internalize-export",
            ReductionOperation::InternalizeSymbol,
            OperatorCapabilitiesV35 {
                apply: true,
                plan: true,
                validate: true,
                verify: true,
            },
        ),
        (
            "fold-package",
            ReductionOperation::FoldPackage,
            OperatorCapabilitiesV35 {
                apply: false,
                plan: true,
                validate: true,
                verify: false,
            },
        ),
    ];

    specs
        .into_iter()
        .map(|(id, op, capabilities)| {
            let opp_count = opportunities.iter().filter(|o| o.operation == op).count();
            let own: Vec<&ReductionPlanV35> =
                plans.iter().filter(|p| p.operation() == op).collect();

            let blocked = own
                .iter()
                .filter(|p| p.status() == PlanStatusV35::Blocked)
                .count();
            let ready = own
                .iter()
                .filter(|p| p.status() == PlanStatusV35::Ready)
                .count();
            let unsupported = own
                .iter()
                .filter(|p| p.status() == PlanStatusV35::Unsupported)
                .count();

            let mut reason_counts: FxHashMap<&str, usize> = FxHashMap::default();
            for plan in &own {
                if plan.status() != PlanStatusV35::Unsupported {
                    continue;
                }
                let unique: BTreeSet<&str> =
                    plan.blockers().iter().map(|b| b.reason.as_str()).collect();
                for reason in unique {
                    *reason_counts.entry(reason).or_insert(0) += 1;
                }
            }
            let mut sorted_reasons: Vec<(&str, usize)> = reason_counts.into_iter().collect();
            sorted_reasons.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| js_locale_compare(a.0, b.0)));
            let unsupported_reasons: IndexMap<String, usize> = sorted_reasons
                .into_iter()
                .map(|(reason, count)| (reason.to_owned(), count))
                .collect();

            OperatorSummaryV35 {
                capabilities,
                id: id.to_owned(),
                opportunities: opp_count,
                plans: OperatorPlanCountsV35 {
                    blocked,
                    ready,
                    unsupported,
                },
                unsupported_reasons,
            }
        })
        .collect()
}
