use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HotspotSignal {
    FrequentChange,
    BranchHeavy,
    DeepControlFlow,
    ComplexityDense,
    ArchitecturallyCentral,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHotspot {
    pub file: String,
    pub commits: u64,
    pub commit_percentile: f64,
    pub complexity_percentile: f64,
    pub max_control_flow_decisions: usize,
    pub signals: Vec<HotspotSignal>,
}
