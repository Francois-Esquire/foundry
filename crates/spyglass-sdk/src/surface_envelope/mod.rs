mod complexity;
mod dependencies;
mod gravity;
mod hotspots;
mod operators;
mod opportunities;
mod plans_fold;
mod plans_intelligence;
mod plans_internalize;
mod profile;
mod symbols;
mod types;

#[cfg(test)]
mod tests;

pub use complexity::*;
pub use dependencies::*;
pub use gravity::*;
pub use hotspots::*;
pub use operators::*;
pub use opportunities::*;
pub use profile::*;
pub(crate) use spyglass_core::dependencies::strip_jsonc;
pub use symbols::*;
pub use types::*;

use complexity::build_local_complexity_v35;
use dependencies::build_dependencies_v35;
use gravity::build_dependency_gravity_v35;
use hotspots::build_hotspots_v35;
use operators::build_operator_summaries_v35;
use opportunities::build_opportunities_v35;
use plans_fold::build_fold_plans_v35;
use plans_intelligence::build_plan_intelligence_v35;
use plans_internalize::build_internalization_plans_v35;
use profile::build_architectural_profile_v35;
use symbols::{build_symbols_v35, compute_surface_summary_v35};

#[must_use]
pub fn build_surface_core_v35(input: &SurfaceCoreInputV35<'_>) -> SurfaceCoreFieldsV35 {
    let symbols = build_symbols_v35(input);
    let summary = compute_surface_summary_v35(&symbols);
    let dependencies = build_dependencies_v35(input, &symbols);
    let dependency_gravity = build_dependency_gravity_v35(input);
    let local_complexity = build_local_complexity_v35(input);
    let hotspots = build_hotspots_v35(input, &local_complexity, &dependency_gravity);
    let (opportunities, ineligible_operations) =
        build_opportunities_v35(input, &symbols, &dependencies);

    let mut plans = Vec::new();
    plans.extend(
        build_fold_plans_v35(input, &symbols, &dependencies, &opportunities)
            .into_iter()
            .map(|p| ReductionPlanV35::FoldPackage(Box::new(p))),
    );
    plans.extend(
        build_internalization_plans_v35(input, &symbols, &opportunities)
            .into_iter()
            .map(|p| ReductionPlanV35::InternalizeSymbol(Box::new(p))),
    );

    let operators = build_operator_summaries_v35(&opportunities, &plans);
    let architectural_profile = build_architectural_profile_v35(
        &dependency_gravity,
        &dependencies,
        &summary,
        &local_complexity,
        &opportunities,
        &plans,
        input.anchor,
        input.policy,
    );

    for plan in &mut plans {
        let intelligence = build_plan_intelligence_v35(
            plan,
            &summary,
            &dependencies,
            &opportunities,
            input.anchor,
        );
        match plan {
            ReductionPlanV35::FoldPackage(p) => p.intelligence = Some(intelligence),
            ReductionPlanV35::InternalizeSymbol(p) => p.intelligence = Some(intelligence),
        }
    }

    SurfaceCoreFieldsV35 {
        symbols,
        summary,
        dependencies,
        dependency_gravity,
        local_complexity,
        hotspots,
        opportunities,
        ineligible_operations,
        plans,
        operators,
        architectural_profile,
    }
}
