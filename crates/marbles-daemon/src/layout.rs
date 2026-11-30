use std::path::PathBuf;

use foundry_paths::FoundryPaths;
pub use foundry_paths::PathsError as LayoutError;
pub(crate) use foundry_paths::normalize;

const DATABASE_FILE: &str = "marbles.db";
const SOCKET_FILE: &str = "marbles.sock";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Layout {
    pub home: PathBuf,
    pub state: PathBuf,
    pub artifacts: PathBuf,
    pub database: PathBuf,
    pub socket: PathBuf,
    pub spawned: PathBuf,
}

impl Layout {
    pub fn resolve() -> Result<Self, LayoutError> {
        FoundryPaths::resolve().map(Self::from_foundry)
    }

    pub fn resolve_home(home: impl Into<PathBuf>) -> Result<Self, LayoutError> {
        FoundryPaths::resolve_root(home).map(Self::from_foundry)
    }

    pub fn from_home(home: impl Into<PathBuf>) -> Self {
        Self::from_foundry(FoundryPaths::from_root(home))
    }

    fn from_foundry(paths: FoundryPaths) -> Self {
        Self {
            database: paths.marbles.join(DATABASE_FILE),
            socket: paths.marbles.join(SOCKET_FILE),
            home: paths.root,
            state: paths.marbles,
            artifacts: paths.artifacts,
            spawned: paths.processes,
        }
    }
}

#[cfg(test)]
mod tests {
    use std::env;

    use super::*;

    #[test]
    fn layout_paths_match_marbles_conventions() {
        let layout = Layout::from_home("/tmp/foundry-test");

        assert_eq!(layout.home, PathBuf::from("/tmp/foundry-test"));
        assert_eq!(layout.state, PathBuf::from("/tmp/foundry-test/marbles"));
        assert_eq!(
            layout.artifacts,
            PathBuf::from("/tmp/foundry-test/artifacts")
        );
        assert_eq!(
            layout.database,
            PathBuf::from("/tmp/foundry-test/marbles/marbles.db")
        );
        assert_eq!(
            layout.socket,
            PathBuf::from("/tmp/foundry-test/marbles/marbles.sock")
        );
        assert_eq!(layout.spawned, PathBuf::from("/tmp/foundry-test/processes"));
    }

    #[test]
    fn an_explicit_home_is_made_absolute_and_normalised() {
        let cwd = env::current_dir().expect("the working directory");
        let relative = Layout::resolve_home("work/./repo/../home").expect("the layout");
        let absolute_input = cwd.join("opt/./foundry/../home");
        let absolute = Layout::resolve_home(absolute_input).expect("the layout");

        assert_eq!(relative.home, normalize(&cwd.join("work/home")));
        assert_eq!(
            absolute,
            Layout::from_home(normalize(&cwd.join("opt/home")))
        );
    }
}
