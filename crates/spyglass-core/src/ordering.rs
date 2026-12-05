use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

#[must_use]
pub fn share(part: usize, whole: usize) -> f64 {
    if whole == 0 {
        0.0
    } else {
        part as f64 / whole as f64
    }
}

#[must_use]
pub fn clamp01(value: f64) -> f64 {
    value.clamp(0.0, 1.0)
}

#[must_use]
pub fn nearest_rank_f64(sorted: &[f64], percentile: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let idx = ((percentile * sorted.len() as f64).ceil() as isize - 1).max(0) as usize;
    sorted[idx.min(sorted.len() - 1)]
}

#[must_use]
pub fn nearest_rank_usize(sorted: &[usize], percentile: f64) -> usize {
    if sorted.is_empty() {
        return 0;
    }
    let idx = ((percentile * sorted.len() as f64).ceil() as isize - 1).max(0) as usize;
    sorted[idx.min(sorted.len() - 1)]
}

#[must_use]
pub fn strict_less_percentile_u64(sorted: &[u64], value: u64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let below = sorted.partition_point(|&entry| entry < value);
    below as f64 / sorted.len() as f64
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Distribution {
    pub p50: f64,
    pub p90: f64,
    pub p95: f64,
    pub max: f64,
}

impl Distribution {
    #[must_use]
    pub fn from_values(values: &[f64]) -> Self {
        if values.is_empty() {
            return Self {
                p50: 0.0,
                p90: 0.0,
                p95: 0.0,
                max: 0.0,
            };
        }
        let mut sorted = values.to_vec();
        sorted.sort_by(f64::total_cmp);
        Self {
            p50: nearest_rank_f64(&sorted, 0.5),
            p90: nearest_rank_f64(&sorted, 0.9),
            p95: nearest_rank_f64(&sorted, 0.95),
            max: sorted.last().copied().unwrap_or(0.0),
        }
    }
}

#[must_use]
pub fn sorted_unique<I, S>(items: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut out: Vec<String> = items.into_iter().map(Into::into).collect();
    out.sort();
    out.dedup();
    out
}

const ASCII_PRIMARY_RANK: [u8; 95] = [
    1, 7, 11, 23, 33, 24, 22, 10, 12, 13, 19, 27, 4, 3, 9, 20, 34, 35, 36, 37, 38, 39, 40, 41, 42,
    43, 6, 5, 28, 29, 30, 8, 18, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59,
    60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 14, 21, 15, 26, 2, 25, 44, 45, 46, 47, 48, 49, 50, 51,
    52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 16, 31, 17, 32,
];

#[inline]
const fn ascii_primary_weight(byte: u8) -> u32 {
    if matches!(byte, 0x20..=0x7E) {
        0x100 + (ASCII_PRIMARY_RANK[(byte - 0x20) as usize] as u32) * 4
    } else {
        byte as u32
    }
}

#[inline]
fn char_primary_weight(ch: char) -> u32 {
    if ch.is_ascii() {
        return ascii_primary_weight(ch as u8);
    }
    match ch {
        '→' => 0x100 + 26 * 4 + 1,
        '↔' => 0x100 + 26 * 4 + 2,
        other => {
            let folded = other.to_lowercase().next().unwrap_or(other);
            0x1000 + u32::from(folded)
        }
    }
}

#[must_use]
pub fn js_locale_compare(a: &str, b: &str) -> Ordering {
    if a.is_ascii() && b.is_ascii() {
        let ab = a.as_bytes();
        let bb = b.as_bytes();
        for (&ca, &cb) in ab.iter().zip(bb.iter()) {
            let ord = ascii_primary_weight(ca).cmp(&ascii_primary_weight(cb));
            if ord != Ordering::Equal {
                return ord;
            }
        }
        let len_ord = ab.len().cmp(&bb.len());
        if len_ord != Ordering::Equal {
            return len_ord;
        }
        for (&ca, &cb) in ab.iter().zip(bb.iter()) {
            if ca != cb {
                return ca
                    .is_ascii_uppercase()
                    .cmp(&cb.is_ascii_uppercase())
                    .then_with(|| ca.cmp(&cb));
            }
        }
        return Ordering::Equal;
    }

    let mut a_chars = a.chars();
    let mut b_chars = b.chars();
    loop {
        match (a_chars.next(), b_chars.next()) {
            (Some(ca), Some(cb)) => {
                let ord = char_primary_weight(ca).cmp(&char_primary_weight(cb));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (None, None) => break,
        }
    }

    for (ca, cb) in a.chars().zip(b.chars()) {
        if ca != cb {
            return ca
                .is_uppercase()
                .cmp(&cb.is_uppercase())
                .then_with(|| ca.cmp(&cb));
        }
    }
    Ordering::Equal
}

#[must_use]
pub fn sorted_unique_locale<I, S>(items: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: Into<String>,
{
    let mut out: Vec<String> = items.into_iter().map(Into::into).collect();
    out.sort_by(|a, b| js_locale_compare(a, b));
    out.dedup();
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_nearest_rank_and_strict_less_percentiles() {
        let sorted = [10u64, 20, 20, 30, 50];
        assert!((strict_less_percentile_u64(&sorted, 20) - 0.2).abs() < 1e-12);
        assert!((strict_less_percentile_u64(&sorted, 50) - 0.8).abs() < 1e-12);

        let dist = Distribution::from_values(&[5.0, 1.0, 4.0, 2.0, 3.0]);
        assert_eq!(dist.p50, 3.0);
        assert_eq!(dist.p90, 5.0);
        assert_eq!(dist.p95, 5.0);
        assert_eq!(dist.max, 5.0);
    }

    #[test]
    fn js_locale_compare_matches_v8_en_us_symbol_and_path_ordering() {
        assert_eq!(js_locale_compare("describe", "Tile"), Ordering::Less);
        assert_eq!(js_locale_compare("area", "perimeter"), Ordering::Less);
        assert_eq!(js_locale_compare("perimeter", "Shape"), Ordering::Less);
        assert_eq!(js_locale_compare("Unit", "UNIT_SIZE"), Ordering::Less);
        assert_eq!(js_locale_compare("UNIT", "unit_size"), Ordering::Less);
        assert_eq!(js_locale_compare("foo", "Foo"), Ordering::Less);
        assert_eq!(js_locale_compare("a", "A"), Ordering::Less);
        assert_eq!(js_locale_compare("A", "b"), Ordering::Less);
        assert_eq!(js_locale_compare("aA", "Aa"), Ordering::Less);
        assert_eq!(js_locale_compare("aB", "Ab"), Ordering::Less);
        assert_eq!(js_locale_compare("Aa", "ab"), Ordering::Less);

        let mut symbols = vec![
            "packages/b/src/shape.ts#Shape",
            "packages/b/src/shape.ts#perimeter",
            "packages/b/src/shape.ts#area",
        ];
        symbols.sort_by(|a, b| js_locale_compare(a, b));
        assert_eq!(
            symbols,
            vec![
                "packages/b/src/shape.ts#area",
                "packages/b/src/shape.ts#perimeter",
                "packages/b/src/shape.ts#Shape",
            ]
        );

        let mut app_symbols = vec!["apps/a/src/index.ts#Tile", "apps/a/src/index.ts#describe"];
        app_symbols.sort_by(|a, b| js_locale_compare(a, b));
        assert_eq!(
            app_symbols,
            vec!["apps/a/src/index.ts#describe", "apps/a/src/index.ts#Tile",]
        );

        let mut unit_symbols = vec![
            "tooling/c/src/unit.ts#UNIT_SIZE",
            "tooling/c/src/unit.ts#Unit",
        ];
        unit_symbols.sort_by(|a, b| js_locale_compare(a, b));
        assert_eq!(
            unit_symbols,
            vec![
                "tooling/c/src/unit.ts#Unit",
                "tooling/c/src/unit.ts#UNIT_SIZE",
            ]
        );
    }

    #[test]
    fn js_locale_compare_matches_punctuation_digits_letters_and_arrows() {
        let mut punct = vec![
            "a", "0", "#", "/", "@", ".", "-", "_", ":", "|", "→", "↔", "+",
        ];
        punct.sort_by(|a, b| js_locale_compare(a, b));
        assert_eq!(
            punct,
            vec![
                "_", "-", ":", ".", "@", "/", "#", "→", "↔", "+", "|", "0", "a"
            ]
        );

        assert_eq!(js_locale_compare("a_b", "a-b"), Ordering::Less);
        assert_eq!(js_locale_compare("a-b", "ab"), Ordering::Less);
        assert_eq!(js_locale_compare("a.b", "a/b"), Ordering::Less);
        assert_eq!(js_locale_compare("a/b", "a#b"), Ordering::Less);
        assert_eq!(js_locale_compare("a@b", "a#b"), Ordering::Less);
        assert_eq!(js_locale_compare("@s/a", "@s/b"), Ordering::Less);
        assert_eq!(js_locale_compare("@s/a", "apps/a"), Ordering::Less);
        assert_eq!(
            sorted_unique_locale(["Tile", "describe", "Tile", "area"]),
            vec!["area", "describe", "Tile"]
        );
    }
}
