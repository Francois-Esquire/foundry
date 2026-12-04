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
    if let Some(leading) = away.first()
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
