use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileRole {
    Junction,
    Mixed,
    Commons,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FileRoleEvidence {
    pub composition_root: bool,
    pub mixed_scope: bool,
    pub local_groups: usize,
    pub cross_responsibility: usize,
    pub package_wide: usize,
    pub symbols: usize,
    pub unresolved_symbols: usize,
}

#[must_use]
pub fn classify_file_role(evidence: &FileRoleEvidence) -> Option<FileRole> {
    if evidence.composition_root {
        return Some(FileRole::Junction);
    }
    if evidence.mixed_scope {
        return Some(FileRole::Mixed);
    }
    if evidence.local_groups == 0 && (evidence.cross_responsibility + evidence.package_wide) > 0 {
        return Some(FileRole::Commons);
    }
    if evidence.symbols > 0 && evidence.unresolved_symbols == evidence.symbols {
        return Some(FileRole::Unknown);
    }
    None
}
