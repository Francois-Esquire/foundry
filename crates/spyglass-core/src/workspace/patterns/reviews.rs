use std::collections::BTreeMap;

use crate::workspace::edge_id;
use crate::workspace::ingest::WorkspaceRecenteringFinding;

use super::context::{Context, ReviewFact, review_context_of};
use super::types::{WorkspaceReviewPattern, WorkspaceReviewPatternScope};

#[must_use]
pub fn review_gravity_center(finding: &WorkspaceRecenteringFinding) -> Option<String> {
    let declared = finding.concept.package.as_str();
    finding
        .observed_centers
        .iter()
        .filter(|c| c.target != declared)
        .max_by(|a, b| {
            a.gravity
                .total_cmp(&b.gravity)
                .then_with(|| b.target.cmp(&a.target))
        })
        .map(|c| c.target.clone())
}

pub(super) fn review_patterns_of(context: &Context<'_>) -> Vec<WorkspaceReviewPattern> {
    let mut out = Vec::new();
    let mut emit = |scope: WorkspaceReviewPatternScope,
                    id: String,
                    entity_ids: Vec<String>,
                    facts: &[&ReviewFact]| {
        let Some(reviews) = review_context_of(facts) else {
            return;
        };
        let mut impact_uncertainties = BTreeMap::new();
        let mut unresolved_causes = BTreeMap::new();
        for f in facts {
            for u in &f.impact_uncertainties {
                *impact_uncertainties
                    .entry(u.as_str().to_owned())
                    .or_insert(0) += 1;
            }
            for u in &f.unresolved {
                *unresolved_causes.entry(u.as_str().to_owned()).or_insert(0) += 1;
            }
        }
        out.push(WorkspaceReviewPattern {
            entity_ids,
            id,
            impact_uncertainties,
            reviews,
            scope,
            unresolved_causes,
        });
    };

    let mut by_pkg: BTreeMap<&str, Vec<&ReviewFact>> = BTreeMap::new();
    let mut by_center: BTreeMap<&str, Vec<&ReviewFact>> = BTreeMap::new();
    let mut by_dir: BTreeMap<String, Vec<&ReviewFact>> = BTreeMap::new();
    for fact in &context.reviews.facts {
        by_pkg.entry(fact.declared.as_str()).or_default().push(fact);
        if let Some(center) = fact.gravity_center.as_deref() {
            by_center.entry(center).or_default().push(fact);
            by_dir
                .entry(edge_id(&fact.declared, center))
                .or_default()
                .push(fact);
        }
    }

    for (pkg, list) in by_pkg {
        emit(
            WorkspaceReviewPatternScope::Package,
            pkg.to_owned(),
            vec![pkg.to_owned()],
            &list,
        );
    }
    for (center, list) in by_center {
        emit(
            WorkspaceReviewPatternScope::GravityCenter,
            center.to_owned(),
            vec![center.to_owned()],
            &list,
        );
    }
    for (key, list) in by_dir {
        let entity_ids = list
            .first()
            .map(|f| {
                vec![
                    f.declared.clone(),
                    f.gravity_center.clone().unwrap_or_default(),
                ]
            })
            .unwrap_or_default();
        emit(
            WorkspaceReviewPatternScope::Direction,
            key,
            entity_ids,
            &list,
        );
    }
    out
}
