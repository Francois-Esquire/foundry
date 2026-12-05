use serde::{Deserialize, Serialize};

use super::domains::DomainDeclaration;
use super::rules::Rule;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum HistoryStrategy {
    Monthly,
    EvenlySpaced,
    EveryNCommits,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HistoryConfig {
    pub checkpoints: usize,
    pub every: usize,
    pub range: String,
    pub strategy: HistoryStrategy,
}

impl Default for HistoryConfig {
    fn default() -> Self {
        Self {
            checkpoints: 12,
            every: 100,
            range: "1y".into(),
            strategy: HistoryStrategy::Monthly,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceConfig {
    #[serde(default)]
    pub domains: Vec<DomainDeclaration>,
    #[serde(default)]
    pub exclude: Vec<String>,
    #[serde(default)]
    pub history: HistoryConfig,
    #[serde(default)]
    pub rules: Vec<Rule>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deserializes_partial_history_config_with_defaults() {
        let cfg: WorkspaceConfig = serde_json::from_str(r#"{"history":{"range":"6m"}}"#).unwrap();
        assert_eq!(cfg.history.range, "6m");
        assert_eq!(cfg.history.checkpoints, 12);
        assert_eq!(cfg.history.every, 100);
        assert_eq!(cfg.history.strategy, HistoryStrategy::Monthly);
    }
}
