use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileKind {
    Source,
    Test,
    Story,
    Config,
    Other,
}

const EXACT_CONFIG_NAMES: &[&str] = &["package.json", "turbo.json", "knip.json", "bunfig.toml"];

const TEST_DIR_SEGMENTS: &[&str] = &["test", "tests", "__tests__", "__mocks__", "e2e"];

#[must_use]
pub fn classify_file(path: &str) -> FileKind {
    if is_config_file(path) {
        return FileKind::Config;
    }
    if is_test_file(path) {
        return FileKind::Test;
    }
    if is_story_file(path) {
        return FileKind::Story;
    }
    if has_js_ts_extension(path) {
        return FileKind::Source;
    }
    FileKind::Other
}

fn basename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn is_js_ts_ext(ext: &str) -> bool {
    matches!(
        ext,
        "ts" | "tsx"
            | "mts"
            | "mtsx"
            | "cts"
            | "ctsx"
            | "js"
            | "jsx"
            | "mjs"
            | "mjsx"
            | "cjs"
            | "cjsx"
    )
}

fn has_js_ts_extension(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(_, ext)| is_js_ts_ext(ext))
}

fn is_config_file(path: &str) -> bool {
    let name = basename(path);
    if name.is_empty() {
        return false;
    }
    if EXACT_CONFIG_NAMES.contains(&name) {
        return true;
    }
    if name.starts_with("tsconfig") && name.ends_with(".json") {
        return true;
    }
    if name.starts_with('.') && name.len() > 1 {
        return true;
    }
    name.rsplit_once(".config.")
        .is_some_and(|(_, ext)| is_js_ts_ext(ext))
}

fn is_test_file(path: &str) -> bool {
    if let Some((dir, _)) = path.rsplit_once('/')
        && dir
            .split('/')
            .any(|segment| TEST_DIR_SEGMENTS.contains(&segment))
    {
        return true;
    }
    let name = basename(path);
    has_js_ts_extension(name)
        && name
            .rsplit_once('.')
            .is_some_and(|(stem, _)| stem.ends_with(".test") || stem.ends_with(".spec"))
}

fn is_story_file(path: &str) -> bool {
    if let Some((dir, _)) = path.rsplit_once('/')
        && dir.split('/').any(|segment| segment == "stories")
    {
        return true;
    }
    let name = basename(path);
    has_js_ts_extension(name)
        && name
            .rsplit_once('.')
            .is_some_and(|(stem, _)| stem.ends_with(".stories"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_exact_precedence_and_edge_cases() {
        assert_eq!(classify_file("test/vitest.config.ts"), FileKind::Config);
        assert_eq!(classify_file("test/.eslintrc.js"), FileKind::Config);
        assert_eq!(classify_file("tsconfig.build.json"), FileKind::Config);
        assert_eq!(classify_file("stories/button.test.tsx"), FileKind::Test);
        assert_eq!(classify_file("src/foo.spec.mts"), FileKind::Test);
        assert_eq!(classify_file("src/button.stories.tsx"), FileKind::Story);
        assert_eq!(classify_file("packages/ui/stories/btn.ts"), FileKind::Story);
        assert_eq!(classify_file("src/index.ts"), FileKind::Source);
        assert_eq!(classify_file("README.md"), FileKind::Other);
        assert_eq!(classify_file("webpack.config.prod.js"), FileKind::Source);
        assert_eq!(classify_file("vite.config.test.ts"), FileKind::Test);
        assert_eq!(classify_file("eslint.config.mjs"), FileKind::Config);
    }
}
