use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModuleRoleKind {
    Aggregator,
    Internal,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModuleRole {
    pub entrypoint: bool,
    pub kind: ModuleRoleKind,
    pub own_declarations: usize,
    pub re_exports: usize,
}

#[must_use]
pub fn classify_module_role(
    entrypoint: bool,
    own_declarations: usize,
    re_exports: usize,
) -> ModuleRole {
    let kind = if re_exports > 0 && re_exports >= own_declarations {
        ModuleRoleKind::Aggregator
    } else {
        ModuleRoleKind::Internal
    };
    ModuleRole {
        entrypoint,
        kind,
        own_declarations,
        re_exports,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_aggregator_and_internal() {
        assert_eq!(
            classify_module_role(true, 1, 1).kind,
            ModuleRoleKind::Aggregator
        );
        assert_eq!(
            classify_module_role(false, 2, 1).kind,
            ModuleRoleKind::Internal
        );
        assert_eq!(
            classify_module_role(true, 0, 0).kind,
            ModuleRoleKind::Internal
        );
    }
}
