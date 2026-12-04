use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::SystemTime;

use goport_core::frontend::bundled;
use goport_core::frontend::vfs::{Entries, FileInfo, FileMode, Fs, FsError};
use goport_core::scanner_util::go_string_from_utf8;

pub struct MemFs {
    files: BTreeMap<String, String>,
    directories: BTreeSet<String>,
    dir_entries: BTreeMap<String, Entries>,
}

impl MemFs {
    pub fn new(files: BTreeMap<String, String>) -> Self {
        let mut normalized_files = BTreeMap::new();
        let mut directories = BTreeSet::new();
        directories.insert("/".to_string());

        let mut dir_files: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
        let mut dir_subdirs: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();

        for (raw_path, content) in files {
            let path = normalize_abs_posix(&raw_path);
            let go_text = go_string_from_utf8(content);
            normalized_files.insert(path.clone(), go_text);

            let mut cur = path.as_str();
            let mut is_dir = false;
            while let Some(slash) = cur.rfind('/') {
                let parent = if slash == 0 { "/" } else { &cur[..slash] };
                let name = &cur[slash + 1..];
                if !name.is_empty() {
                    if is_dir {
                        dir_subdirs
                            .entry(parent.to_string())
                            .or_default()
                            .insert(name.to_string());
                    } else {
                        dir_files
                            .entry(parent.to_string())
                            .or_default()
                            .insert(name.to_string());
                    }
                }
                directories.insert(parent.to_string());
                if parent == "/" {
                    break;
                }
                cur = parent;
                is_dir = true;
            }
        }

        let mut dir_entries = BTreeMap::new();
        for dir in &directories {
            let files_vec = dir_files
                .remove(dir)
                .map(|s| s.into_iter().collect())
                .unwrap_or_default();
            let dirs_vec = dir_subdirs
                .remove(dir)
                .map(|s| s.into_iter().collect())
                .unwrap_or_default();
            dir_entries.insert(
                dir.clone(),
                Entries {
                    files: files_vec,
                    directories: dirs_vec,
                    symlinks: None,
                },
            );
        }

        Self {
            files: normalized_files,
            directories,
            dir_entries,
        }
    }

    pub fn into_bundled_fs(self) -> Rc<dyn Fs> {
        bundled::wrap_fs(Rc::new(self))
    }
}

fn is_normalized_abs_posix(path: &str) -> bool {
    let bytes = path.as_bytes();
    if bytes.is_empty() || bytes[0] != b'/' {
        return false;
    }
    if bytes.len() == 1 {
        return true;
    }
    if bytes[bytes.len() - 1] == b'/' {
        return false;
    }
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'\\' {
            return false;
        }
        if b == b'/' {
            let next = i + 1;
            if next < bytes.len() {
                if bytes[next] == b'/' {
                    return false;
                }
                if bytes[next] == b'.' {
                    if next + 1 == bytes.len() || bytes[next + 1] == b'/' {
                        return false;
                    }
                    if bytes[next + 1] == b'.'
                        && (next + 2 == bytes.len() || bytes[next + 2] == b'/')
                    {
                        return false;
                    }
                }
            }
        }
        i += 1;
    }
    true
}

fn normalize_abs_posix_slow(path: &str) -> String {
    let replaced = path.replace('\\', "/");
    let mut parts: Vec<&str> = Vec::new();
    for seg in replaced.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        "/".to_string()
    } else {
        format!("/{}", parts.join("/"))
    }
}

pub fn normalize_abs_posix_cow(path: &str) -> Cow<'_, str> {
    if is_normalized_abs_posix(path) {
        Cow::Borrowed(path)
    } else {
        Cow::Owned(normalize_abs_posix_slow(path))
    }
}

pub fn normalize_abs_posix(path: &str) -> String {
    normalize_abs_posix_cow(path).into_owned()
}

pub fn join_posix(root: &str, rel: &str) -> String {
    if rel.starts_with('/') {
        normalize_abs_posix(rel)
    } else if root == "/" {
        normalize_abs_posix(&format!("/{rel}"))
    } else {
        normalize_abs_posix(&format!("{root}/{rel}"))
    }
}

pub fn relative_posix(root: &str, abs: &str) -> Option<String> {
    let norm_root = normalize_abs_posix_cow(root);
    let norm_abs = normalize_abs_posix_cow(abs);
    if norm_abs.as_ref() == norm_root.as_ref() {
        return Some(String::new());
    }
    if norm_root.as_ref() == "/" {
        return norm_abs.strip_prefix('/').map(String::from);
    }
    norm_abs
        .strip_prefix(norm_root.as_ref())
        .and_then(|rest| rest.strip_prefix('/'))
        .map(String::from)
}

impl Fs for MemFs {
    fn use_case_sensitive_file_names(&self) -> bool {
        true
    }

    fn file_exists(&self, path: &str) -> bool {
        let key = normalize_abs_posix_cow(path);
        self.files.contains_key(key.as_ref())
    }

    fn read_file(&self, path: &str) -> (String, bool) {
        let key = normalize_abs_posix_cow(path);
        match self.files.get(key.as_ref()) {
            Some(content) => (content.clone(), true),
            None => (String::new(), false),
        }
    }

    fn write_file(&self, path: &str, _data: &str) -> Result<(), FsError> {
        Err(FsError::Other(format!("read-only VFS: write_file {path}")))
    }

    fn append_file(&self, path: &str, _data: &str) -> Result<(), FsError> {
        Err(FsError::Other(format!("read-only VFS: append_file {path}")))
    }

    fn remove(&self, path: &str) -> Result<(), FsError> {
        Err(FsError::Other(format!("read-only VFS: remove {path}")))
    }

    fn chtimes(
        &self,
        path: &str,
        _a_time: Option<SystemTime>,
        _m_time: Option<SystemTime>,
    ) -> Result<(), FsError> {
        Err(FsError::Other(format!("read-only VFS: chtimes {path}")))
    }

    fn directory_exists(&self, path: &str) -> bool {
        let key = normalize_abs_posix_cow(path);
        self.directories.contains(key.as_ref())
    }

    fn get_accessible_entries(&self, path: &str) -> Entries {
        let key = normalize_abs_posix_cow(path);
        self.dir_entries
            .get(key.as_ref())
            .cloned()
            .unwrap_or_default()
    }

    fn stat(&self, path: &str) -> Option<FileInfo> {
        let key = normalize_abs_posix_cow(path);
        let name = key.rsplit('/').next().unwrap_or("").to_string();
        if let Some(content) = self.files.get(key.as_ref()) {
            return Some(FileInfo {
                name,
                size: content.len() as i64,
                mode: FileMode(0o644),
                mod_time: None,
            });
        }
        if self.directories.contains(key.as_ref()) {
            return Some(FileInfo {
                name,
                size: 0,
                mode: FileMode::DIR | FileMode(0o755),
                mod_time: None,
            });
        }
        None
    }

    fn realpath(&self, path: &str) -> String {
        normalize_abs_posix(path)
    }
}
