use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "label", rename_all = "lowercase")]
pub enum PlacementLabel {
    Fits,
    Spread,
    Departs { toward: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AwayPackageConsumers {
    pub package: String,
    pub modules: Vec<String>,
}

#[must_use]
pub fn label_placement(
    home_count: usize,
    away: &[AwayPackageConsumers],
    dominant_share: f64,
) -> Option<PlacementLabel> {
    let total: usize = home_count + away.iter().map(|pkg| pkg.modules.len()).sum::<usize>();
    if total == 0 {
        return None;
    }
    let leading = away.iter().max_by(|a, b| {
        a.modules
            .len()
            .cmp(&b.modules.len())
            .then_with(|| b.package.cmp(&a.package))
    });
    if let Some(leading) = leading
        && (leading.modules.len() as f64 / total as f64) >= dominant_share
    {
        return Some(PlacementLabel::Departs {
            toward: leading.package.clone(),
        });
    }
    if (home_count as f64 / total as f64) >= dominant_share {
        Some(PlacementLabel::Fits)
    } else {
        Some(PlacementLabel::Spread)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn away_pkg(package: &str, count: usize) -> AwayPackageConsumers {
        AwayPackageConsumers {
            package: package.into(),
            modules: (0..count).map(|i| format!("{package}/m{i}.ts")).collect(),
        }
    }

    #[test]
    fn label_placement_selects_dominant_away_regardless_of_input_order() {
        let ascending = vec![away_pkg("@s/a", 1), away_pkg("@s/z", 3)];
        let descending = vec![away_pkg("@s/z", 3), away_pkg("@s/a", 1)];
        assert_eq!(
            label_placement(0, &ascending, 0.6),
            Some(PlacementLabel::Departs {
                toward: "@s/z".into(),
            })
        );
        assert_eq!(
            label_placement(0, &descending, 0.6),
            Some(PlacementLabel::Departs {
                toward: "@s/z".into(),
            })
        );
    }

    #[test]
    fn label_placement_breaks_equal_away_ties_lexicographically_ascending() {
        let z_first = vec![away_pkg("@s/b", 2), away_pkg("@s/a", 2)];
        let a_first = vec![away_pkg("@s/a", 2), away_pkg("@s/b", 2)];
        assert_eq!(
            label_placement(0, &z_first, 0.5),
            Some(PlacementLabel::Departs {
                toward: "@s/a".into(),
            })
        );
        assert_eq!(
            label_placement(0, &a_first, 0.5),
            Some(PlacementLabel::Departs {
                toward: "@s/a".into(),
            })
        );
        assert_eq!(
            label_placement(0, &z_first, 0.6),
            Some(PlacementLabel::Spread)
        );
        assert_eq!(
            label_placement(3, &[away_pkg("@s/a", 1)], 0.6),
            Some(PlacementLabel::Fits)
        );
        assert_eq!(label_placement(0, &[], 0.6), None);
    }
}
