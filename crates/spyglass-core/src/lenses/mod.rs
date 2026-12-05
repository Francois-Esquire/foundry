pub mod domains;
pub mod file_roles;
pub mod import_traffic;
pub mod package_sizes;
pub mod placement;
pub mod responsibility_groups;
pub mod rules;

pub const WORKSPACE_ROOT: &str = ".";

#[must_use]
pub fn folder_of(path: &str) -> &str {
    path.rsplit_once('/').map_or(WORKSPACE_ROOT, |(dir, _)| dir)
}

#[must_use]
pub fn directory_distance(left: &str, right: &str) -> usize {
    let left_segs: Vec<&str> = if left == WORKSPACE_ROOT || left.is_empty() {
        Vec::new()
    } else {
        left.split('/').collect()
    };
    let right_segs: Vec<&str> = if right == WORKSPACE_ROOT || right.is_empty() {
        Vec::new()
    } else {
        right.split('/').collect()
    };
    let common = left_segs
        .iter()
        .zip(right_segs.iter())
        .take_while(|(a, b)| a == b)
        .count();
    left_segs.len() + right_segs.len() - 2 * common
}

#[must_use]
pub fn root_relative(root: &str, module: &str) -> String {
    if root.is_empty() || root == WORKSPACE_ROOT {
        module.to_owned()
    } else {
        format!("{root}/{module}")
    }
}

#[must_use]
pub fn root_relative_folder(root: &str, dir: &str) -> String {
    if dir == WORKSPACE_ROOT || dir.is_empty() {
        if root.is_empty() {
            WORKSPACE_ROOT.to_owned()
        } else {
            root.to_owned()
        }
    } else {
        root_relative(root, dir)
    }
}
