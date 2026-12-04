use crate::discovery::classify_file;
use crate::evolution::churn::ChurnReport;
use crate::evolution::coupling::{ChangeCouplingReport, StaticRelation};
use crate::evolution::radius::ChangeRadiusReport;
use crate::surface::report::SurfaceReport;
use crate::workspace::pair_id;

use super::ledger::{Ledger, Tables, reconcile_verified_pair};
use super::types::{
    WorkspaceChurnObservation, WorkspaceConflictObservation, WorkspaceConflictResolution,
    WorkspaceCouplingPair, WorkspaceEntityKind, WorkspaceFileChurn, WorkspaceHotspot,
    WorkspacePackageCoupling, WorkspacePackageRadius, WorkspaceProvenance,
};

fn flip_relation(relation: StaticRelation) -> StaticRelation {
    match relation {
        StaticRelation::LeftToRight => StaticRelation::RightToLeft,
        StaticRelation::RightToLeft => StaticRelation::LeftToRight,
        other => other,
    }
}

struct OrientedCoupling {
    id: String,
    left: String,
    right: String,
    left_commits: usize,
    right_commits: usize,
    left_conditional: f64,
    right_conditional: f64,
    static_relation: StaticRelation,
    reversed: bool,
}

fn orient_coupling_pair(
    left: &str,
    right: &str,
    left_commits: usize,
    right_commits: usize,
    left_conditional: f64,
    right_conditional: f64,
    static_relation: StaticRelation,
) -> OrientedCoupling {
    let reversed = left > right;
    let (l, r, lc, rc, lcond, rcond, rel) = if reversed {
        (
            right.to_owned(),
            left.to_owned(),
            right_commits,
            left_commits,
            right_conditional,
            left_conditional,
            flip_relation(static_relation),
        )
    } else {
        (
            left.to_owned(),
            right.to_owned(),
            left_commits,
            right_commits,
            left_conditional,
            right_conditional,
            static_relation,
        )
    };
    let id = pair_id(&l, &r);
    OrientedCoupling {
        id,
        left: l,
        right: r,
        left_commits: lc,
        right_commits: rc,
        left_conditional: lcond,
        right_conditional: rcond,
        static_relation: rel,
        reversed,
    }
}

fn merge_churn(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
    window_id: &str,
    package_of: &dyn Fn(&str) -> Option<String>,
) {
    let ChurnReport::Available(data) = &report.churn else {
        return;
    };
    for file in &data.files {
        let owner = package_of(&file.file);
        let observation = WorkspaceChurnObservation {
            additions: file.additions,
            commits: file.commits,
            deletions: file.deletions,
            lines_changed: file.lines_changed,
            source: self_pkg.to_owned(),
            window: window_id.to_owned(),
        };
        let value = WorkspaceFileChurn {
            additions: file.additions,
            authors: file.authors,
            commits: file.commits,
            deletions: file.deletions,
            file: file.file.clone(),
            kind: file.kind,
            last_changed_at: file.last_changed_at.clone(),
            lines_changed: file.lines_changed,
            observations: vec![observation.clone()],
            package: owner,
            provenance: WorkspaceProvenance::default(),
        };
        let file_path = file.file.clone();
        let window_owned = window_id.to_owned();
        t.churn.observe(
            ledger,
            file_path.clone(),
            self_pkg,
            value,
            |ledger, existing, mut incoming, (prev_src, cur_src)| {
                let prev_win = existing.observations.first().map(|o| o.window.as_str());
                let same_window = prev_win == Some(window_owned.as_str());
                ledger.cross_check(
                    WorkspaceEntityKind::Churn,
                    &file_path,
                    "commits",
                    vec![
                        WorkspaceConflictObservation {
                            source_package: prev_src.to_owned(),
                            value: serde_json::json!({
                                "commits": existing.commits,
                                "window": prev_win,
                            }),
                        },
                        WorkspaceConflictObservation {
                            source_package: cur_src.to_owned(),
                            value: serde_json::json!({
                                "commits": incoming.commits,
                                "window": window_owned,
                            }),
                        },
                    ],
                    if same_window {
                        WorkspaceConflictResolution::Unresolved
                    } else {
                        WorkspaceConflictResolution::TargetScoped
                    },
                );
                if incoming.package.as_deref() == Some(cur_src)
                    && existing.package.as_deref() != Some(prev_src)
                {
                    let mut observations = std::mem::take(&mut existing.observations);
                    observations.push(observation);
                    incoming.observations = observations;
                    *existing = incoming;
                } else {
                    existing.observations.push(observation);
                }
            },
        );
    }
}

fn merge_hotspots(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
    package_of: &dyn Fn(&str) -> Option<String>,
) {
    for spot in &report.hotspots {
        let owner = package_of(&spot.file);
        t.hotspots.observe_keep(
            ledger,
            spot.file.clone(),
            self_pkg,
            WorkspaceHotspot {
                commit_percentile: spot.commit_percentile,
                commits: spot.commits,
                complexity_percentile: spot.complexity_percentile,
                file: spot.file.clone(),
                kind: classify_file(&spot.file),
                package: owner,
                provenance: WorkspaceProvenance::default(),
                signals: spot.signals.clone(),
            },
        );
    }
}

fn merge_couplings(t: &mut Tables, ledger: &mut Ledger, report: &SurfaceReport, self_pkg: &str) {
    let ChangeCouplingReport::Available(data) = &report.change_coupling else {
        return;
    };
    for raw in &data.file_pairs {
        let oriented = orient_coupling_pair(
            &raw.left,
            &raw.right,
            raw.left_commits,
            raw.right_commits,
            raw.left_conditional,
            raw.right_conditional,
            raw.static_relation,
        );
        let (left_package, right_package) = if oriented.reversed {
            (raw.right_package.clone(), raw.left_package.clone())
        } else {
            (raw.left_package.clone(), raw.right_package.clone())
        };
        let id = oriented.id;
        let value = WorkspaceCouplingPair {
            co_change_commits: raw.co_change_commits,
            context: raw.context,
            id: id.clone(),
            jaccard: raw.jaccard,
            last_co_changed_at: raw.last_co_changed_at.clone(),
            left: oriented.left,
            left_commits: oriented.left_commits,
            left_conditional: oriented.left_conditional,
            left_package,
            provenance: WorkspaceProvenance::default(),
            right: oriented.right,
            right_commits: oriented.right_commits,
            right_conditional: oriented.right_conditional,
            right_package,
            scope: raw.scope,
            static_path: raw.static_path,
            static_relation: oriented.static_relation,
            verified: false,
        };
        t.couplings.observe(
            ledger,
            id.clone(),
            self_pkg,
            value,
            |ledger, existing, incoming, by| {
                existing.verified = reconcile_verified_pair(
                    ledger,
                    WorkspaceEntityKind::Coupling,
                    &id,
                    "coupling",
                    WorkspaceConflictResolution::TargetScoped,
                    (existing, &incoming),
                    by,
                );
            },
        );
    }

    for raw in &data.package_pairs {
        let oriented = orient_coupling_pair(
            &raw.left,
            &raw.right,
            raw.left_commits,
            raw.right_commits,
            raw.left_conditional,
            raw.right_conditional,
            raw.static_relation,
        );
        let id = oriented.id;
        let value = WorkspacePackageCoupling {
            co_change_commits: raw.co_change_commits,
            id: id.clone(),
            jaccard: raw.jaccard,
            left: oriented.left,
            left_commits: oriented.left_commits,
            left_conditional: oriented.left_conditional,
            provenance: WorkspaceProvenance::default(),
            right: oriented.right,
            right_commits: oriented.right_commits,
            right_conditional: oriented.right_conditional,
            static_path: raw.static_path,
            static_relation: oriented.static_relation,
            verified: false,
        };
        t.package_couplings.observe(
            ledger,
            id.clone(),
            self_pkg,
            value,
            |ledger, existing, incoming, by| {
                existing.verified = reconcile_verified_pair(
                    ledger,
                    WorkspaceEntityKind::PackageCoupling,
                    &id,
                    "coupling",
                    WorkspaceConflictResolution::TargetScoped,
                    (existing, &incoming),
                    by,
                );
            },
        );
    }
}

fn merge_change_radius(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
) {
    if let ChangeRadiusReport::Available(data) = &report.change_radius {
        let s = &data.summary;
        t.radius.observe_keep(
            ledger,
            self_pkg.to_owned(),
            self_pkg,
            WorkspacePackageRadius {
                boundaries_p50: s.boundaries.p50,
                boundary_crossing_rate: s.boundary_crossing_rate,
                commits: s.commits,
                cross_package_rate: s.cross_package_rate,
                files_p50: s.files.p50,
                package: self_pkg.to_owned(),
                packages_p50: s.packages.p50,
                provenance: WorkspaceProvenance::default(),
            },
        );
    }
}

pub(super) fn merge_evolution(
    t: &mut Tables,
    ledger: &mut Ledger,
    report: &SurfaceReport,
    self_pkg: &str,
    window_id: &str,
    package_of: &dyn Fn(&str) -> Option<String>,
) {
    merge_churn(t, ledger, report, self_pkg, window_id, package_of);
    merge_hotspots(t, ledger, report, self_pkg, package_of);
    merge_couplings(t, ledger, report, self_pkg);
    merge_change_radius(t, ledger, report, self_pkg);
}
