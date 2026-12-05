use std::cell::RefCell;
use std::collections::BTreeMap;
use std::marker::PhantomData;
use std::rc::Rc;
use std::sync::{Mutex, MutexGuard};

use goport_core::frontend::bundled;
use goport_core::frontend::compiler::{NewProgram, ProgramOptions, new_compiler_host};
use goport_core::frontend::tsoptions::{
    ParsedCommandLine, get_parsed_command_line_of_config_file, new_parsed_command_line,
};
use goport_core::frontend::tspath::{ComparePathsOptions, get_directory_path};
use goport_core::frontend::vfs::Fs;
use goport_core::modulespecifiers::SourceFileForSpecifierGeneration;
use goport_core::prelude::{
    CompilerOptions, JsxEmit, ModuleKind, ModuleResolutionKind, ScriptTarget, Tristate,
};
use goport_core::program::ls_program;
use indexmap::IndexMap;

use crate::types::{CompilerOptionsInput, SemanticDiagnostic};
use crate::vfs::{MemFs, join_posix, normalize_abs_posix, relative_posix};

static GOPORT_LOCK: Mutex<()> = Mutex::new(());

thread_local! {
    static GOPORT_LOCK_STATE: RefCell<(usize, Option<MutexGuard<'static, ()>>)> =
        const { RefCell::new((0, None)) };
}

pub(crate) struct GoportGuard {
    _not_send_sync: PhantomData<*const ()>,
}

impl Drop for GoportGuard {
    fn drop(&mut self) {
        let released = GOPORT_LOCK_STATE
            .try_with(|state| {
                let mut state = state.borrow_mut();
                debug_assert!(state.0 > 0);
                state.0 = state.0.saturating_sub(1);
                if state.0 == 0 { state.1.take() } else { None }
            })
            .ok()
            .flatten();
        drop(released);
    }
}

pub(crate) fn lock_goport() -> GoportGuard {
    let already_held = GOPORT_LOCK_STATE.with(|state| {
        let mut state = state.borrow_mut();
        if state.0 > 0 {
            state.0 += 1;
            true
        } else {
            false
        }
    });
    if !already_held {
        let guard = GOPORT_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        GOPORT_LOCK_STATE.with(|state| {
            let mut state = state.borrow_mut();
            state.0 = 1;
            state.1 = Some(guard);
        });
    }
    GoportGuard {
        _not_send_sync: PhantomData,
    }
}

pub struct BuiltProgram {
    pub program: Rc<NewProgram>,
    pub root: String,
    pub config_diagnostics: Vec<SemanticDiagnostic>,
    pub formatted_config_diagnostics: Vec<String>,
    pub types_option: Vec<String>,
    pub types_option_source: String,
    pub root_files_rel: Vec<String>,
}

impl Drop for BuiltProgram {
    fn drop(&mut self) {
        let _guard = lock_goport();
        ls_program::release_program(&self.program);
    }
}

pub struct ProgramBuildInput {
    pub root: String,
    pub files: BTreeMap<String, String>,
    pub declarations: BTreeMap<String, String>,
    pub root_files: Vec<String>,
    pub compiler_paths: BTreeMap<String, Vec<String>>,
    pub compiler_options: Option<CompilerOptionsInput>,
    pub tsconfig: Option<String>,
    pub types_policy: Option<String>,
    pub normalize_ts7_base_url: bool,
}

pub fn build_program(input: ProgramBuildInput) -> Result<BuiltProgram, String> {
    let _guard = lock_goport();
    let root = normalize_abs_posix(&input.root);

    let need_default_root_files = input.root_files.is_empty();
    let mut candidate_root_files = Vec::new();
    let mut abs_files: BTreeMap<String, String> = BTreeMap::new();
    for (rel, text) in input.files {
        abs_files.insert(join_posix(&root, &rel), text);
        if need_default_root_files {
            candidate_root_files.push(rel);
        }
    }
    for (rel, text) in input.declarations {
        abs_files.insert(join_posix(&root, &rel), text);
    }

    let fs: Rc<dyn Fs> = MemFs::new(abs_files).into_bundled_fs();
    let default_lib_path = bundled::lib_path();

    let mut config_diagnostics: Vec<SemanticDiagnostic> = Vec::new();
    let mut formatted_config_diagnostics: Vec<String> = Vec::new();
    let mut normalized_ts7_base_url = false;

    let (mut opts, declared_types_in_tsconfig) = if let Some(tsconfig_rel) = &input.tsconfig {
        let tsconfig_abs = join_posix(&root, tsconfig_rel);
        let parsed = parse_tsconfig_with_fs(
            &fs,
            &root,
            &tsconfig_abs,
            &mut config_diagnostics,
            &mut formatted_config_diagnostics,
        )?;
        let compiler_opts = (**parsed.compiler_options()).clone();
        let had_types = compiler_opts.types.is_some();
        (compiler_opts, had_types)
    } else {
        (default_compiler_options(), false)
    };

    if let Some(overrides) = &input.compiler_options {
        apply_compiler_option_overrides(&mut opts, overrides, &root);
    }

    let has_explicit_types = declared_types_in_tsconfig
        || input
            .compiler_options
            .as_ref()
            .is_some_and(|o| o.types.is_some());

    let types_option_source = match input.types_policy.as_deref() {
        Some("explicit-declarations-and-bundled-libs") => {
            if has_explicit_types {
                "tsconfig".to_string()
            } else {
                opts.types = Some(Vec::new());
                "policy-empty".to_string()
            }
        }
        _ => {
            if has_explicit_types {
                "tsconfig".to_string()
            } else {
                "native-environment".to_string()
            }
        }
    };
    let types_option = opts.types.clone().unwrap_or_default();

    let allow_js = opts.allow_js.is_true();
    let root_files_rel: Vec<String> = if need_default_root_files {
        candidate_root_files
            .into_iter()
            .filter(|rel| is_default_source_file(rel, allow_js))
            .collect()
    } else {
        input
            .root_files
            .into_iter()
            .map(|rel| relative_posix(&root, &join_posix(&root, &rel)).unwrap_or(rel))
            .collect()
    };
    let root_file_names: Vec<String> = root_files_rel
        .iter()
        .map(|rel| join_posix(&root, rel))
        .collect();

    if input.normalize_ts7_base_url {
        let base_dir = if !opts.base_url.is_empty() {
            normalized_ts7_base_url = true;
            opts.base_url.clone()
        } else if !opts.paths_base_path.is_empty() {
            opts.paths_base_path.clone()
        } else if let Some(tsconfig_rel) = &input.tsconfig {
            get_directory_path(&join_posix(&root, tsconfig_rel))
        } else {
            root.clone()
        };

        if let Some(existing_paths) = opts.paths.as_mut() {
            for targets in existing_paths.values_mut().flatten() {
                for target in targets.iter_mut() {
                    if !target.starts_with('/') {
                        *target = join_posix(&base_dir, target);
                    }
                }
            }
        }
        if normalized_ts7_base_url {
            let paths = opts.paths.get_or_insert_with(IndexMap::new);
            if !paths.contains_key("*") {
                paths.insert("*".to_string(), Some(vec![join_posix(&base_dir, "*")]));
            }
        }
        opts.base_url.clear();
        if normalized_ts7_base_url || opts.paths_base_path.is_empty() {
            opts.paths_base_path = base_dir;
        }
    }

    if !input.compiler_paths.is_empty() {
        let mut merged: IndexMap<String, Option<Vec<String>>> = IndexMap::new();
        for (key, targets) in &input.compiler_paths {
            let resolved_targets: Vec<String> = targets
                .iter()
                .map(|t| {
                    if t.starts_with('/') {
                        normalize_abs_posix(t)
                    } else {
                        join_posix(&root, t)
                    }
                })
                .collect();
            merged.insert(key.clone(), Some(resolved_targets));
        }
        if let Some(existing) = opts.paths.take() {
            for (k, v) in existing {
                merged.insert(k, v);
            }
        }
        opts.paths = Some(merged);
        if opts.paths_base_path.is_empty() {
            opts.paths_base_path = root.clone();
        }
    }

    let compare_opts = ComparePathsOptions {
        use_case_sensitive_file_names: true,
        current_directory: root.clone(),
    };
    let parsed_cmd = Rc::new(new_parsed_command_line(
        Rc::new(opts),
        root_file_names,
        None,
        compare_opts,
    ));

    let host = new_compiler_host(&root, fs, &default_lib_path, None, None, None);
    let program = ls_program::new_program(
        ProgramOptions {
            host,
            config: parsed_cmd,
            use_source_of_project_reference: true,
            single_threaded: Tristate::True,
            typings_location: String::new(),
            project_name: String::new(),
            create_module_resolver: None,
            skip_module_resolution: false,
        },
        None,
    );

    Ok(BuiltProgram {
        program,
        root,
        config_diagnostics,
        formatted_config_diagnostics,
        types_option,
        types_option_source,
        root_files_rel,
    })
}

fn is_default_source_file(rel: &str, allow_js: bool) -> bool {
    let is_ts = (rel.ends_with(".ts")
        || rel.ends_with(".tsx")
        || rel.ends_with(".mts")
        || rel.ends_with(".cts"))
        && !rel.ends_with(".d.ts")
        && !rel.ends_with(".d.mts")
        && !rel.ends_with(".d.cts");
    if is_ts {
        return true;
    }
    allow_js
        && (rel.ends_with(".js")
            || rel.ends_with(".jsx")
            || rel.ends_with(".mjs")
            || rel.ends_with(".cjs"))
}

fn default_compiler_options() -> CompilerOptions {
    CompilerOptions {
        jsx: JsxEmit::REACT_JSX,
        module: ModuleKind::ES_NEXT,
        module_resolution: ModuleResolutionKind::BUNDLER,
        skip_lib_check: Tristate::True,
        strict: Tristate::False,
        target: ScriptTarget::ES2022,
        types: None,
        ..CompilerOptions::default()
    }
}

fn apply_compiler_option_overrides(
    opts: &mut CompilerOptions,
    overrides: &CompilerOptionsInput,
    root: &str,
) {
    if let Some(allow_js) = overrides.allow_js {
        opts.allow_js = if allow_js {
            Tristate::True
        } else {
            Tristate::False
        };
    }
    if let Some(base_url) = &overrides.base_url {
        opts.base_url = join_posix(root, base_url);
    }
    if let Some(paths_base_path) = &overrides.paths_base_path {
        opts.paths_base_path = join_posix(root, paths_base_path);
    }
    if !overrides.paths.is_empty() {
        let mut map = opts.paths.take().unwrap_or_default();
        for (k, v) in &overrides.paths {
            map.insert(k.clone(), Some(v.clone()));
        }
        opts.paths = Some(map);
    }
    if let Some(types) = &overrides.types {
        opts.types = Some(types.clone());
    }
    if let Some(strict) = overrides.strict {
        opts.strict = if strict {
            Tristate::True
        } else {
            Tristate::False
        };
    }
    if let Some(skip_lib_check) = overrides.skip_lib_check {
        opts.skip_lib_check = if skip_lib_check {
            Tristate::True
        } else {
            Tristate::False
        };
    }
    if let Some(jsx) = &overrides.jsx {
        opts.jsx = match jsx.to_ascii_lowercase().as_str() {
            "react" => JsxEmit::REACT,
            "react-jsx" => JsxEmit::REACT_JSX,
            "react-jsxdev" => JsxEmit::REACT_JSX_DEV,
            "preserve" => JsxEmit::PRESERVE,
            "react-native" => JsxEmit::REACT_NATIVE,
            _ => opts.jsx,
        };
    }
    if let Some(module) = &overrides.module {
        opts.module = match module.to_ascii_lowercase().as_str() {
            "esnext" => ModuleKind::ES_NEXT,
            "es2022" => ModuleKind::ES2022,
            "es2020" => ModuleKind::ES2020,
            "es2015" => ModuleKind::ES2015,
            "commonjs" => ModuleKind::COMMON_JS,
            "nodenext" => ModuleKind::NODE_NEXT,
            "node16" => ModuleKind::NODE16,
            "preserve" => ModuleKind::PRESERVE,
            _ => opts.module,
        };
    }
    if let Some(mr) = &overrides.module_resolution {
        opts.module_resolution = match mr.to_ascii_lowercase().as_str() {
            "bundler" => ModuleResolutionKind::BUNDLER,
            "nodenext" => ModuleResolutionKind::NODE_NEXT,
            "node16" => ModuleResolutionKind::NODE16,
            "node" | "node10" => ModuleResolutionKind::NODE10,
            _ => opts.module_resolution,
        };
    }
    if let Some(target) = &overrides.target {
        opts.target = match target.to_ascii_lowercase().as_str() {
            "esnext" => ScriptTarget::ES_NEXT,
            "es2024" => ScriptTarget::ES2024,
            "es2023" => ScriptTarget::ES2023,
            "es2022" => ScriptTarget::ES2022,
            "es2021" => ScriptTarget::ES2021,
            "es2020" => ScriptTarget::ES2020,
            "es2019" => ScriptTarget::ES2019,
            "es2018" => ScriptTarget::ES2018,
            "es2017" => ScriptTarget::ES2017,
            "es2016" => ScriptTarget::ES2016,
            "es2015" | "es6" => ScriptTarget::ES2015,
            _ => opts.target,
        };
    }
}

struct SimpleParseHost {
    fs: Rc<dyn Fs>,
    cwd: String,
}

impl goport_core::frontend::tsoptions::ParseConfigHost for SimpleParseHost {
    fn fs(&self) -> Rc<dyn Fs> {
        self.fs.clone()
    }

    fn get_current_directory(&self) -> String {
        self.cwd.clone()
    }
}

fn parse_tsconfig_with_fs(
    fs: &Rc<dyn Fs>,
    root: &str,
    tsconfig_abs: &str,
    out_diagnostics: &mut Vec<SemanticDiagnostic>,
    out_formatted: &mut Vec<String>,
) -> Result<ParsedCommandLine, String> {
    let host = SimpleParseHost {
        fs: fs.clone(),
        cwd: root.to_string(),
    };
    let (parsed, errors) =
        get_parsed_command_line_of_config_file(tsconfig_abs, None, None, &host, None);
    for diag in &errors {
        let code = diag.code();
        if code == 18003 {
            continue;
        }
        let message = diag.localize(&goport_core::locale::DEFAULT);
        let sf = diag.file();
        let file = if sf.is_nil() {
            None
        } else {
            relative_posix(root, &sf.file_name())
        };
        out_formatted.push(format!("TS{code}: {message}"));
        out_diagnostics.push(SemanticDiagnostic {
            code,
            file,
            message,
        });
    }
    parsed.ok_or_else(|| {
        let detail = out_formatted
            .first()
            .cloned()
            .unwrap_or_else(|| format!("Failed to parse tsconfig at {tsconfig_abs}"));
        format!("TSCONFIG_PARSE_ERROR: {detail}")
    })
}
