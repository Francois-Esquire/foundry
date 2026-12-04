use rustc_hash::{FxHashMap, FxHashSet};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportTrafficPair {
    pub from: String,
    pub to: String,
    pub consumer_files: Vec<String>,
    pub supplier_files: Vec<String>,
}

type TrafficPairFiles<'a> = (FxHashSet<&'a str>, FxHashSet<&'a str>);

#[must_use]
pub fn derive_import_traffic(
    edges: &[(String, String)],
    package_of: &FxHashMap<String, String>,
) -> Vec<ImportTrafficPair> {
    let mut pairs: FxHashMap<(&str, &str), TrafficPairFiles<'_>> = FxHashMap::default();
    for (source, target) in edges {
        let (Some(from), Some(to)) = (package_of.get(source), package_of.get(target)) else {
            continue;
        };
        if from == to {
            continue;
        }
        let entry = pairs.entry((from.as_str(), to.as_str())).or_default();
        entry.0.insert(source.as_str());
        entry.1.insert(target.as_str());
    }

    let mut out: Vec<ImportTrafficPair> = pairs
        .into_iter()
        .map(|((from, to), (sources, targets))| {
            let mut consumer_files: Vec<String> = sources.into_iter().map(str::to_owned).collect();
            let mut supplier_files: Vec<String> = targets.into_iter().map(str::to_owned).collect();
            consumer_files.sort();
            supplier_files.sort();
            ImportTrafficPair {
                from: from.to_owned(),
                to: to.to_owned(),
                consumer_files,
                supplier_files,
            }
        })
        .collect();
    out.sort_by(|a, b| a.from.cmp(&b.from).then_with(|| a.to.cmp(&b.to)));
    out
}
