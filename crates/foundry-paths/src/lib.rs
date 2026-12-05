use std::env;
use std::ffi::OsString;
use std::io;
use std::path::{Component, Path, PathBuf};

use thiserror::Error;

pub const FOUNDRY_ROOT_ENV: &str = "FOUNDRY_ROOT";
pub const FOUNDRY_ROOT_DIR: &str = ".foundry";

const ARTIFACTS_DIR: &str = "artifacts";
const MARBLES_DIR: &str = "marbles";
const MODULES_DIR: &str = "modules";
const PROCESSES_DIR: &str = "processes";
const SKILLS_DIR: &str = "skills";
const SPYGLASS_DIR: &str = "spyglass";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundryPaths {
    pub root: PathBuf,
    pub artifacts: PathBuf,
    pub marbles: PathBuf,
    pub modules: PathBuf,
    pub processes: PathBuf,
    pub skills: PathBuf,
    pub spyglass: PathBuf,
}

#[derive(Debug, Error)]
pub enum PathsError {
    #[error("none of FOUNDRY_ROOT, HOME or USERPROFILE is set")]
    MissingRoot,
    #[error("could not read the working directory to resolve a relative Foundry root: {0}")]
    NoWorkingDirectory(#[source] io::Error),
}

impl FoundryPaths {
    pub fn resolve() -> Result<Self, PathsError> {
        Self::resolve_root(foundry_root(
            env::var_os(FOUNDRY_ROOT_ENV),
            env::var_os("HOME"),
            env::var_os("USERPROFILE"),
        )?)
    }

    pub fn resolve_root(root: impl Into<PathBuf>) -> Result<Self, PathsError> {
        let root = root.into();
        let root = if root.is_absolute() {
            root
        } else {
            env::current_dir()
                .map_err(PathsError::NoWorkingDirectory)?
                .join(root)
        };
        Ok(Self::from_root(normalize(&root)))
    }

    pub fn from_root(root: impl Into<PathBuf>) -> Self {
        let root = root.into();

        Self {
            artifacts: root.join(ARTIFACTS_DIR),
            marbles: root.join(MARBLES_DIR),
            modules: root.join(MODULES_DIR),
            processes: root.join(PROCESSES_DIR),
            skills: root.join(SKILLS_DIR),
            spyglass: root.join(SPYGLASS_DIR),
            root,
        }
    }
}

fn foundry_root(
    explicit: Option<OsString>,
    home: Option<OsString>,
    user_profile: Option<OsString>,
) -> Result<PathBuf, PathsError> {
    if let Some(explicit) = non_empty(explicit) {
        return Ok(PathBuf::from(explicit));
    }
    non_empty(home)
        .or_else(|| non_empty(user_profile))
        .map(|user_home| PathBuf::from(user_home).join(FOUNDRY_ROOT_DIR))
        .ok_or(PathsError::MissingRoot)
}

fn non_empty(value: Option<OsString>) -> Option<OsString> {
    value.filter(|value| !value.is_empty())
}

pub fn normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match normalized.components().next_back() {
                Some(Component::Normal(_)) => {
                    normalized.pop();
                }
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => normalized.push(Component::ParentDir),
            },
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                normalized.push(component);
            }
        }
    }
    if normalized.as_os_str().is_empty() && !path.as_os_str().is_empty() {
        normalized.push(Component::CurDir);
    }
    normalized
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn foundry_paths_match_core_conventions() {
        let paths = FoundryPaths::from_root("/tmp/foundry-test");

        assert_eq!(paths.root, PathBuf::from("/tmp/foundry-test"));
        assert_eq!(
            paths.artifacts,
            PathBuf::from("/tmp/foundry-test/artifacts")
        );
        assert_eq!(paths.marbles, PathBuf::from("/tmp/foundry-test/marbles"));
        assert_eq!(paths.modules, PathBuf::from("/tmp/foundry-test/modules"));
        assert_eq!(
            paths.processes,
            PathBuf::from("/tmp/foundry-test/processes")
        );
        assert_eq!(paths.skills, PathBuf::from("/tmp/foundry-test/skills"));
        assert_eq!(paths.spyglass, PathBuf::from("/tmp/foundry-test/spyglass"));
    }

    #[test]
    fn foundry_root_variable_wins_over_user_homes() {
        let root = foundry_root(
            Some("/opt/foundry".into()),
            Some("/Users/someone".into()),
            Some("C:\\Users\\someone".into()),
        );

        assert_eq!(root.ok(), Some(PathBuf::from("/opt/foundry")));
    }

    #[test]
    fn home_is_used_when_foundry_root_is_empty() {
        let root = foundry_root(Some("".into()), Some("/Users/someone".into()), None);

        assert_eq!(root.ok(), Some(PathBuf::from("/Users/someone/.foundry")));
    }

    #[test]
    fn user_profile_is_used_without_home() {
        let root = foundry_root(None, Some("".into()), Some("/profiles/someone".into()));

        assert_eq!(root.ok(), Some(PathBuf::from("/profiles/someone/.foundry")));
    }

    #[test]
    fn missing_roots_are_reported() {
        assert!(matches!(
            foundry_root(None, Some("".into()), None),
            Err(PathsError::MissingRoot)
        ));
    }

    #[test]
    fn an_explicit_root_is_made_absolute_and_normalised() {
        let cwd = env::current_dir().expect("the working directory");
        let relative = FoundryPaths::resolve_root("work/./repo/../home").expect("the paths");
        let absolute_input = cwd.join("opt/./foundry/../home");
        let absolute = FoundryPaths::resolve_root(absolute_input).expect("the paths");

        assert_eq!(relative.root, normalize(&cwd.join("work/home")));
        assert_eq!(
            absolute,
            FoundryPaths::from_root(normalize(&cwd.join("opt/home")))
        );
    }

    #[test]
    fn paths_are_normalised_lexically() {
        assert_eq!(
            normalize(Path::new("/work/./repo/../foundry/./home/")),
            PathBuf::from("/work/foundry/home")
        );
        assert_eq!(normalize(Path::new("/../a/..")), PathBuf::from("/"));
        assert_eq!(
            normalize(&Path::new("/cwd/sub").join("../.foundry")),
            PathBuf::from("/cwd/.foundry")
        );
        assert_eq!(
            normalize(Path::new("../.foundry")),
            PathBuf::from("../.foundry")
        );
        assert_eq!(
            normalize(Path::new("../../a/../b")),
            PathBuf::from("../../b")
        );
        assert_eq!(normalize(Path::new(".")), PathBuf::from("."));
        assert_eq!(normalize(Path::new("a/..")), PathBuf::from("."));
        assert_eq!(normalize(Path::new("")), PathBuf::from(""));
    }
}
