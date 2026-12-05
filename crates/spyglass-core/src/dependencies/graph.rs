use std::fmt;

use indexmap::IndexMap;
use rustc_hash::{FxHashMap, FxHashSet};
use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};

use crate::jsonc::strip_jsonc;
use crate::ordering::js_locale_compare;

use super::inventory::extract_declared_dependencies;
use super::types::{
    ALL_DECLARED_DEPENDENCY_KINDS, DEPENDENCY_GRAPH_SCHEMA_VERSION, DeclaredDependencies,
    DeclaredDependencyKind, DependencyEdge, DependencyInventory, DependencyInventoryPackage,
    DependencyNode, DependencyNodeKind, DependencyPackageRole, DependencyResolution,
    DependencyResolutionSource, DependencyResolutionState, DependencyResolutionStatus,
    ResolvedDependencyGraph,
};

struct LockData {
    packages: IndexMap<String, Value>,
    workspaces: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLockData {
    lockfile_version: Option<Value>,
    #[serde(default, deserialize_with = "deserialize_ordered_packages")]
    packages: Option<IndexMap<String, Value>>,
    workspaces: Option<Map<String, Value>>,
}

fn deserialize_ordered_packages<'de, D>(
    deserializer: D,
) -> Result<Option<IndexMap<String, Value>>, D::Error>
where
    D: Deserializer<'de>,
{
    struct OrderedMapVisitor;

    impl<'de> Visitor<'de> for OrderedMapVisitor {
        type Value = Option<IndexMap<String, Value>>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            formatter.write_str("a JSON object mapping package locators to lock entries")
        }

        fn visit_map<A>(self, mut map: A) -> Result<Self::Value, A::Error>
        where
            A: MapAccess<'de>,
        {
            let mut ordered = IndexMap::with_capacity(map.size_hint().unwrap_or(0));
            while let Some((key, value)) = map.next_entry::<String, Value>()? {
                ordered.insert(key, value);
            }
            Ok(Some(ordered))
        }
    }

    deserializer.deserialize_map(OrderedMapVisitor)
}

struct LockEntry {
    locator: String,
    metadata: Value,
    node: DependencyNode,
}

fn parse_lock(bun_lock_text: Option<&str>, issues: &mut Vec<String>) -> Option<LockData> {
    let Some(raw) = bun_lock_text else {
        issues.push(
            "No bun.lock: declarations are available, installed dependency resolution is not."
                .to_owned(),
        );
        return None;
    };
    let Ok(cleaned) = strip_jsonc(raw) else {
        issues.push(
            "Unsupported or unreadable bun.lock; this reader supports text lockfileVersion 1."
                .to_owned(),
        );
        return None;
    };
    let Ok(data) = serde_json::from_str::<RawLockData>(&cleaned) else {
        issues.push(
            "Unsupported or unreadable bun.lock; this reader supports text lockfileVersion 1."
                .to_owned(),
        );
        return None;
    };
    let version_ok = data
        .lockfile_version
        .as_ref()
        .and_then(Value::as_u64)
        .is_some_and(|v| v == 1);
    match (version_ok, data.packages, data.workspaces) {
        (true, Some(packages), Some(workspaces)) => Some(LockData {
            packages,
            workspaces,
        }),
        _ => {
            issues.push(
                "Unsupported or unreadable bun.lock; this reader supports text lockfileVersion 1."
                    .to_owned(),
            );
            None
        }
    }
}

fn split_lock_descriptor(descriptor: &str) -> Option<(&str, &str)> {
    let sep = descriptor
        .char_indices()
        .skip(1)
        .find_map(|(idx, ch)| (ch == '@').then_some(idx))?;
    Some((&descriptor[..sep], &descriptor[sep + 1..]))
}

fn collect_lock_entries(
    lock: &LockData,
    inventory: &DependencyInventory,
    issues: &mut Vec<String>,
) -> Vec<LockEntry> {
    let by_path: FxHashMap<&str, &DependencyInventoryPackage> = inventory
        .packages
        .iter()
        .map(|pkg| (pkg.path.as_str(), pkg))
        .collect();
    let mut entries = Vec::new();
    for (locator, raw) in &lock.packages {
        let Some(items) = raw.as_array() else {
            issues.push(format!("Unreadable lock entry: {locator}"));
            continue;
        };
        let Some(descriptor) = items.first().and_then(Value::as_str) else {
            issues.push(format!("Unreadable lock entry: {locator}"));
            continue;
        };
        let Some((name, version)) = split_lock_descriptor(descriptor) else {
            issues.push(format!("Unsupported lock descriptor: {locator}"));
            continue;
        };
        if let Some(workspace_path) = version.strip_prefix("workspace:") {
            if let Some(pkg) = by_path.get(workspace_path) {
                if pkg.name != name {
                    issues.push(format!(
                        "Workspace identity differs from bun.lock: {} is {}, locked as {}",
                        pkg.path, pkg.name, name
                    ));
                    continue;
                }
                entries.push(LockEntry {
                    locator: locator.clone(),
                    metadata: Value::Object(Map::new()),
                    node: DependencyNode {
                        id: pkg.id.clone(),
                        kind: DependencyNodeKind::Workspace,
                        locator: None,
                        name: pkg.name.clone(),
                        version: pkg.version.clone(),
                    },
                });
            }
            continue;
        }
        let metadata = match items.get(2) {
            Some(val @ Value::Object(_)) => val.clone(),
            _ => {
                issues.push(format!("Missing dependency metadata: {locator}"));
                Value::Object(Map::new())
            }
        };
        entries.push(LockEntry {
            locator: locator.clone(),
            metadata,
            node: DependencyNode {
                id: format!("lock:{locator}"),
                kind: DependencyNodeKind::External,
                locator: Some(locator.clone()),
                name: name.to_owned(),
                version: Some(version.to_owned()),
            },
        });
    }
    entries
}

fn parent_locator(locator: &str) -> String {
    let mut parts: Vec<&str> = locator.split('/').collect();
    parts.pop();
    if parts.last().is_some_and(|seg| seg.starts_with('@')) {
        parts.pop();
    }
    parts.join("/")
}

fn resolve_target<'a>(
    locator: &str,
    name: &str,
    by_locator: &FxHashMap<&'a str, &'a LockEntry>,
) -> Option<String> {
    let mut parent = locator.to_owned();
    while !parent.is_empty() {
        let candidate = format!("{parent}/{name}");
        if let Some(found) = by_locator.get(candidate.as_str()) {
            return Some(found.node.id.clone());
        }
        parent = parent_locator(&parent);
    }
    by_locator.get(name).map(|entry| entry.node.id.clone())
}

fn edges_for_declarations(
    source: &str,
    locator: &str,
    declarations: &DeclaredDependencies,
    optional_peers: &FxHashSet<&str>,
    by_locator: &FxHashMap<&str, &LockEntry>,
) -> Vec<DependencyEdge> {
    let mut edges = Vec::new();
    for kind in ALL_DECLARED_DEPENDENCY_KINDS {
        let Some(entries) = declarations.get(kind) else {
            continue;
        };
        let mut sorted: Vec<(&str, &str)> = entries
            .iter()
            .map(|(k, v)| (k.as_str(), v.as_str()))
            .collect();
        sorted.sort_by(|(a, _), (b, _)| js_locale_compare(a, b));
        for (name, range) in sorted {
            let target = resolve_target(locator, name, by_locator);
            let is_optional_peer =
                kind == DeclaredDependencyKind::PeerDependencies && optional_peers.contains(name);
            let optional = kind == DeclaredDependencyKind::OptionalDependencies || is_optional_peer;
            let resolution = if target.is_some() {
                DependencyResolutionState::Resolved
            } else {
                DependencyResolutionState::Unresolved
            };
            edges.push(DependencyEdge {
                kind,
                name: name.to_owned(),
                optional: optional.then_some(true),
                range: range.to_owned(),
                resolution,
                source: source.to_owned(),
                target,
                usage: None,
            });
        }
    }
    edges
}

fn edges_for_metadata(
    source: &str,
    locator: &str,
    metadata: &Value,
    by_locator: &FxHashMap<&str, &LockEntry>,
) -> Vec<DependencyEdge> {
    let declarations = extract_declared_dependencies(metadata);
    let mut optional_peers: FxHashSet<&str> = metadata
        .get("optionalPeers")
        .and_then(Value::as_array)
        .map(|arr| arr.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if let Some(peer_meta) = metadata
        .get("peerDependenciesMeta")
        .and_then(Value::as_object)
    {
        for (peer, entry) in peer_meta {
            if entry
                .as_object()
                .and_then(|obj| obj.get("optional"))
                .and_then(Value::as_bool)
                == Some(true)
            {
                optional_peers.insert(peer.as_str());
            }
        }
    }
    edges_for_declarations(source, locator, &declarations, &optional_peers, by_locator)
}

fn workspace_edges(
    pkg: &DependencyInventoryPackage,
    lock: Option<&LockData>,
    by_locator: &FxHashMap<&str, &LockEntry>,
    issues: &mut Vec<String>,
) -> Vec<DependencyEdge> {
    let saved = lock.and_then(|l| l.workspaces.get(&pkg.path));
    let locator = match pkg.role {
        DependencyPackageRole::Root => "",
        DependencyPackageRole::Workspace => pkg.name.as_str(),
    };
    let optional_peers: FxHashSet<&str> = pkg
        .optional_peers
        .as_deref()
        .unwrap_or(&[])
        .iter()
        .map(String::as_str)
        .collect();
    let mut edges = edges_for_declarations(
        &pkg.id,
        locator,
        &pkg.declared_dependencies,
        &optional_peers,
        by_locator,
    );
    let locked = saved.map(extract_declared_dependencies).unwrap_or_default();
    let saved_name = saved.and_then(|v| v.get("name")).and_then(Value::as_str);
    let identity_changed = lock.is_some()
        && pkg.role == DependencyPackageRole::Workspace
        && saved_name != Some(pkg.name.as_str());
    if identity_changed {
        issues.push(format!(
            "Workspace manifest identity differs from bun.lock: {} is {}",
            pkg.path, pkg.name
        ));
    }
    for edge in &mut edges {
        let locked_range = locked
            .get(edge.kind)
            .and_then(|map| map.get(&edge.name))
            .map(String::as_str);
        if identity_changed || (lock.is_some() && locked_range != Some(edge.range.as_str())) {
            edge.target = None;
            edge.resolution = DependencyResolutionState::Unresolved;
            issues.push(format!(
                "Manifest differs from bun.lock: {} {}.{}",
                pkg.name,
                edge.kind.as_str(),
                edge.name
            ));
        }
    }
    edges
}

#[must_use]
pub fn resolve_dependency_graph(
    bun_lock_text: Option<&str>,
    inventory: &DependencyInventory,
) -> ResolvedDependencyGraph {
    let mut issues = Vec::new();
    let lock = parse_lock(bun_lock_text, &mut issues);
    let entries = match &lock {
        Some(data) => collect_lock_entries(data, inventory, &mut issues),
        None => Vec::new(),
    };
    let by_locator: FxHashMap<&str, &LockEntry> = entries
        .iter()
        .map(|entry| (entry.locator.as_str(), entry))
        .collect();

    let mut nodes: Vec<DependencyNode> = inventory
        .packages
        .iter()
        .map(|pkg| DependencyNode {
            id: pkg.id.clone(),
            kind: DependencyNodeKind::Workspace,
            locator: None,
            name: pkg.name.clone(),
            version: pkg.version.clone(),
        })
        .collect();

    let mut edges: Vec<DependencyEdge> = inventory
        .packages
        .iter()
        .flat_map(|pkg| workspace_edges(pkg, lock.as_ref(), &by_locator, &mut issues))
        .collect();

    for entry in &entries {
        if entry.node.kind == DependencyNodeKind::Workspace {
            continue;
        }
        nodes.push(entry.node.clone());
        edges.extend(edges_for_metadata(
            &entry.node.id,
            &entry.locator,
            &entry.metadata,
            &by_locator,
        ));
    }

    let workspace_by_name: FxHashMap<&str, &DependencyInventoryPackage> = inventory
        .packages
        .iter()
        .map(|pkg| (pkg.name.as_str(), pkg))
        .collect();
    for edge in &mut edges {
        if edge.range.starts_with("workspace:")
            && edge.resolution == DependencyResolutionState::Unresolved
            && let Some(target) = workspace_by_name.get(edge.name.as_str())
        {
            edge.target = Some(target.id.clone());
            edge.resolution = DependencyResolutionState::Resolved;
        }
    }

    let unresolved = edges
        .iter()
        .filter(|edge| edge.resolution == DependencyResolutionState::Unresolved)
        .count();
    if unresolved > 0 {
        issues.push(format!(
            "{unresolved} dependency declarations have no confirmed target (including absent optional or peer requirements)."
        ));
    }

    let status = if lock.is_none() {
        DependencyResolutionStatus::Unavailable
    } else if !issues.is_empty() {
        DependencyResolutionStatus::Partial
    } else {
        DependencyResolutionStatus::Complete
    };

    nodes.sort_by(|a, b| js_locale_compare(&a.id, &b.id));

    ResolvedDependencyGraph {
        edges,
        nodes,
        resolution: DependencyResolution {
            issues,
            source: lock
                .is_some()
                .then_some(DependencyResolutionSource::BunLock),
            status,
        },
        schema_version: DEPENDENCY_GRAPH_SCHEMA_VERSION,
    }
}
