use std::collections::{BTreeMap, BTreeSet};

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use spyglass_core::config::AnalysisPolicy;
use spyglass_core::discovery::FileKind;
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::lenses::placement::{AwayPackageConsumers, PlacementLabel, label_placement};
use spyglass_core::lenses::{WORKSPACE_ROOT, root_relative};
use spyglass_core::surface::dependencies::{PackageShapeSignal, PrimaryConsumer};

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::super::modules::SemanticsModuleIndexV5;
use super::super::places::missing_internals_packages;

spyglass_core::wire_enum! {
    pub enum PlacementLabelKind {
        Fits = "fits",
        Spread = "spread",
        Departs = "departs",
    }
}

spyglass_core::wire_enum! {
    pub enum PlacementLevel {
        Symbol = "symbol",
        File = "file",
        Folder = "folder",
        Package = "package",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementAwayV1 {
    pub modules: Vec<String>,
    pub package: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementHomeV1 {
    pub modules: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementEntryV1 {
    pub away: Vec<PlacementAwayV1>,
    pub home: PlacementHomeV1,
    pub label: PlacementLabelKind,
    pub level: PlacementLevel,
    pub package: String,
    pub place: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub toward: Option<String>,
    pub unindexed: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementCountsV1 {
    pub departs: usize,
    pub fits: usize,
    pub spread: usize,
    pub unconsumed: usize,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementLevelCountsV1 {
    pub file: PlacementCountsV1,
    pub folder: PlacementCountsV1,
    pub package: PlacementCountsV1,
    pub symbol: PlacementCountsV1,
}

impl PlacementLevelCountsV1 {
    fn counts_mut(&mut self, level: PlacementLevel) -> &mut PlacementCountsV1 {
        match level {
            PlacementLevel::File => &mut self.file,
            PlacementLevel::Folder => &mut self.folder,
            PlacementLevel::Package => &mut self.package,
            PlacementLevel::Symbol => &mut self.symbol,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementPackageV1 {
    pub counts: PlacementLevelCountsV1,
    pub id: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_consumer: Option<PrimaryConsumer>,
    pub shape_signals: Vec<PackageShapeSignal>,
    pub unindexed: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementPolicyV1 {
    pub dominant_share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementEnvelope {
    pub missing: Vec<String>,
    pub packages: Vec<PlacementPackageV1>,
    pub places: Vec<PlacementEntryV1>,
    pub policy: PlacementPolicyV1,
}

#[derive(Default)]
struct ConsumersAcc {
    away: BTreeMap<String, BTreeSet<String>>,
    home: BTreeSet<String>,
    unindexed: BTreeSet<String>,
}

impl ConsumersAcc {
    fn merge_from(&mut self, other: &Self) {
        self.home.extend(other.home.iter().cloned());
        self.unindexed.extend(other.unindexed.iter().cloned());
        for (pkg, mods) in &other.away {
            self.away
                .entry(pkg.clone())
                .or_default()
                .extend(mods.iter().cloned());
        }
    }
}

struct PlacementEvalCtx<'a> {
    package: &'a str,
    dominant_share: f64,
    counts: PlacementLevelCountsV1,
    places: Vec<PlacementEntryV1>,
}

impl<'a> PlacementEvalCtx<'a> {
    fn new(package: &'a str, dominant_share: f64) -> Self {
        Self {
            package,
            dominant_share,
            counts: PlacementLevelCountsV1::default(),
            places: Vec::new(),
        }
    }

    fn evaluate<F>(
        &mut self,
        level: PlacementLevel,
        place: &str,
        consumers: &ConsumersAcc,
        is_inside: F,
    ) where
        F: Fn(&str) -> bool,
    {
        let home: Vec<String> = consumers
            .home
            .iter()
            .filter(|m| !is_inside(m.as_str()))
            .cloned()
            .collect();
        let mut away_for_label: Vec<AwayPackageConsumers> = consumers
            .away
            .iter()
            .map(|(pkg, mods)| AwayPackageConsumers {
                package: pkg.clone(),
                modules: mods.iter().cloned().collect(),
            })
            .collect();
        away_for_label.sort_by(|a, b| {
            b.modules
                .len()
                .cmp(&a.modules.len())
                .then_with(|| a.package.cmp(&b.package))
        });

        let bucket = self.counts.counts_mut(level);
        let Some(labelled) = label_placement(home.len(), &away_for_label, self.dominant_share)
        else {
            bucket.unconsumed += 1;
            return;
        };

        let (label_kind, toward) = match labelled {
            PlacementLabel::Fits => {
                bucket.fits += 1;
                (PlacementLabelKind::Fits, None)
            }
            PlacementLabel::Spread => {
                bucket.spread += 1;
                (PlacementLabelKind::Spread, None)
            }
            PlacementLabel::Departs { toward } => {
                bucket.departs += 1;
                (PlacementLabelKind::Departs, Some(toward))
            }
        };

        if away_for_label.is_empty() {
            return;
        }

        let away: Vec<PlacementAwayV1> = away_for_label
            .into_iter()
            .map(|a| PlacementAwayV1 {
                modules: a.modules,
                package: a.package,
            })
            .collect();

        self.places.push(PlacementEntryV1 {
            away,
            home: PlacementHomeV1 { modules: home },
            label: label_kind,
            level,
            package: self.package.to_owned(),
            place: place.to_owned(),
            toward,
            unindexed: consumers.unindexed.len(),
        });
    }
}

#[must_use]
pub fn build_placement_envelope(
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    internals: &BTreeMap<String, PackageInternals>,
    module_index: &SemanticsModuleIndexV5,
    policy: &AnalysisPolicy,
) -> PlacementEnvelope {
    let dominant_share = policy.lenses.placement_dominant_share;
    let missing = missing_internals_packages(packages, surfaces, internals);

    let index: FxHashMap<&str, (&str, Option<FileKind>)> = module_index
        .modules
        .iter()
        .map(|m| (m.id.as_str(), (m.package.as_str(), m.file_kind)))
        .collect();

    let mut out_packages = Vec::new();
    let mut out_places = Vec::new();

    for pkg in packages {
        let (Some(surface), Some(int)) = (surfaces.get(&pkg.id), internals.get(&pkg.id)) else {
            continue;
        };
        let root = &int.topology.package.root;
        let files: Vec<String> = int
            .topology
            .modules
            .iter()
            .filter(|m| m.file_kind == FileKind::Source)
            .map(|m| root_relative(root, &m.id))
            .collect();
        let source_files: FxHashSet<&str> = files.iter().map(String::as_str).collect();

        let mut sym_consumers: BTreeMap<String, (ConsumersAcc, String)> = BTreeMap::new();
        for sym in &surface.symbols {
            if !(sym.exported && source_files.contains(sym.declaration_file.as_str())) {
                continue;
            }
            let entry = sym_consumers
                .entry(sym.id.clone())
                .or_insert_with(|| (ConsumersAcc::default(), sym.declaration_file.clone()));
            for usage in &sym.consumer_module_usage {
                if usage.references == 0 {
                    continue;
                }
                match index.get(usage.module.as_str()) {
                    None => {
                        entry.0.unindexed.insert(usage.module.clone());
                    }
                    Some(&(_, kind)) if kind != Some(FileKind::Source) => {}
                    Some(&(consumer_pkg, _)) if consumer_pkg == pkg.id.as_str() => {
                        entry.0.home.insert(usage.module.clone());
                    }
                    Some(&(consumer_pkg, _)) => {
                        entry
                            .0
                            .away
                            .entry(consumer_pkg.to_owned())
                            .or_default()
                            .insert(usage.module.clone());
                    }
                }
            }
        }
        for consumed in &int.topology.consumed_surface {
            if let Some((acc, _)) = sym_consumers.get_mut(&consumed.symbol_id) {
                for consumer in &consumed.consumers {
                    acc.home.insert(root_relative(root, &consumer.module));
                }
            }
        }

        let technical: FxHashSet<&str> = int
            .topology
            .policy
            .technical_roots
            .iter()
            .map(String::as_str)
            .collect();
        let folders: Vec<String> = int
            .topology
            .directories
            .iter()
            .filter(|d| d.id != WORKSPACE_ROOT && !technical.contains(d.id.as_str()))
            .map(|d| root_relative(root, &d.id))
            .collect();

        let mut by_file: BTreeMap<String, ConsumersAcc> = files
            .iter()
            .map(|f| (f.clone(), ConsumersAcc::default()))
            .collect();
        let mut by_folder: BTreeMap<String, ConsumersAcc> = folders
            .iter()
            .map(|f| (f.clone(), ConsumersAcc::default()))
            .collect();
        let mut whole = ConsumersAcc::default();
        let mut eval = PlacementEvalCtx::new(&pkg.id, dominant_share);

        for (sym_id, (acc, file)) in &sym_consumers {
            eval.evaluate(PlacementLevel::Symbol, sym_id, acc, |_| false);
            if let Some(file_acc) = by_file.get_mut(file) {
                file_acc.merge_from(acc);
            }
            for (folder, folder_acc) in &mut by_folder {
                if file.starts_with(folder.as_str())
                    && file.as_bytes().get(folder.len()) == Some(&b'/')
                {
                    folder_acc.merge_from(acc);
                }
            }
            whole.merge_from(acc);
        }

        for (file, acc) in &by_file {
            eval.evaluate(PlacementLevel::File, file, acc, |m| m == file.as_str());
        }
        for (folder, acc) in &by_folder {
            eval.evaluate(PlacementLevel::Folder, folder, acc, |m| {
                m.starts_with(folder.as_str()) && m.as_bytes().get(folder.len()) == Some(&b'/')
            });
        }
        eval.evaluate(PlacementLevel::Package, root, &whole, |_| true);

        out_places.extend(eval.places);
        out_packages.push(PlacementPackageV1 {
            counts: eval.counts,
            id: pkg.id.clone(),
            path: root.clone(),
            primary_consumer: surface.dependencies.primary_consumer.clone(),
            shape_signals: surface.dependencies.shape_signals.clone(),
            unindexed: whole.unindexed.len(),
        });
    }

    out_packages.sort_by(|a, b| a.id.cmp(&b.id));
    out_places.sort_by(|a, b| {
        a.place
            .cmp(&b.place)
            .then_with(|| a.level.as_str().cmp(b.level.as_str()))
            .then_with(|| a.package.cmp(&b.package))
    });

    PlacementEnvelope {
        missing,
        packages: out_packages,
        places: out_places,
        policy: PlacementPolicyV1 { dominant_share },
    }
}
