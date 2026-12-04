use serde::{Deserialize, Serialize};

use super::WORKSPACE_ROOT;
use crate::config::facets::covers;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckOutcome {
    Clean,
    Violations,
    Incomplete,
}

impl CheckOutcome {
    #[must_use]
    pub const fn from_counts(missing: usize, violations: usize) -> Self {
        if missing > 0 {
            Self::Incomplete
        } else if violations > 0 {
            Self::Violations
        } else {
            Self::Clean
        }
    }

    #[must_use]
    pub const fn exit_code(self) -> i32 {
        match self {
            Self::Clean => 0,
            Self::Incomplete => 1,
            Self::Violations => 3,
        }
    }
}

#[must_use]
pub fn rule_meets_package(subject: &str, pkg_root: &str) -> bool {
    if pkg_root.is_empty() || pkg_root == WORKSPACE_ROOT {
        return true;
    }
    let path = subject.split('#').next().unwrap_or(subject);
    covers(subject, pkg_root) || covers(pkg_root, path)
}
