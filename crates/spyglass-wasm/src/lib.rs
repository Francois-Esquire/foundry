use std::cell::RefCell;

use serde::Serialize;
use spyglass_core::config::ANALYSIS_POLICY_VERSION;
use spyglass_core::workspace::concepts::DATASET_SCHEMA_VERSION;
use spyglass_core::workspace::ingest::WORKSPACE_SCHEMA_VERSION;
use spyglass_core::workspace::projections::WORKSPACE_PROJECTION_SCHEMA_VERSION;
use spyglass_sdk::{Workspace, WorkspaceSnapshotInput};

const OP_VERSION: u32 = 0;
const OP_LOAD_SOURCE_TREE: u32 = 1;
const OP_ANALYZE: u32 = 2;
const OP_MANIFEST: u32 = 3;
const OP_LIST_FILES: u32 = 4;
const OP_READ_FILE: u32 = 5;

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

fn engine_version_json() -> Result<String, String> {
    let version = EngineVersion {
        dataset_schema: DATASET_SCHEMA_VERSION,
        analysis_policy: ANALYSIS_POLICY_VERSION,
        workspace_schema: WORKSPACE_SCHEMA_VERSION,
        projection_schema: WORKSPACE_PROJECTION_SCHEMA_VERSION,
    };
    serialize_json(&version)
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
        OP_VERSION => engine_version_json().map(Some),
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
                "packages/core/package.json": r#"{"name":"core.projection","private":true,"exports":{".":"./src/index.ts"}}"#,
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
        assert_eq!(summary["packages"], serde_json::json!(["core.projection"]));
        assert!(phases.iter().any(|(p, _)| p == "discover"));
        assert!(phases.iter().any(|(p, _)| p == "prepare"));
        assert!(
            phases
                .iter()
                .any(|(p, d)| p == "analyze" && d.as_deref() == Some("core.projection"))
        );
        assert!(phases.iter().any(|(p, _)| p == "derive"));
        assert!(phases.iter().any(|(p, _)| p == "assemble"));

        let listed_raw = dispatch_op(&mut ws, OP_LIST_FILES, b"", |_, _| {})
            .expect("list files")
            .expect("list json");
        let listed: Vec<String> = serde_json::from_str(&listed_raw).expect("listed paths");
        let exported = ws.to_virtual_files().expect("export virtual files");
        assert_eq!(listed, exported.keys().cloned().collect::<Vec<_>>());
        assert!(listed.iter().any(|p| p == "packages/core.projection.json"));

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
    fn load_source_tree_rejects_unknown_git_unavailable_reason() {
        let mut ws = Workspace::new("/demo");
        let valid = serde_json::json!({
            "root": "/demo",
            "files": {},
            "gitUnavailableReason": "not-git-repository"
        })
        .to_string();
        dispatch_op(&mut ws, OP_LOAD_SOURCE_TREE, valid.as_bytes(), |_, _| {})
            .expect("valid reason");

        let invalid = serde_json::json!({
            "root": "/demo",
            "files": {},
            "gitUnavailableReason": "bogus"
        })
        .to_string();
        assert!(dispatch_op(&mut ws, OP_LOAD_SOURCE_TREE, invalid.as_bytes(), |_, _| {}).is_err());
    }
}
