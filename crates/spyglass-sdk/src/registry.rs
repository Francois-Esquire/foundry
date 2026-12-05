use std::collections::BTreeMap;
use std::collections::btree_map::Entry;

use serde::{Deserialize, Serialize};

use crate::SdkError;
use crate::workspace::Workspace;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceDescriptor {
    pub id: String,
    pub root: String,
    pub revision: u64,
    pub dirty: bool,
    pub file_count: usize,
}

impl WorkspaceDescriptor {
    #[must_use]
    pub fn from_workspace(id: impl Into<String>, workspace: &Workspace) -> Self {
        Self {
            id: id.into(),
            root: workspace.root().to_owned(),
            revision: workspace.revision(),
            dirty: workspace.is_dirty(),
            file_count: workspace.file_count(),
        }
    }
}

pub(crate) fn validate_workspace_id(raw: impl Into<String>) -> Result<String, SdkError> {
    let id = raw.into();
    let trimmed = id.trim();
    if trimmed.is_empty() || trimmed != id {
        return Err(SdkError::InvalidWorkspaceId { workspace_id: id });
    }
    Ok(id)
}

#[derive(Debug, Clone, Default)]
pub struct Workspaces {
    workspaces: BTreeMap<String, Workspace>,
}

impl Workspaces {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    pub fn create(
        &mut self,
        id: impl Into<String>,
        root: impl Into<String>,
    ) -> Result<&mut Workspace, SdkError> {
        self.insert(id, Workspace::new(root))
    }

    pub fn insert(
        &mut self,
        id: impl Into<String>,
        workspace: Workspace,
    ) -> Result<&mut Workspace, SdkError> {
        let id = validate_workspace_id(id)?;
        match self.workspaces.entry(id) {
            Entry::Occupied(occupied) => Err(SdkError::WorkspaceAlreadyExists {
                workspace_id: occupied.key().clone(),
            }),
            Entry::Vacant(vacant) => Ok(vacant.insert(workspace)),
        }
    }

    pub fn upsert(
        &mut self,
        id: impl Into<String>,
        workspace: Workspace,
    ) -> Result<&mut Workspace, SdkError> {
        let id = validate_workspace_id(id)?;
        Ok(match self.workspaces.entry(id) {
            Entry::Occupied(mut occupied) => {
                occupied.insert(workspace);
                occupied.into_mut()
            }
            Entry::Vacant(vacant) => vacant.insert(workspace),
        })
    }

    #[must_use]
    pub fn get(&self, id: &str) -> Option<&Workspace> {
        self.workspaces.get(id)
    }

    #[must_use]
    pub fn get_mut(&mut self, id: &str) -> Option<&mut Workspace> {
        self.workspaces.get_mut(id)
    }

    pub fn require(&self, id: &str) -> Result<&Workspace, SdkError> {
        self.workspaces
            .get(id)
            .ok_or_else(|| SdkError::UnknownWorkspace {
                workspace_id: id.to_owned(),
            })
    }

    pub fn require_mut(&mut self, id: &str) -> Result<&mut Workspace, SdkError> {
        self.workspaces
            .get_mut(id)
            .ok_or_else(|| SdkError::UnknownWorkspace {
                workspace_id: id.to_owned(),
            })
    }

    pub fn remove(&mut self, id: &str) -> Option<Workspace> {
        self.workspaces.remove(id)
    }

    #[must_use]
    pub fn contains(&self, id: &str) -> bool {
        self.workspaces.contains_key(id)
    }

    #[must_use]
    pub fn len(&self) -> usize {
        self.workspaces.len()
    }

    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.workspaces.is_empty()
    }

    pub fn clear(&mut self) {
        self.workspaces.clear();
    }

    #[must_use]
    pub fn ids(&self) -> Vec<String> {
        self.workspaces.keys().cloned().collect()
    }

    #[must_use]
    pub fn descriptors(&self) -> Vec<WorkspaceDescriptor> {
        self.workspaces
            .iter()
            .map(|(id, workspace)| WorkspaceDescriptor::from_workspace(id.clone(), workspace))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workspaces_registry_crud_and_descriptors() {
        let mut registry = Workspaces::new();
        assert!(registry.is_empty());
        assert_eq!(registry.len(), 0);

        assert!(matches!(
            registry.create("", "/a"),
            Err(SdkError::InvalidWorkspaceId { .. })
        ));
        assert!(matches!(
            registry.create("   ", "/a"),
            Err(SdkError::InvalidWorkspaceId { .. })
        ));
        assert!(matches!(
            registry.upsert("", Workspace::new("/a")),
            Err(SdkError::InvalidWorkspaceId { .. })
        ));
        assert!(matches!(
            registry.upsert(" bad ", Workspace::new("/a")),
            Err(SdkError::InvalidWorkspaceId { .. })
        ));

        let ws_a = registry.create("alpha", "/repo-a").unwrap();
        ws_a.put_file("package.json", r#"{"name":"a"}"#).unwrap();

        assert!(matches!(
            registry.create("alpha", "/other"),
            Err(SdkError::WorkspaceAlreadyExists { workspace_id }) if workspace_id == "alpha"
        ));

        registry.insert("beta", Workspace::new("/repo-b")).unwrap();
        assert_eq!(registry.len(), 2);
        assert!(registry.contains("alpha"));
        assert_eq!(registry.ids(), vec!["alpha".to_owned(), "beta".to_owned()]);

        let descriptors = registry.descriptors();
        assert_eq!(descriptors.len(), 2);
        assert_eq!(descriptors[0].id, "alpha");
        assert_eq!(descriptors[0].root, "/repo-a");
        assert_eq!(descriptors[0].revision, 1);
        assert!(descriptors[0].dirty);
        assert_eq!(descriptors[0].file_count, 1);

        assert!(registry.require("alpha").is_ok());
        assert!(matches!(
            registry.require("missing"),
            Err(SdkError::UnknownWorkspace { workspace_id }) if workspace_id == "missing"
        ));
        assert!(matches!(
            registry.require_mut("missing"),
            Err(SdkError::UnknownWorkspace { workspace_id }) if workspace_id == "missing"
        ));

        registry
            .upsert("beta", Workspace::new("/repo-b-v2"))
            .unwrap();
        assert_eq!(registry.get("beta").unwrap().root(), "/repo-b-v2");
        assert!(registry.get_mut("beta").is_some());

        assert!(registry.remove("alpha").is_some());
        assert!(!registry.contains("alpha"));
        assert_eq!(registry.len(), 1);

        registry.clear();
        assert!(registry.is_empty());
    }
}
