use std::env;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::ExitCode;
use std::time::{SystemTime, UNIX_EPOCH};

use spyglass_core::WorkspaceConfig;
use spyglass_fs::{NativeDatasetSink, NativeFs};
use spyglass_sdk::{AnalyzeOptions, SpyglassSdk};

const USAGE: &str = "usage: dump_dataset <workspace-root> <output-dir> [--now <ISO-8601>] [--no-git] [--config-json <path>] [--no-internals]";

struct CliArgs {
    workspace_root: PathBuf,
    output_dir: PathBuf,
    now: Option<String>,
    no_git: bool,
    config_json: Option<PathBuf>,
    no_internals: bool,
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("dump_dataset: {message}");
            ExitCode::FAILURE
        }
    }
}

fn run() -> Result<(), String> {
    let Some(args) = parse_args(env::args().skip(1))? else {
        println!("{USAGE}");
        return Ok(());
    };

    let mut fs = NativeFs::new(&args.workspace_root).map_err(|err| {
        format!(
            "failed to open workspace '{}': {err}",
            args.workspace_root.display()
        )
    })?;

    validate_output_dir(fs.root_path(), &args.output_dir)?;

    if args.no_git {
        fs = fs.with_git_log(false);
    }

    if let Some(config_path) = &args.config_json {
        let raw = fs::read_to_string(config_path)
            .map_err(|err| format!("failed to read config '{}': {err}", config_path.display()))?;
        let config: WorkspaceConfig = serde_json::from_str(&raw)
            .map_err(|err| format!("failed to parse config '{}': {err}", config_path.display()))?;
        fs = fs.with_config(config);
    }

    let options = AnalyzeOptions {
        include_internals: !args.no_internals,
        analyzed_at: Some(args.now.unwrap_or_else(current_utc_iso8601)),
        ..AnalyzeOptions::default()
    };

    let model = SpyglassSdk::new()
        .analyze(&fs, &options)
        .map_err(|err| format!("failed to analyze workspace: {err}"))?;

    validate_output_dir(fs.root_path(), &args.output_dir)?;
    match fs::symlink_metadata(&args.output_dir) {
        Ok(_) => {
            fs::remove_dir_all(&args.output_dir).map_err(|err| {
                format!(
                    "failed to clear output directory '{}': {err}",
                    args.output_dir.display()
                )
            })?;
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => {
            return Err(format!(
                "failed to inspect output directory '{}': {err}",
                args.output_dir.display()
            ));
        }
    }
    fs::create_dir_all(&args.output_dir).map_err(|err| {
        format!(
            "failed to create output directory '{}': {err}",
            args.output_dir.display()
        )
    })?;

    let mut sink = NativeDatasetSink::new(&args.output_dir);
    model.write_to_sink(&mut sink).map_err(|err| {
        format!(
            "failed to write dataset to '{}': {err}",
            args.output_dir.display()
        )
    })?;

    Ok(())
}

fn validate_output_dir(workspace_canon: &Path, output_dir: &Path) -> Result<(), String> {
    if output_dir.as_os_str().is_empty() {
        return Err("output directory path must not be empty".to_owned());
    }

    match fs::symlink_metadata(output_dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "refusing to use symlinked output directory '{}'",
                    output_dir.display()
                ));
            }
            if !meta.is_dir() {
                return Err(format!(
                    "output path '{}' exists and is not a directory",
                    output_dir.display()
                ));
            }
            let canon = fs::canonicalize(output_dir).map_err(|err| {
                format!(
                    "failed to canonicalize output directory '{}': {err}",
                    output_dir.display()
                )
            })?;
            ensure_safe_canonical_output(workspace_canon, &canon, output_dir)
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let resolved = resolve_nonexistent_output_path(output_dir)?;
            ensure_safe_canonical_output(workspace_canon, &resolved, output_dir)
        }
        Err(err) => Err(format!(
            "failed to inspect output directory '{}': {err}",
            output_dir.display()
        )),
    }
}

fn ensure_safe_canonical_output(
    workspace_canon: &Path,
    resolved: &Path,
    display_path: &Path,
) -> Result<(), String> {
    if resolved.parent().is_none() {
        return Err(format!(
            "refusing to use filesystem root as output directory '{}'",
            display_path.display()
        ));
    }
    if workspace_canon.starts_with(resolved) {
        return Err(format!(
            "refusing to use workspace or ancestor directory as output directory '{}'",
            display_path.display()
        ));
    }
    Ok(())
}

fn resolve_nonexistent_output_path(output_dir: &Path) -> Result<PathBuf, String> {
    let abs = if output_dir.is_absolute() {
        output_dir.to_path_buf()
    } else {
        env::current_dir()
            .map_err(|err| format!("failed to resolve current directory: {err}"))?
            .join(output_dir)
    };
    let comps: Vec<Component<'_>> = abs.components().collect();
    let mut existing_len = comps.len();
    let canon_ancestor = loop {
        if existing_len == 0 {
            return Err(format!(
                "output directory '{}' has no existing ancestor",
                output_dir.display()
            ));
        }
        let prefix: PathBuf = comps[..existing_len].iter().collect();
        match fs::canonicalize(&prefix) {
            Ok(canon) => break canon,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                existing_len -= 1;
            }
            Err(err) => {
                return Err(format!(
                    "failed to inspect ancestor '{}' of output directory '{}': {err}",
                    prefix.display(),
                    output_dir.display()
                ));
            }
        }
    };
    if !canon_ancestor.is_dir() {
        return Err(format!(
            "ancestor '{}' of output directory '{}' is not a directory",
            canon_ancestor.display(),
            output_dir.display()
        ));
    }
    let mut resolved = canon_ancestor;
    for comp in &comps[existing_len..] {
        match comp {
            Component::Normal(seg) => resolved.push(seg),
            Component::CurDir => {}
            Component::ParentDir => {
                resolved.pop();
            }
            Component::RootDir | Component::Prefix(_) => {}
        }
    }
    Ok(resolved)
}

fn current_utc_iso8601() -> String {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let total_secs = duration.as_secs();
    let millis = duration.subsec_millis();
    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3_600;
    let minute = (secs_of_day % 3_600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(month <= 2);

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

fn parse_args<I>(mut iter: I) -> Result<Option<CliArgs>, String>
where
    I: Iterator<Item = String>,
{
    let mut positionals: Vec<String> = Vec::new();
    let mut now: Option<String> = None;
    let mut no_git = false;
    let mut config_json: Option<PathBuf> = None;
    let mut no_internals = false;

    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "-h" | "--help" => return Ok(None),
            "--no-git" => no_git = true,
            "--no-internals" => no_internals = true,
            "--now" => {
                let value = iter
                    .next()
                    .ok_or_else(|| format!("missing value for --now\n{USAGE}"))?;
                now = Some(value);
            }
            "--config-json" => {
                let value = iter
                    .next()
                    .ok_or_else(|| format!("missing value for --config-json\n{USAGE}"))?;
                config_json = Some(PathBuf::from(value));
            }
            other => {
                if let Some(value) = other.strip_prefix("--now=") {
                    if value.is_empty() {
                        return Err(format!("missing value for --now\n{USAGE}"));
                    }
                    now = Some(value.to_owned());
                } else if let Some(value) = other.strip_prefix("--config-json=") {
                    if value.is_empty() {
                        return Err(format!("missing value for --config-json\n{USAGE}"));
                    }
                    config_json = Some(PathBuf::from(value));
                } else if other.starts_with('-') {
                    return Err(format!("unknown option '{other}'\n{USAGE}"));
                } else {
                    positionals.push(arg);
                }
            }
        }
    }

    let [workspace_root, output_dir]: [String; 2] =
        positionals.try_into().map_err(|items: Vec<String>| {
            format!(
                "expected 2 positional arguments (<workspace-root> <output-dir>), got {}\n{USAGE}",
                items.len()
            )
        })?;

    Ok(Some(CliArgs {
        workspace_root: PathBuf::from(workspace_root),
        output_dir: PathBuf::from(output_dir),
        now,
        no_git,
        config_json,
        no_internals,
    }))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::*;

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(prefix: &str) -> Self {
            static NEXT_ID: AtomicU64 = AtomicU64::new(0);
            let seq = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("system clock after UNIX_EPOCH")
                .as_nanos();
            let path = env::temp_dir().join(format!(
                "spyglass-dump-dataset-{prefix}-{}-{unique}-{seq}",
                std::process::id()
            ));
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn validate_output_dir_rejects_dangerous_targets_and_accepts_safe_dirs() {
        let base = TempDir::new("validate");
        let workspace = base.path.join("workspace");
        fs::create_dir_all(&workspace).expect("create workspace");
        let workspace_canon = fs::canonicalize(&workspace).expect("canonicalize workspace");

        assert!(validate_output_dir(&workspace_canon, Path::new("")).is_err());
        assert!(validate_output_dir(&workspace_canon, &workspace).is_err());
        assert!(validate_output_dir(&workspace_canon, &base.path).is_err());
        assert!(validate_output_dir(&workspace_canon, Path::new("/")).is_err());
        assert!(validate_output_dir(&workspace_canon, &workspace.join("missing/..")).is_err());

        let regular_file = base.path.join("output.txt");
        fs::write(&regular_file, "hello").expect("write regular file");
        assert!(validate_output_dir(&workspace_canon, &regular_file).is_err());

        let existing_sibling = base.path.join("existing-out");
        fs::create_dir_all(&existing_sibling).expect("create existing sibling");
        assert!(validate_output_dir(&workspace_canon, &existing_sibling).is_ok());

        let nonexistent_sibling = base.path.join("new-out").join("nested");
        assert!(validate_output_dir(&workspace_canon, &nonexistent_sibling).is_ok());

        let existing_child = workspace.join("out");
        fs::create_dir_all(&existing_child).expect("create existing child");
        assert!(validate_output_dir(&workspace_canon, &existing_child).is_ok());

        let nonexistent_child = workspace.join("new-child").join("nested");
        assert!(validate_output_dir(&workspace_canon, &nonexistent_child).is_ok());
    }

    #[cfg(unix)]
    #[test]
    fn validate_output_dir_rejects_symlinked_directory() {
        let base = TempDir::new("symlink");
        let workspace = base.path.join("workspace");
        let target_dir = base.path.join("real-out");
        let symlink_out = base.path.join("link-out");
        fs::create_dir_all(&workspace).expect("create workspace");
        fs::create_dir_all(&target_dir).expect("create target dir");
        std::os::unix::fs::symlink(&target_dir, &symlink_out).expect("create symlink");
        let workspace_canon = fs::canonicalize(&workspace).expect("canonicalize workspace");

        assert!(validate_output_dir(&workspace_canon, &symlink_out).is_err());
    }
}
