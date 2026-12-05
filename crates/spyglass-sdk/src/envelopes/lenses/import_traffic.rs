use rustc_hash::FxHashMap;
use serde::{Deserialize, Serialize};
use spyglass_core::lenses::import_traffic::{ImportTrafficPair, derive_import_traffic};

use super::super::modules::{SemanticsModuleEdgeShardV5, SemanticsModuleIndexV5};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportTrafficEnvelope {
    pub pairs: Vec<ImportTrafficPair>,
}

#[must_use]
pub fn build_import_traffic_envelope(
    module_index: &SemanticsModuleIndexV5,
    edge_shards: &[SemanticsModuleEdgeShardV5],
) -> ImportTrafficEnvelope {
    let package_of: FxHashMap<String, String> = module_index
        .modules
        .iter()
        .map(|m| (m.id.clone(), m.package.clone()))
        .collect();
    let edges: Vec<(String, String)> = edge_shards
        .iter()
        .flat_map(|s| s.edges.iter().map(|e| (e.source.clone(), e.target.clone())))
        .collect();
    ImportTrafficEnvelope {
        pairs: derive_import_traffic(&edges, &package_of),
    }
}
