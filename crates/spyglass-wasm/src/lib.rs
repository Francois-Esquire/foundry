use std::cell::RefCell;

use serde::Serialize;
use spyglass_core::WorkspaceConfig;
use spyglass_core::config::ANALYSIS_POLICY_VERSION;
use spyglass_core::evolution::churn::GitHistoryUnavailableReason;
use spyglass_core::workspace::concepts::DATASET_SCHEMA_VERSION;
use spyglass_core::workspace::ingest::WORKSPACE_SCHEMA_VERSION;
use spyglass_core::workspace::projections::WORKSPACE_PROJECTION_SCHEMA_VERSION;
use spyglass_sdk::{AnalyzeOptions, GitHistoryInput, Workspace, WorkspaceSnapshotInput};

const OP_VERSION: u32 = 0;
const OP_RESET: u32 = 1;
const OP_PUT_FILE: u32 = 2;
const OP_SET_CONFIG: u32 = 3;
const OP_SET_GIT_HISTORY: u32 = 4;
const OP_SET_OPTIONS: u32 = 5;
const OP_LOAD_SOURCE_TREE: u32 = 6;
const OP_ANALYZE: u32 = 7;
const OP_MANIFEST: u32 = 8;
const OP_LIST_FILES: u32 = 9;
const OP_READ_FILE: u32 = 10;
const OP_EXPORT_VIRTUAL_FILES: u32 = 11;

const STATUS_ERROR: i32 = -1;
const STATUS_MISSING: i32 = 0;
const STATUS_OK: i32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
struct EngineVersion {
    dataset_schema: u32,
    analysis_policy: u32,
    workspace_schema: u32,
    projection_schema: u32,
}

struct RuntimeState {
    workspace: Workspace,
    input: Vec<u8>,
    output: Vec<u8>,
}

impl Default for RuntimeState {
    fn default() -> Self {
        Self {
            workspace: Workspace::new("/"),
            input: Vec::new(),
            output: Vec::new(),
        }
    }
}

thread_local! {
    static STATE: RefCell<RuntimeState> = RefCell::new(RuntimeState::default());
}

#[cfg(target_arch = "wasm32")]
#[allow(unsafe_code)]
#[link(wasm_import_module = "spyglass_host")]
unsafe extern "C" {
    fn on_progress(ptr: *const u8, len: usize);
}

fn emit_progress(phase: &str, detail: Option<&str>) {
    #[cfg(target_arch = "wasm32")]
    {
        let payload = match detail {
            Some(d) => format!("{phase}\0{d}"),
            None => phase.to_owned(),
        };
        #[allow(unsafe_code)]
        unsafe {
            on_progress(payload.as_ptr(), payload.len());
        }
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        let _ = (phase, detail);
    }
}

fn serialize_json<T: Serialize>(value: &T) -> Result<String, String> {
    serde_json::to_string(value).map_err(|err| format!("serialization failure: {err}"))
}

fn engine_version_json() -> String {
    let version = EngineVersion {
        dataset_schema: DATASET_SCHEMA_VERSION,
        analysis_policy: ANALYSIS_POLICY_VERSION,
        workspace_schema: WORKSPACE_SCHEMA_VERSION,
        projection_schema: WORKSPACE_PROJECTION_SCHEMA_VERSION,
    };
    serde_json::to_string(&version).unwrap_or_else(|_| "{}".to_owned())
}

fn split_nul_pair(text: &str) -> Result<(&str, &str), String> {
    text.split_once('\0')
        .ok_or_else(|| "expected NUL-separated payload".to_owned())
}

fn dispatch_op<F>(
    workspace: &mut Workspace,
    op: u32,
    input: &[u8],
    mut progress: F,
) -> Result<Option<String>, String>
where
    F: FnMut(&str, Option<&str>),
{
    let text = std::str::from_utf8(input).map_err(|err| format!("invalid UTF-8 input: {err}"))?;
    match op {
        OP_VERSION => Ok(Some(engine_version_json())),
        OP_RESET => {
            *workspace = Workspace::new(if text.is_empty() { "/" } else { text });
            Ok(Some(String::new()))
        }
        OP_PUT_FILE => {
            let (path, content) = split_nul_pair(text)?;
            workspace
                .put_file(path, content)
                .map_err(|err| err.to_string())?;
            Ok(Some(String::new()))
        }
        OP_SET_CONFIG => {
            if text.is_empty() {
                workspace.clear_config();
            } else {
                let config: WorkspaceConfig = serde_json::from_str(text)
                    .map_err(|err| format!("invalid config JSON: {err}"))?;
                workspace.set_config(config);
            }
            Ok(Some(String::new()))
        }
        OP_SET_GIT_HISTORY => {
            let (reason_raw, git_raw) = split_nul_pair(text)?;
            if git_raw.is_empty() {
                workspace.clear_git_history();
                if !reason_raw.is_empty() {
                    let reason: GitHistoryUnavailableReason =
                        serde_json::from_value(serde_json::Value::String(reason_raw.to_owned()))
                            .map_err(|_| {
                                format!("unknown git history unavailable reason '{reason_raw}'")
                            })?;
                    workspace.set_git_unavailable_reason(reason);
                }
            } else {
                let git: GitHistoryInput = serde_json::from_str(git_raw)
                    .map_err(|err| format!("invalid git history JSON: {err}"))?;
                workspace.set_git_history(git);
            }
            Ok(Some(String::new()))
        }
        OP_SET_OPTIONS => {
            let options: AnalyzeOptions =
                serde_json::from_str(text).map_err(|err| format!("invalid options JSON: {err}"))?;
            workspace.set_options(options);
            Ok(Some(String::new()))
        }
        OP_LOAD_SOURCE_TREE => {
            let snapshot: WorkspaceSnapshotInput = serde_json::from_str(text)
                .map_err(|err| format!("invalid source tree JSON: {err}"))?;
            *workspace = Workspace::from_snapshot(snapshot).map_err(|err| err.to_string())?;
            Ok(Some(String::new()))
        }
        OP_ANALYZE => {
            workspace
                .analyze_with_progress(&mut progress)
                .map_err(|err| err.to_string())?;
            let summary = workspace.summary().map_err(|err| err.to_string())?;
            serialize_json(&summary).map(Some)
        }
        OP_MANIFEST => {
            let manifest = workspace.manifest().map_err(|err| err.to_string())?;
            serialize_json(manifest).map(Some)
        }
        OP_LIST_FILES => {
            let files = workspace
                .list_virtual_files()
                .map_err(|err| err.to_string())?;
            serialize_json(&files).map(Some)
        }
        OP_READ_FILE => workspace
            .read_virtual_file(text)
            .map_err(|err| err.to_string()),
        OP_EXPORT_VIRTUAL_FILES => {
            let files = workspace
                .to_virtual_files()
                .map_err(|err| err.to_string())?;
            serialize_json(&files).map(Some)
        }
        other => Err(format!("unknown spyglass-wasm op {other}")),
    }
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn spyglass_input(len: usize) -> *mut u8 {
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        state.input.resize(len, 0);
        state.input.as_mut_ptr()
    })
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn spyglass_call(op: u32) -> i32 {
    STATE.with(|cell| {
        let mut state = cell.borrow_mut();
        let RuntimeState {
            workspace,
            input,
            output,
        } = &mut *state;
        output.clear();
        match dispatch_op(workspace, op, input, emit_progress) {
            Ok(Some(text)) => {
                output.extend_from_slice(text.as_bytes());
                STATUS_OK
            }
            Ok(None) => STATUS_MISSING,
            Err(message) => {
                output.extend_from_slice(message.as_bytes());
                STATUS_ERROR
            }
        }
    })
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn spyglass_output_ptr() -> *const u8 {
    STATE.with(|cell| cell.borrow().output.as_ptr())
}

#[allow(unsafe_code)]
#[unsafe(no_mangle)]
pub extern "C" fn spyglass_output_len() -> usize {
    STATE.with(|cell| cell.borrow().output.len())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatch_round_trips_source_tree_progress_and_lazy_reads() {
        let mut ws = Workspace::new("/");
        let input = serde_json::json!({
            "root": "/demo",
            "files": {
                "package.json": r#"{"name":"demo","private":true,"workspaces":["packages/*"]}"#,
                "tsconfig.json": r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ES2022"}}"#,
                "packages/core/package.json": r#"{"name":"@demo/core","private":true,"exports":{".":"./src/index.ts"}}"#,
                "packages/core/src/index.ts": "export const answer = 42;\n"
            },
            "gitUnavailableReason": "not-collected",
            "options": {
                "analyzedAt": "2027-01-01T00:00:00.000Z"
            }
        })
        .to_string();

        dispatch_op(&mut ws, OP_LOAD_SOURCE_TREE, input.as_bytes(), |_, _| {})
            .expect("load source tree");

        let mut phases = Vec::new();
        let summary_raw = dispatch_op(&mut ws, OP_ANALYZE, b"", |phase, detail| {
            phases.push((phase.to_owned(), detail.map(str::to_owned)));
        })
        .expect("analyze")
        .expect("summary output");
        let summary: serde_json::Value = serde_json::from_str(&summary_raw).expect("summary json");
        assert_eq!(summary["packages"], serde_json::json!(["@demo/core"]));
        assert!(phases.iter().any(|(p, _)| p == "discover"));
        assert!(phases.iter().any(|(p, _)| p == "prepare"));
        assert!(
            phases
                .iter()
                .any(|(p, d)| p == "analyze" && d.as_deref() == Some("@demo/core"))
        );
        assert!(phases.iter().any(|(p, _)| p == "derive"));
        assert!(phases.iter().any(|(p, _)| p == "assemble"));

        let listed_raw = dispatch_op(&mut ws, OP_LIST_FILES, b"", |_, _| {})
            .expect("list files")
            .expect("list json");
        let listed: Vec<String> = serde_json::from_str(&listed_raw).expect("listed paths");
        let exported_raw = dispatch_op(&mut ws, OP_EXPORT_VIRTUAL_FILES, b"", |_, _| {})
            .expect("export virtual files")
            .expect("export json");
        let exported: std::collections::BTreeMap<String, String> =
            serde_json::from_str(&exported_raw).expect("exported map");
        assert_eq!(listed, exported.keys().cloned().collect::<Vec<_>>());

        for (path, expected_body) in &exported {
            let actual = dispatch_op(&mut ws, OP_READ_FILE, path.as_bytes(), |_, _| {})
                .expect("read file")
                .unwrap_or_else(|| panic!("missing file {path}"));
            assert_eq!(&actual, expected_body, "mismatch for {path}");
        }
        assert_eq!(
            dispatch_op(&mut ws, OP_READ_FILE, b"does/not/exist.json", |_, _| {})
                .expect("missing file"),
            None
        );

        let version_raw = dispatch_op(&mut ws, OP_VERSION, b"", |_, _| {})
            .expect("version")
            .expect("version json");
        let version: serde_json::Value = serde_json::from_str(&version_raw).expect("version json");
        assert_eq!(version["datasetSchema"], DATASET_SCHEMA_VERSION);
    }

    #[test]
    fn git_history_reason_validation_rejects_unknown_reasons() {
        let mut ws = Workspace::new("/demo");
        dispatch_op(
            &mut ws,
            OP_SET_GIT_HISTORY,
            b"not-git-repository\0",
            |_, _| {},
        )
        .expect("valid reason");
        assert!(dispatch_op(&mut ws, OP_SET_GIT_HISTORY, b"bogus\0", |_, _| {}).is_err());
    }
}
