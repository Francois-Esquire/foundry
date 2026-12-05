use std::collections::BTreeMap;

use serde::{Deserialize, Serialize, Serializer};

use crate::config::policy::CompositionRootPolicy;
use crate::internals::composition::CompositionRoleKind;

use super::types::InternalRewiringScenarioKind;

const MAX_SAFE_JS_INTEGER: f64 = 9_007_199_254_740_991.0;

fn serialize_js_number<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    let v = *value;
    if v.is_finite()
        && v.fract() == 0.0
        && (-MAX_SAFE_JS_INTEGER..=MAX_SAFE_JS_INTEGER).contains(&v)
    {
        if v == 0.0 {
            return serializer.serialize_i64(0);
        }
        return serializer.serialize_i64(v as i64);
    }
    serializer.serialize_f64(v)
}

#[must_use]
pub fn format_js_number(value: f64) -> String {
    if value.is_finite()
        && value.fract() == 0.0
        && (-MAX_SAFE_JS_INTEGER..=MAX_SAFE_JS_INTEGER).contains(&value)
    {
        if value == 0.0 {
            return "0".to_owned();
        }
        return format!("{}", value as i64);
    }
    format!("{value}")
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlignmentPolicy {
    #[serde(serialize_with = "serialize_js_number")]
    pub minimum_support_ratio: f64,
}

impl Default for AlignmentPolicy {
    fn default() -> Self {
        Self {
            minimum_support_ratio: 4.0,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosurePolicy {
    pub large_share: f64,
}

impl Default for ClosurePolicy {
    fn default() -> Self {
        Self { large_share: 0.5 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewiringCompositionRootPolicy {
    pub minimum_responsibilities: usize,
    pub maximum_exported_symbols: usize,
    pub minimum_wiring_sites: usize,
    pub minimum_wired_responsibilities: usize,
}

impl Default for RewiringCompositionRootPolicy {
    fn default() -> Self {
        Self {
            minimum_responsibilities: 3,
            maximum_exported_symbols: 3,
            minimum_wiring_sites: 2,
            minimum_wired_responsibilities: 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContractPolicy {
    pub minimum_symbols: usize,
}

impl Default for ContractPolicy {
    fn default() -> Self {
        Self { minimum_symbols: 2 }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndirectionPolicy {
    pub maximum_providers: usize,
    pub maximum_exported_symbols: usize,
    pub maximum_statements: usize,
}

impl Default for IndirectionPolicy {
    fn default() -> Self {
        Self {
            maximum_providers: 1,
            maximum_exported_symbols: 2,
            maximum_statements: 15,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrchestrationPolicy {
    pub maximum_exported_symbols: usize,
}

impl Default for OrchestrationPolicy {
    fn default() -> Self {
        Self {
            maximum_exported_symbols: 6,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitPolicy {
    pub minimum_group_symbols: usize,
}

impl Default for SplitPolicy {
    fn default() -> Self {
        Self {
            minimum_group_symbols: 2,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfacePolicy {
    pub minimum_target_modules: usize,
    pub minimum_symbols: usize,
}

impl Default for SurfacePolicy {
    fn default() -> Self {
        Self {
            minimum_target_modules: 3,
            minimum_symbols: 3,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalRewiringPolicy {
    pub alignment: AlignmentPolicy,
    pub candidate_modules: usize,
    pub closure: ClosurePolicy,
    pub composition_root: RewiringCompositionRootPolicy,
    pub contract: ContractPolicy,
    pub indirection: IndirectionPolicy,
    pub orchestration: OrchestrationPolicy,
    pub split: SplitPolicy,
    pub surface: SurfacePolicy,
}

impl Default for InternalRewiringPolicy {
    fn default() -> Self {
        Self {
            alignment: AlignmentPolicy::default(),
            candidate_modules: 3,
            closure: ClosurePolicy::default(),
            composition_root: RewiringCompositionRootPolicy::default(),
            contract: ContractPolicy::default(),
            indirection: IndirectionPolicy::default(),
            orchestration: OrchestrationPolicy::default(),
            split: SplitPolicy::default(),
            surface: SurfacePolicy::default(),
        }
    }
}

impl InternalRewiringPolicy {
    #[must_use]
    pub fn from_composition_root(root: &CompositionRootPolicy) -> Self {
        Self {
            composition_root: RewiringCompositionRootPolicy {
                minimum_responsibilities: root.minimum_responsibilities,
                maximum_exported_symbols: root.maximum_exported_symbols,
                minimum_wiring_sites: root.minimum_wiring_sites,
                minimum_wired_responsibilities: root.minimum_wired_responsibilities,
            },
            orchestration: OrchestrationPolicy {
                maximum_exported_symbols: root.orchestration_max_exported_symbols,
            },
            ..Self::default()
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InternalRewiringReportPolicy {
    pub alignment: AlignmentPolicy,
    pub candidate_modules: usize,
    pub closure: ClosurePolicy,
    pub composition_role_definitions: BTreeMap<String, String>,
    pub composition_roles: Vec<CompositionRoleKind>,
    pub composition_root: RewiringCompositionRootPolicy,
    pub contract: ContractPolicy,
    pub eligibility: BTreeMap<InternalRewiringScenarioKind, String>,
    pub identity: String,
    pub indirection: IndirectionPolicy,
    pub kind_definitions: BTreeMap<InternalRewiringScenarioKind, String>,
    pub kinds: Vec<InternalRewiringScenarioKind>,
    pub orchestration: OrchestrationPolicy,
    pub order: String,
    pub ranking: String,
    pub split: SplitPolicy,
    pub surface: SurfacePolicy,
    pub targets: String,
}
