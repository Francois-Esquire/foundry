use std::collections::BTreeSet;

use goport_core::frontend::compiler::NewProgram;
use goport_core::prelude::{Node, SyntaxKind};
use rustc_hash::FxHashSet;

use crate::program::BuiltProgram;
use crate::types::*;
use crate::vfs::{join_posix, normalize_abs_posix, relative_posix};

use super::*;

fn matches_ambient(name: &str, ambient: &[String]) -> bool {
    ambient.iter().any(|declared| {
        if let Some(star) = declared.find('*') {
            let prefix = &declared[..star];
            let suffix = &declared[star + 1..];
            name.len() >= prefix.len() + suffix.len()
                && name.starts_with(prefix)
                && name.ends_with(suffix)
        } else {
            declared == name
        }
    })
}

fn matches_ambient_pattern(name: &str, ambient: &[String]) -> bool {
    ambient.iter().any(|declared| {
        if let Some(star) = declared.find('*') {
            let prefix = &declared[..star];
            let suffix = &declared[star + 1..];
            name.len() >= prefix.len() + suffix.len()
                && name.starts_with(prefix)
                && name.ends_with(suffix)
        } else {
            false
        }
    })
}

fn collect_ambient_module_names(program: &NewProgram) -> Vec<String> {
    let mut names = BTreeSet::new();
    for parsed in program.get_source_files() {
        if !parsed.external_module_indicator.is_nil() {
            continue;
        }
        for name in &parsed.ambient_module_names {
            names.insert(name.clone());
        }
        for stmt in parsed.root.statements().iter() {
            if stmt.kind() == SyntaxKind::ModuleDeclaration {
                let n = stmt.name();
                if !n.is_nil() && n.kind() == SyntaxKind::StringLiteral {
                    let t = n.text();
                    if !t.is_empty() {
                        names.insert(t.to_string());
                    }
                }
            }
        }
    }
    names.into_iter().collect()
}

fn dir_of_posix(path: &str) -> &str {
    match path.rfind('/') {
        Some(0) => "/",
        Some(i) => &path[..i],
        None => "",
    }
}

pub fn finalize_workspace_diagnostics_and_metadata(
    built: &BuiltProgram,
    mode: &str,
    files: &[FileContext],
    snapshot: &mut WorkspaceSnapshot,
) {
    let mut structured_diagnostics = built.config_diagnostics.clone();

    if mode != "in-memory" {
        snapshot.diagnostics = structured_diagnostics;
        snapshot.type_metadata = Some(WorkspaceTypeMetadata {
            config_diagnostics: built.formatted_config_diagnostics.clone(),
            type_diagnostics: Vec::new(),
            types_option: built.types_option.clone(),
            types_option_source: built.types_option_source.clone(),
            unresolved_packages: Vec::new(),
        });
        return;
    }

    let ctx = context::background();
    let prog_diags = ls_program::get_program_diagnostics(&built.program);
    let global_diags = ls_program::get_global_diagnostics(&built.program, &ctx);

    let mut program_diagnostics = Vec::new();
    for d in prog_diags.into_iter().chain(global_diags) {
        let code = d.code();
        let message = d.localize(&goport_core::locale::DEFAULT);
        structured_diagnostics.push(SemanticDiagnostic {
            code,
            file: None,
            message: message.clone(),
        });
        program_diagnostics.push(format!("TS{code}: {message}"));
    }

    let ambient = collect_ambient_module_names(&built.program);
    let all_program_abs: FxHashSet<String> = built
        .program
        .get_source_files()
        .iter()
        .map(|sf| normalize_abs_posix(sf.file_name()))
        .collect();

    let mut missing_packages: BTreeSet<String> = BTreeSet::new();
    let mut ref_diagnostics: BTreeSet<String> = BTreeSet::new();

    for file in files {
        let file_name = file.rel_path.rsplit('/').next().unwrap_or(&file.rel_path);
        if is_config_module_name(file_name) {
            continue;
        }
        let default_mode = built
            .program
            .get_default_resolution_mode_for_file(&*file.parsed);

        let mut imported_specifiers: Vec<(String, bool)> = Vec::new();
        for &imp_node in &file.parsed.imports {
            if let Some(spec) = module_specifier_string(imp_node) {
                let resolved = built
                    .program
                    .get_resolved_module_from_module_specifier(&*file.parsed, imp_node)
                    .is_some_and(|r| !r.resolved_file_name.is_empty());
                imported_specifiers.push((spec, resolved));
            }
        }

        if imported_specifiers.is_empty() {
            for stmt in file.root.statements().iter() {
                let spec_node = match stmt.kind() {
                    SyntaxKind::ImportDeclaration | SyntaxKind::ExportDeclaration => {
                        stmt.module_specifier()
                    }
                    _ => Node::NIL,
                };
                if let Some(spec) = module_specifier_string(spec_node) {
                    let resolved = built
                        .program
                        .get_resolved_module_from_module_specifier(&*file.parsed, spec_node)
                        .is_some_and(|r| !r.resolved_file_name.is_empty());
                    imported_specifiers.push((spec, resolved));
                }
            }
        }

        for (spec, resolves) in imported_specifiers {
            let bare = !spec.starts_with('.') && !spec.starts_with('/');
            if bare && !resolves && !matches_ambient(&spec, &ambient) {
                missing_packages.insert(spec);
            } else if !bare
                && file.is_declaration
                && !resolves
                && !matches_ambient_pattern(&spec, &ambient)
            {
                let message = format!("Cannot find module '{}' from '{}'.", spec, file.rel_path);
                if ref_diagnostics.insert(format!("TS2307: {message}")) {
                    structured_diagnostics.push(SemanticDiagnostic {
                        code: 2307,
                        file: Some(file.rel_path.clone()),
                        message,
                    });
                }
            }
        }

        for directive in &file.parsed.type_reference_directives {
            let resolved = built
                .program
                .get_resolved_type_reference_directive(
                    &*file.parsed,
                    &directive.file_name,
                    default_mode,
                )
                .is_some_and(|r| !r.resolved_file_name.is_empty());
            if !resolved {
                missing_packages.insert(directive.file_name.clone());
            }
        }

        if file.is_declaration {
            let parent_dir = dir_of_posix(&file.abs_path);
            for reference in &file.parsed.referenced_files {
                let target_abs = if reference.file_name.starts_with('/') {
                    normalize_abs_posix(&reference.file_name)
                } else {
                    join_posix(parent_dir, &reference.file_name)
                };
                let exists = [
                    "", ".ts", ".tsx", ".d.ts", ".mts", ".cts", ".d.mts", ".d.cts",
                ]
                .iter()
                .any(|ext| all_program_abs.contains(&format!("{target_abs}{ext}")));
                if !exists {
                    let target_rel = relative_posix(&built.root, &target_abs).unwrap_or(target_abs);
                    let message = format!(
                        "File '{}' referenced from '{}' not found.",
                        target_rel, file.rel_path
                    );
                    if ref_diagnostics.insert(format!("TS6053: {message}")) {
                        structured_diagnostics.push(SemanticDiagnostic {
                            code: 6053,
                            file: Some(file.rel_path.clone()),
                            message,
                        });
                    }
                }
            }
        }
    }

    let mut type_diagnostics = program_diagnostics;
    type_diagnostics.extend(ref_diagnostics);

    snapshot.diagnostics = structured_diagnostics;
    snapshot.type_metadata = Some(WorkspaceTypeMetadata {
        config_diagnostics: built.formatted_config_diagnostics.clone(),
        type_diagnostics,
        types_option: built.types_option.clone(),
        types_option_source: built.types_option_source.clone(),
        unresolved_packages: missing_packages.into_iter().collect(),
    });
}
