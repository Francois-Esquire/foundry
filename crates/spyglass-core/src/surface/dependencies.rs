use serde::{Deserialize, Serialize};

use crate::evolution::churn::ModuleDependencyEdge;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PackageShapeSignal {
    SingleConsumer,
    ConcentratedConsumption,
    DistributedConsumption,
    HighFanIn,
    HighFanOut,
    OneWaySatellite,
    SharedHub,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageConsumer {
    pub package: String,
    pub references: usize,
    pub import_sites: usize,
    pub symbols_used: usize,
    pub reference_share: f64,
    pub surface_share: f64,
    pub module_edge_count: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub module_edge_list: Vec<ModuleDependencyEdge>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackageDependency {
    pub package: String,
    pub module_edges: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub modules: Vec<ModuleDependencyEdge>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrimaryConsumer {
    pub package: String,
    pub reference_share: f64,
    pub surface_share: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceDependencies {
    pub incoming: Vec<PackageConsumer>,
    pub outgoing: Vec<PackageDependency>,
    pub consumer_packages: usize,
    pub dependency_packages: usize,
    pub average_symbol_distribution: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub primary_consumer: Option<PrimaryConsumer>,
    pub shape_signals: Vec<PackageShapeSignal>,
}
