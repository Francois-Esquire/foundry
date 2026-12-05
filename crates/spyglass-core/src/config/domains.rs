use rustc_hash::FxHashSet;
use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::facets::{FacetError, covers, validate_facet};
use crate::ordering::sorted_unique;

pub const MAX_DOMAIN_NESTING: usize = 64;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DomainDeclaration {
    pub name: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub facets: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub domains: Vec<DomainDeclaration>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight: Option<f64>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct FlatDomain<'a> {
    pub declaration: &'a DomainDeclaration,
    pub parents: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum DomainError {
    #[error("domain name '{0}' must match /^[a-z][a-z0-9-]*$/")]
    InvalidName(String),
    #[error("duplicate domain name '{0}'")]
    DuplicateName(String),
    #[error("domain '{0}' exceeds maximum nesting depth of {MAX_DOMAIN_NESTING}")]
    MaxNestingExceeded(String),
    #[error("domain '{0}' must declare at least one facet or nested domain")]
    EmptyDomain(String),
    #[error("domain '{domain}' repeats facet '{facet}'")]
    DuplicateFacet { domain: String, facet: String },
    #[error("domain '{domain}' has invalid facet '{facet}': {source}")]
    InvalidFacet {
        domain: String,
        facet: String,
        #[source]
        source: FacetError,
    },
    #[error("domain '{0}' reason must be non-empty and trimmed")]
    InvalidReason(String),
    #[error("domain '{0}' weight must be a finite number in [0, 1]")]
    InvalidWeight(String),
}

pub fn validate_domains(domains: &[DomainDeclaration]) -> Result<(), DomainError> {
    let mut seen_names = FxHashSet::default();
    for domain in domains {
        validate_node(domain, 0, &mut seen_names)?;
    }
    Ok(())
}

fn validate_node(
    domain: &DomainDeclaration,
    depth: usize,
    seen_names: &mut FxHashSet<String>,
) -> Result<(), DomainError> {
    if depth >= MAX_DOMAIN_NESTING {
        return Err(DomainError::MaxNestingExceeded(domain.name.clone()));
    }
    if !is_valid_domain_name(&domain.name) {
        return Err(DomainError::InvalidName(domain.name.clone()));
    }
    if !seen_names.insert(domain.name.clone()) {
        return Err(DomainError::DuplicateName(domain.name.clone()));
    }
    if domain.facets.is_empty() && domain.domains.is_empty() {
        return Err(DomainError::EmptyDomain(domain.name.clone()));
    }
    if let Some(reason) = &domain.reason
        && (reason.is_empty() || reason.trim() != reason)
    {
        return Err(DomainError::InvalidReason(domain.name.clone()));
    }
    if let Some(w) = domain.weight
        && !(w.is_finite() && (0.0..=1.0).contains(&w))
    {
        return Err(DomainError::InvalidWeight(domain.name.clone()));
    }
    let mut seen_facets = FxHashSet::default();
    for facet in &domain.facets {
        validate_facet(facet).map_err(|source| DomainError::InvalidFacet {
            domain: domain.name.clone(),
            facet: facet.clone(),
            source,
        })?;
        if !seen_facets.insert(facet.as_str()) {
            return Err(DomainError::DuplicateFacet {
                domain: domain.name.clone(),
                facet: facet.clone(),
            });
        }
    }
    for child in &domain.domains {
        validate_node(child, depth + 1, seen_names)?;
    }
    Ok(())
}

fn is_valid_domain_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    first.is_ascii_lowercase()
        && bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[must_use]
pub fn flatten_domains(domains: &[DomainDeclaration]) -> Vec<FlatDomain<'_>> {
    fn visit<'a>(
        nodes: &'a [DomainDeclaration],
        parents: &[String],
        out: &mut Vec<FlatDomain<'a>>,
    ) {
        for node in nodes {
            out.push(FlatDomain {
                declaration: node,
                parents: parents.to_vec(),
            });
            if !node.domains.is_empty() {
                let mut next_parents = parents.to_vec();
                next_parents.push(node.name.clone());
                visit(&node.domains, &next_parents, out);
            }
        }
    }
    let mut out = Vec::new();
    visit(domains, &[], &mut out);
    out
}

#[must_use]
pub fn domains_of_place(flat: &[FlatDomain<'_>], place: &str) -> Vec<String> {
    let mut names = Vec::new();
    for entry in flat {
        if entry.declaration.facets.iter().any(|f| covers(f, place)) {
            names.extend(entry.parents.iter().cloned());
            names.push(entry.declaration.name.clone());
        }
    }
    sorted_unique(names)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_propagates_nested_domain_membership() {
        let domains = vec![DomainDeclaration {
            name: "billing".into(),
            facets: vec!["packages/billing".into()],
            domains: vec![DomainDeclaration {
                name: "invoicing".into(),
                facets: vec!["packages/invoices/src/render.ts".into()],
                domains: vec![],
                reason: None,
                weight: Some(0.5),
            }],
            reason: Some("Owns money flows".into()),
            weight: None,
        }];
        assert!(validate_domains(&domains).is_ok());
        let flat = flatten_domains(&domains);
        assert_eq!(
            domains_of_place(&flat, "packages/invoices/src/render.ts#format"),
            vec!["billing", "invoicing"]
        );
    }

    #[test]
    fn validates_domain_weight_bounds_and_finiteness() {
        let make = |weight| {
            vec![DomainDeclaration {
                name: "billing".into(),
                facets: vec!["packages/billing".into()],
                domains: vec![],
                reason: None,
                weight,
            }]
        };
        assert!(validate_domains(&make(Some(0.0))).is_ok());
        assert!(validate_domains(&make(Some(1.0))).is_ok());
        assert_eq!(
            validate_domains(&make(Some(-0.1))),
            Err(DomainError::InvalidWeight("billing".into()))
        );
        assert_eq!(
            validate_domains(&make(Some(1.1))),
            Err(DomainError::InvalidWeight("billing".into()))
        );
        assert_eq!(
            validate_domains(&make(Some(f64::NAN))),
            Err(DomainError::InvalidWeight("billing".into()))
        );
        assert_eq!(
            validate_domains(&make(Some(f64::INFINITY))),
            Err(DomainError::InvalidWeight("billing".into()))
        );
    }

    #[test]
    fn rejects_unknown_fields_during_deserialization() {
        let valid: DomainDeclaration = serde_json::from_str(
            r#"{"name":"billing","facets":["packages/billing"],"reason":"Owns money","weight":0.5}"#,
        )
        .unwrap();
        assert_eq!(valid.name, "billing");

        let top_level_unknown = serde_json::from_str::<DomainDeclaration>(
            r#"{"name":"billing","facets":["packages/billing"],"extra":true}"#,
        );
        assert!(top_level_unknown.is_err());

        let nested_unknown = serde_json::from_str::<DomainDeclaration>(
            r#"{"name":"billing","domains":[{"name":"invoicing","facets":["packages/inv"],"unexpected":1}]}"#,
        );
        assert!(nested_unknown.is_err());
    }
}
