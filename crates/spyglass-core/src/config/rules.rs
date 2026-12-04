use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::facets::{FacetError, covers, validate_facet};
use crate::hash::sha256_prefix16;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum RuleOperator {
    Internalize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RuleEffect {
    Permit,
    Require,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rule {
    pub effect: RuleEffect,
    pub operator: RuleOperator,
    pub subject: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum RuleError {
    #[error("rules[{index}] has invalid subject '{subject}': {source}")]
    InvalidSubject {
        index: usize,
        subject: String,
        #[source]
        source: FacetError,
    },
    #[error("rules[{index}] repeats rules[{earlier}]")]
    Duplicate { index: usize, earlier: usize },
    #[error(
        "rules[{index}] names the operator and subject of rules[{earlier}] again, and a require permits too, so keep only the require"
    )]
    RedundantPermitRequire { index: usize, earlier: usize },
}

pub fn validate_rules(rules: &[Rule]) -> Result<(), RuleError> {
    let mut first: FxHashMap<(RuleOperator, &str), (RuleEffect, usize)> = FxHashMap::default();
    for (index, rule) in rules.iter().enumerate() {
        validate_facet(&rule.subject).map_err(|source| RuleError::InvalidSubject {
            index,
            subject: rule.subject.clone(),
            source,
        })?;
        let key = (rule.operator, rule.subject.as_str());
        if let Some(&(earlier_effect, earlier)) = first.get(&key) {
            if earlier_effect == rule.effect {
                return Err(RuleError::Duplicate { index, earlier });
            }
            return Err(RuleError::RedundantPermitRequire { index, earlier });
        }
        first.insert(key, (rule.effect, index));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RuleCheckTarget {
    pub operator: RuleOperator,
    pub operator_id: String,
    pub place: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulePermission {
    pub operator_id: String,
    pub place: String,
    pub rules: Vec<usize>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuleRefusal {
    pub operator: RuleOperator,
    pub operator_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RulePermits {
    pub permitted: Vec<RulePermission>,
    pub refused: Vec<RuleRefusal>,
}

#[must_use]
pub fn permits(rules: &[Rule], targets: &[RuleCheckTarget]) -> RulePermits {
    let mut permitted = Vec::new();
    let mut refused = Vec::new();
    for target in targets {
        let matched: Vec<usize> = target.place.as_deref().map_or_else(Vec::new, |place| {
            rules
                .iter()
                .enumerate()
                .filter_map(|(idx, rule)| {
                    (rule.operator == target.operator && covers(&rule.subject, place))
                        .then_some(idx)
                })
                .collect()
        });
        if let Some(place) = &target.place
            && !matched.is_empty()
        {
            permitted.push(RulePermission {
                operator_id: target.operator_id.clone(),
                place: place.clone(),
                rules: matched,
            });
        } else {
            refused.push(RuleRefusal {
                operator: target.operator,
                operator_id: target.operator_id.clone(),
                place: target.place.clone(),
            });
        }
    }
    RulePermits { permitted, refused }
}

#[must_use]
pub fn canonical_rules(rules: &[Rule]) -> Vec<Rule> {
    rules.to_vec()
}

#[must_use]
pub fn rule_fingerprint(rules: &[Rule]) -> String {
    let serialized = serde_json::to_string(&canonical_rules(rules)).unwrap_or_default();
    sha256_prefix16(serialized.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enforces_duplicates_and_require_implies_permit() {
        let rules = vec![Rule {
            effect: RuleEffect::Require,
            operator: RuleOperator::Internalize,
            subject: "packages/core".into(),
        }];
        assert!(validate_rules(&rules).is_ok());

        let redundant = vec![
            rules[0].clone(),
            Rule {
                effect: RuleEffect::Permit,
                operator: RuleOperator::Internalize,
                subject: "packages/core".into(),
            },
        ];
        assert!(matches!(
            validate_rules(&redundant),
            Err(RuleError::RedundantPermitRequire {
                index: 1,
                earlier: 0
            })
        ));

        let result = permits(
            &rules,
            &[
                RuleCheckTarget {
                    operator: RuleOperator::Internalize,
                    operator_id: "op-1".into(),
                    place: Some("packages/core/src/a.ts#foo".into()),
                },
                RuleCheckTarget {
                    operator: RuleOperator::Internalize,
                    operator_id: "op-2".into(),
                    place: Some("packages/other/src/b.ts#bar".into()),
                },
            ],
        );
        assert_eq!(result.permitted.len(), 1);
        assert_eq!(result.refused.len(), 1);
        assert_eq!(rule_fingerprint(&rules).len(), 16);
    }
}
