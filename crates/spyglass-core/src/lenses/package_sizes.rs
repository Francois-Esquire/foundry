use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PackageSizeByKind {
    pub config: usize,
    pub other: usize,
    pub source: usize,
    pub story: usize,
    pub test: usize,
    pub unknown: usize,
}

impl PackageSizeByKind {
    #[must_use]
    pub fn total(&self) -> usize {
        self.config + self.other + self.source + self.story + self.test + self.unknown
    }
}
