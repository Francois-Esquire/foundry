use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

pub const DEPENDENCY_INVENTORY_SCHEMA_VERSION: u32 = 1;
pub const DEPENDENCY_GRAPH_SCHEMA_VERSION: u32 = 1;

crate::wire_enum! {
    pub enum DeclaredDependencyKind {
        Dependencies = "dependencies",
        DevDependencies = "devDependencies",
        PeerDependencies = "peerDependencies",
        OptionalDependencies = "optionalDependencies",
    }
}

pub const ALL_DECLARED_DEPENDENCY_KINDS: [DeclaredDependencyKind; 4] = [
    DeclaredDependencyKind::Dependencies,
    DeclaredDependencyKind::DevDependencies,
    DeclaredDependencyKind::PeerDependencies,
    DeclaredDependencyKind::OptionalDependencies,
];

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclaredDependencies {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependencies: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dev_dependencies: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub peer_dependencies: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optional_dependencies: Option<BTreeMap<String, String>>,
}

impl DeclaredDependencies {
    #[must_use]
    pub fn get(&self, kind: DeclaredDependencyKind) -> Option<&BTreeMap<String, String>> {
        match kind {
            DeclaredDependencyKind::Dependencies => self.dependencies.as_ref(),
            DeclaredDependencyKind::DevDependencies => self.dev_dependencies.as_ref(),
            DeclaredDependencyKind::PeerDependencies => self.peer_dependencies.as_ref(),
            DeclaredDependencyKind::OptionalDependencies => self.optional_dependencies.as_ref(),
        }
    }
}

crate::wire_enum! {
    pub enum SkipReason {
        NoPackageManifest = "no package manifest",
        Excluded = "excluded",
        AnalysisUnsupported = "analysis unsupported",
        GeneratedOutput = "generated output",
        Gitignored = "gitignored",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedDirectory {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub path: String,
    pub reason: SkipReason,
}

crate::wire_enum! {
    pub enum DependencyAnalysisAvailability {
        Available = "available",
        Unsupported = "unsupported",
    }
}

crate::wire_enum! {
    pub enum DependencyPackageRole {
        Workspace = "workspace",
        Root = "root",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyInventoryPackage {
    pub analysis: DependencyAnalysisAvailability,
    pub declared_dependencies: DeclaredDependencies,
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optional_peers: Option<Vec<String>>,
    pub path: String,
    pub role: DependencyPackageRole,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

crate::wire_enum! {
    pub enum DependencyNodeKind {
        Workspace = "workspace",
        External = "external",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyNode {
    pub id: String,
    pub kind: DependencyNodeKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locator: Option<String>,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

crate::wire_enum! {
    pub enum DependencyResolutionState {
        Resolved = "resolved",
        Unresolved = "unresolved",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyEdgeUsage {
    pub importing_files: Vec<String>,
    pub runtime_files: Vec<String>,
    pub type_only_files: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyEdge {
    pub kind: DeclaredDependencyKind,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub optional: Option<bool>,
    pub range: String,
    pub resolution: DependencyResolutionState,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<DependencyEdgeUsage>,
}

crate::wire_enum! {
    pub enum DependencyResolutionStatus {
        Complete = "complete",
        Partial = "partial",
        Unavailable = "unavailable",
    }
}

crate::wire_enum! {
    pub enum DependencyResolutionSource {
        BunLock = "bun.lock",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyResolution {
    pub issues: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<DependencyResolutionSource>,
    pub status: DependencyResolutionStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedDependencyGraph {
    pub edges: Vec<DependencyEdge>,
    pub nodes: Vec<DependencyNode>,
    pub resolution: DependencyResolution,
    pub schema_version: u32,
}

crate::wire_enum! {
    pub enum DependencyUsageMethod {
        StaticImports = "static-imports",
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyUsageSummary {
    pub analyzed_packages: Vec<String>,
    pub method: DependencyUsageMethod,
    pub unavailable_packages: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyInventory {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph: Option<ResolvedDependencyGraph>,
    pub packages: Vec<DependencyInventoryPackage>,
    pub schema_version: u32,
    pub skipped: Vec<SkippedDirectory>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<DependencyUsageSummary>,
}
