pub const EXCLUDED_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "out",
    "coverage",
    ".next",
    ".turbo",
    ".cache",
    "storybook-static",
];

pub const GENERATED_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    "out",
    "coverage",
    ".next",
    ".turbo",
    ".cache",
    "storybook-static",
    ".foundry",
];

pub const FIXTURE_DIR: &str = "test/fixtures";

#[must_use]
pub fn is_excluded_path(rel_path: &str) -> bool {
    rel_path
        .split('/')
        .any(|segment| EXCLUDED_DIRS.contains(&segment))
}

#[must_use]
pub fn normalize_workspace_path(raw: &str) -> Option<String> {
    let mut path = raw;
    while let Some(rest) = path.strip_prefix("./") {
        path = rest;
    }
    path = path.trim_end_matches('/');
    if path.is_empty() || path.starts_with('/') || path.contains('\\') {
        return None;
    }
    if path
        .split('/')
        .any(|seg| seg.is_empty() || seg == "." || seg == "..")
    {
        return None;
    }
    Some(path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_valid_and_rejects_invalid_workspace_paths() {
        assert_eq!(
            normalize_workspace_path("./packages/core/"),
            Some("packages/core".to_owned())
        );
        assert_eq!(normalize_workspace_path(""), None);
        assert_eq!(normalize_workspace_path("/abs/path"), None);
        assert_eq!(normalize_workspace_path("a/../b"), None);
        assert_eq!(normalize_workspace_path("a\\b"), None);
        assert!(is_excluded_path("packages/web/storybook-static/index.js"));
        assert!(!is_excluded_path("packages/core/src/index.ts"));
    }
}
