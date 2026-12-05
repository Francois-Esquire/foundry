use std::collections::BTreeMap;

use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};
use spyglass_core::config::domains::{
    DomainDeclaration, FlatDomain, domains_of_place, flatten_domains,
};
use spyglass_core::lenses::domains::DomainLabel;
use spyglass_core::ordering::sorted_unique;

use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;

use super::super::modules::SemanticsModuleIndexV5;
use super::super::places::{PlacesIndex, build_places_index, place_kind_of};
use super::placement::{PlacementEnvelope, PlacementLabelKind, PlacementLevel};

spyglass_core::wire_enum! {
    pub enum DomainPlaceKind {
        Package = "package",
        Folder = "folder",
        File = "file",
        Symbol = "symbol",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainMatchedPlaceV1 {
    pub kind: DomainPlaceKind,
    pub place: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainMatchV1 {
    pub name: String,
    pub parents: Vec<String>,
    pub places: Vec<DomainMatchedPlaceV1>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub unmatched: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainAwayCountsV1 {
    pub shared: usize,
    pub total: usize,
    pub unindexed: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainPlacementV1 {
    pub away: DomainAwayCountsV1,
    pub domain_label: DomainLabel,
    pub domains: Vec<String>,
    pub level: PlacementLevel,
    pub package: String,
    pub place: String,
    pub placement_label: PlacementLabelKind,
    pub shared_domains: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DomainsEnvelope {
    pub domains: Vec<DomainMatchV1>,
    pub placements: Vec<DomainPlacementV1>,
}

#[must_use]
pub fn build_domains_envelope(
    declared: &[DomainDeclaration],
    packages: &[DiscoveredPackage],
    surfaces: &BTreeMap<String, SurfaceReportV35>,
    module_index: &SemanticsModuleIndexV5,
    placement: &PlacementEnvelope,
) -> DomainsEnvelope {
    let flat = flatten_domains(declared);
    if flat.is_empty() {
        return DomainsEnvelope::default();
    }

    let all_facets: Vec<&str> = flat
        .iter()
        .flat_map(|d| d.declaration.facets.iter().map(String::as_str))
        .collect();
    let places = build_places_index(packages, surfaces, module_index, &all_facets);
    build_domains_envelope_with_places(&flat, &places, placement)
}

pub(super) fn build_domains_envelope_with_places(
    flat: &[FlatDomain<'_>],
    places: &PlacesIndex,
    placement: &PlacementEnvelope,
) -> DomainsEnvelope {
    let mut domains: Vec<DomainMatchV1> = flat
        .iter()
        .map(|entry| {
            let mut matched = Vec::new();
            let mut unmatched = Vec::new();
            for facet in &entry.declaration.facets {
                match place_kind_of(facet, places) {
                    Some(kind) => matched.push(DomainMatchedPlaceV1 {
                        kind,
                        place: facet.clone(),
                    }),
                    None => unmatched.push(facet.clone()),
                }
            }
            matched.sort_by(|a, b| a.place.cmp(&b.place));
            unmatched.sort();
            DomainMatchV1 {
                name: entry.declaration.name.clone(),
                parents: entry.parents.clone(),
                places: matched,
                reason: entry.declaration.reason.clone(),
                unmatched,
                weight: entry.declaration.weight,
            }
        })
        .collect();
    domains.sort_by(|a, b| a.name.cmp(&b.name));

    let mut membership_cache: FxHashMap<String, Vec<String>> = FxHashMap::default();
    let mut domains_of = |place: &str| -> Vec<String> {
        if let Some(cached) = membership_cache.get(place) {
            return cached.clone();
        }
        let resolved = domains_of_place(flat, place);
        membership_cache.insert(place.to_owned(), resolved.clone());
        resolved
    };

    let mut placements: Vec<DomainPlacementV1> = Vec::new();
    for entry in &placement.places {
        let own = domains_of(&entry.place);
        if own.is_empty() {
            continue;
        }
        let own_set: FxHashSet<&str> = own.iter().map(String::as_str).collect();
        let away_modules: Vec<&str> = entry
            .away
            .iter()
            .flat_map(|a| a.modules.iter().map(String::as_str))
            .collect();

        let mut shared_domains = Vec::new();
        let mut sharing = 0usize;
        for module in &away_modules {
            let common: Vec<String> = domains_of(module)
                .into_iter()
                .filter(|name| own_set.contains(name.as_str()))
                .collect();
            if !common.is_empty() {
                sharing += 1;
                shared_domains.extend(common);
            }
        }
        let away = DomainAwayCountsV1 {
            shared: sharing,
            total: away_modules.len(),
            unindexed: entry.unindexed,
        };
        let domain_label = match entry.label {
            PlacementLabelKind::Fits => DomainLabel::Fits,
            PlacementLabelKind::Departs | PlacementLabelKind::Spread => {
                if away.total > 0 && away.shared == away.total && away.unindexed == 0 {
                    DomainLabel::SharesDomain
                } else if entry.label == PlacementLabelKind::Departs {
                    DomainLabel::Departs
                } else {
                    DomainLabel::Spread
                }
            }
        };
        placements.push(DomainPlacementV1 {
            away,
            domain_label,
            domains: own,
            level: entry.level,
            package: entry.package.clone(),
            place: entry.place.clone(),
            placement_label: entry.label,
            shared_domains: sorted_unique(shared_domains),
        });
    }
    placements.sort_by(|a, b| {
        a.place
            .cmp(&b.place)
            .then_with(|| a.level.as_str().cmp(b.level.as_str()))
            .then_with(|| a.package.cmp(&b.package))
    });

    DomainsEnvelope {
        domains,
        placements,
    }
}
