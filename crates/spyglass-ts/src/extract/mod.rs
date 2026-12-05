mod complexity;
mod concepts;
mod declarations;
mod diagnostics;
mod edges;
mod exports;
mod imports;
mod overlap;
mod ownership;
mod references;
mod symbols;

use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;

use goport_core::checker::Checker;
use goport_core::frontend::compiler::NewProgram;
use goport_core::frontend::parser::ParsedSourceFile;
use goport_core::gostd::context;
use goport_core::prelude::{Node, SyntaxKind};
use goport_core::program::ls_program;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::pos::FilePositionMap;
use crate::types::*;
use crate::vfs::{normalize_abs_posix, relative_posix};

use complexity::*;
use concepts::*;
use declarations::*;
use edges::*;
use exports::*;
use imports::*;
use overlap::*;
use ownership::*;
use references::*;
use symbols::*;

pub use diagnostics::finalize_workspace_diagnostics_and_metadata;
pub use overlap::evaluate_overlap_pairs_with_checker;

#[derive(Clone)]
pub struct FileContext {
    pub parsed: Rc<ParsedSourceFile>,
    pub root: Node,
    pub abs_path: String,
    pub rel_path: String,
    pub is_declaration: bool,
    pub is_node_modules: bool,
    pub pos: FilePositionMap,
}

pub struct WorkspaceExtractionArtifacts {
    pub snapshot: WorkspaceSnapshot,
    pub overlap_nodes: FxHashMap<String, Node>,
    pub file_contexts: Vec<FileContext>,
}

pub(super) fn push_children_preorder(node: Node, stack: &mut Vec<Node>) {
    let start = stack.len();
    node.for_each_child(|child| {
        stack.push(child);
        false
    });
    stack[start..].reverse();
}

pub fn build_file_contexts(program: &NewProgram, root: &str) -> Vec<FileContext> {
    let mut result = Vec::new();
    for parsed in program.get_source_files() {
        let abs = normalize_abs_posix(parsed.file_name());

        if parsed.file_name().starts_with("bundled://") {
            continue;
        }
        let Some(rel) = relative_posix(root, &abs) else {
            continue;
        };
        let is_declaration = is_declaration_path(&abs);
        let is_node_modules = abs.contains("/node_modules/");
        let pos = FilePositionMap::new(parsed.text());
        result.push(FileContext {
            root: parsed.root,
            parsed: parsed.clone(),
            abs_path: abs,
            rel_path: rel,
            is_declaration,
            is_node_modules,
            pos,
        });
    }
    result.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    result
}

pub fn build_boundary_file_contexts(
    program: &NewProgram,
    root: &str,
    boundary: &BoundaryInput,
    root_files_rel: Option<&[String]>,
) -> Vec<FileContext> {
    let matcher = BoundaryMatcher::new(root, boundary);
    let root_files_set: Option<FxHashSet<&str>> = root_files_rel
        .filter(|rf| !rf.is_empty())
        .map(|rf| rf.iter().map(String::as_str).collect());
    let mut result = Vec::new();
    for parsed in program.get_source_files() {
        if parsed.file_name().starts_with("bundled://") {
            continue;
        }
        let abs = normalize_abs_posix(parsed.file_name());
        if !matcher.contains(&abs) {
            continue;
        }
        let Some(rel) = relative_posix(root, &abs) else {
            continue;
        };
        if root_files_set
            .as_ref()
            .is_some_and(|allowed| !allowed.contains(rel.as_str()))
        {
            continue;
        }
        let is_node_modules = abs.contains("/node_modules/");
        if is_node_modules {
            continue;
        }
        let is_declaration = is_declaration_path(&abs);
        let pos = FilePositionMap::new(parsed.text());
        result.push(FileContext {
            root: parsed.root,
            parsed: parsed.clone(),
            abs_path: abs,
            rel_path: rel,
            is_declaration,
            is_node_modules,
            pos,
        });
    }
    result.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
    result
}

fn filter_boundary_file_contexts(
    cached: &[FileContext],
    root: &str,
    boundary: &BoundaryInput,
    root_files_rel: Option<&[String]>,
) -> Vec<FileContext> {
    let matcher = BoundaryMatcher::new(root, boundary);
    let root_files_set: Option<FxHashSet<&str>> = root_files_rel
        .filter(|rf| !rf.is_empty())
        .map(|rf| rf.iter().map(String::as_str).collect());
    cached
        .iter()
        .filter(|f| {
            !f.is_node_modules
                && matcher.contains(&f.abs_path)
                && root_files_set
                    .as_ref()
                    .is_none_or(|allowed| allowed.contains(f.rel_path.as_str()))
        })
        .cloned()
        .collect()
}

pub fn extract_package_local_facts(
    program: &NewProgram,
    root: &str,
    root_files_rel: Option<&[String]>,
    boundary: &BoundaryInput,
    policy: &ExtractionPolicy,
) -> PackageLocalFacts {
    let _guard = crate::program::lock_goport();
    let ctx = context::background();
    let (checker_rc, _release) = ls_program::get_type_checker(program, &ctx);
    let mut checker = checker_rc.borrow_mut();
    extract_package_local_facts_with_checker(
        program,
        &mut checker,
        root,
        root_files_rel,
        None,
        boundary,
        policy,
    )
}

pub fn extract_package_local_facts_with_checker(
    program: &NewProgram,
    checker: &mut Checker,
    root: &str,
    root_files_rel: Option<&[String]>,
    cached_files: Option<&[FileContext]>,
    boundary: &BoundaryInput,
    policy: &ExtractionPolicy,
) -> PackageLocalFacts {
    let files = match cached_files {
        Some(cached) => filter_boundary_file_contexts(cached, root, boundary, root_files_rel),
        None => build_boundary_file_contexts(program, root, boundary, root_files_rel),
    };
    let file_by_abs: FxHashMap<String, usize> = files
        .iter()
        .enumerate()
        .map(|(i, f)| (f.abs_path.clone(), i))
        .collect();

    let collected = collect_boundary_symbols(checker, root, boundary, &files, &file_by_abs, true);
    let symbols: Vec<PackageLocalSymbolFact> =
        collected.iter().map(to_package_local_symbol_fact).collect();
    let functions = analyze_local_complexity(checker, root, boundary, &files, &collected, policy);

    let seed_kinds: FxHashSet<&str> = policy
        .concept_seed_kinds
        .iter()
        .map(String::as_str)
        .collect();
    let mut seen_seeds = FxHashSet::default();
    let mut seed_by_node = FxHashMap::default();

    for sym in &collected {
        if !seed_kinds.contains(sym.kind.as_str()) {
            continue;
        }
        if !seen_seeds.insert(sym.id.clone()) {
            continue;
        }
        for &n in &sym.all_nodes {
            seed_by_node.insert(n, sym.id.clone());
        }
    }

    let mut groups = vec![SeedGroupState {
        by_node: seed_by_node,
        evidence: Vec::new(),
    }];
    sweep_concept_evidence(checker, &files, &mut groups);
    let concept_evidence = std::mem::take(&mut groups[0].evidence);

    let declarations = collect_package_local_declarations(checker, &files, &collected);

    let id_by_node: FxHashMap<Node, String> = collected
        .iter()
        .flat_map(|s| s.all_nodes.iter().map(move |&n| (n, s.id.clone())))
        .collect();
    let mut default_exports = Vec::new();
    for file in &files {
        let exported = exported_declarations_of_file(checker, file.root);
        if let Some(decls) = exported.get("default") {
            let symbol_id = decls.iter().find_map(|d| id_by_node.get(d).cloned());
            default_exports.push(DefaultExportFact {
                module: file.rel_path.clone(),
                symbol_id,
            });
        }
    }
    default_exports.sort_by(|a, b| a.module.cmp(&b.module));

    let imports = collect_package_local_imports(program, root, boundary, &files, &file_by_abs);
    let module_roles = collect_module_roles(root, boundary, &files);

    PackageLocalFacts {
        concept_evidence,
        declarations,
        default_exports,
        diagnostics: Vec::new(),
        functions,
        imports,
        module_roles,
        package_path: boundary.path.clone(),
        schema_version: SEMANTIC_CONTRACT_SCHEMA_VERSION,
        symbols,
    }
}

#[allow(clippy::too_many_arguments)]
pub fn extract_workspace_snapshot(
    program: &NewProgram,
    checker: &mut Checker,
    root: &str,
    root_files_rel: &[String],
    boundaries: &[BoundaryInput],
    policy: &ExtractionPolicy,
    include_module_edges: bool,
) -> WorkspaceExtractionArtifacts {
    let all_files = build_file_contexts(program, root);
    let root_files_set: FxHashSet<&str> = root_files_rel.iter().map(String::as_str).collect();
    let filtered_files: Vec<FileContext>;
    let files: &[FileContext] = if root_files_set.is_empty() {
        &all_files
    } else {
        filtered_files = all_files
            .iter()
            .filter(|f| root_files_set.contains(f.rel_path.as_str()))
            .cloned()
            .collect();
        &filtered_files
    };
    let file_by_abs: FxHashMap<String, usize> = files
        .iter()
        .enumerate()
        .map(|(i, f)| (f.abs_path.clone(), i))
        .collect();

    let mut per_boundary_collected: Vec<Vec<CollectedDecl>> = Vec::with_capacity(boundaries.len());
    let mut ref_targets: Vec<RefTarget> = Vec::new();

    for boundary in boundaries {
        let collected =
            collect_boundary_symbols(checker, root, boundary, files, &file_by_abs, false);
        let boundary_matcher = BoundaryMatcher::new(root, boundary);

        let mut nodes_by_id: BTreeMap<String, Vec<Node>> = BTreeMap::new();
        let mut findable_ids: Vec<String> = Vec::new();
        let mut seen_ids: FxHashSet<String> = FxHashSet::default();
        for sym in &collected {
            if !policy.skip_references && sym.exported && sym.reference_findable {
                nodes_by_id
                    .entry(sym.id.clone())
                    .or_default()
                    .extend(sym.all_nodes.iter().copied());
                if seen_ids.insert(sym.id.clone()) {
                    findable_ids.push(sym.id.clone());
                }
            }
        }
        for sym_id in findable_ids {
            if let Some(nodes) = nodes_by_id.remove(&sym_id) {
                ref_targets.push(RefTarget {
                    key: format!("{}\0{}", boundary.path, sym_id),
                    boundary: boundary_matcher.clone(),
                    nodes,
                });
            }
        }
        per_boundary_collected.push(collected);
    }

    let (mut ref_map, referenced_file_indices) = if policy.skip_references {
        (FxHashMap::default(), BTreeSet::new())
    } else {
        index_workspace_references(checker, files, &ref_targets)
    };
    let mut file_imports: BTreeMap<String, Vec<FileImportRecord>> = BTreeMap::new();
    for fidx in referenced_file_indices {
        let f = &files[fidx];
        let mut records = Vec::new();
        for stmt in f.root.statements().iter() {
            if stmt.kind() == SyntaxKind::ImportDeclaration {
                let spec_node = stmt.module_specifier();
                if let Some(specifier) = module_specifier_string(spec_node) {
                    let resolved_file = resolve_specifier_rel(program, f, spec_node, root);
                    records.push(FileImportRecord {
                        resolved_file,
                        specifier,
                    });
                }
            }
        }
        file_imports.insert(f.rel_path.clone(), records);
    }

    let seed_kinds: FxHashSet<&str> = policy
        .concept_seed_kinds
        .iter()
        .map(String::as_str)
        .collect();
    let mut seed_groups: Vec<SeedGroupState> = Vec::with_capacity(boundaries.len());
    let mut seed_packages_by_node: FxHashMap<Node, Vec<String>> = FxHashMap::default();

    for (boundary, collected) in boundaries.iter().zip(per_boundary_collected.iter()) {
        let mut by_node = FxHashMap::default();
        let mut seen_ids = FxHashSet::default();
        for sym in collected {
            if !seed_kinds.contains(sym.kind.as_str()) {
                continue;
            }
            if seen_ids.insert(sym.id.clone()) {
                for &n in &sym.all_nodes {
                    by_node.insert(n, sym.id.clone());
                }
                seed_packages_by_node
                    .entry(sym.node)
                    .or_default()
                    .push(boundary.path.clone());
            }
        }
        seed_groups.push(SeedGroupState {
            by_node,
            evidence: Vec::new(),
        });
    }
    sweep_concept_evidence(checker, files, &mut seed_groups);

    let (overlap, overlap_nodes) =
        collect_overlap_index(checker, files, &seed_packages_by_node, policy);

    let ownership_declarations = collect_ownership_declarations(files);
    let module_edges = if include_module_edges {
        Some(collect_cruised_module_edges(program, root, &all_files))
    } else {
        None
    };

    let mut packages: BTreeMap<String, WorkspacePackageFacts> = BTreeMap::new();
    for (bi, (boundary, collected)) in boundaries
        .iter()
        .zip(per_boundary_collected.iter())
        .enumerate()
    {
        let mut references = BTreeMap::new();
        for sym in collected {
            let key = format!("{}\0{}", boundary.path, sym.id);
            if let Some(sites) = ref_map.remove(&key) {
                references.insert(sym.id.clone(), sites);
            }
        }
        let outgoing_imports = collect_outgoing_imports(program, checker, root, boundary, files);
        let boolean_parameters =
            boolean_parameter_counts_for_boundary(checker, root, boundary, files);
        let export_graph = extract_package_export_graph(
            program,
            checker,
            root,
            boundary,
            collected,
            files,
            &file_by_abs,
        );
        let concept_evidence = std::mem::take(&mut seed_groups[bi].evidence);

        packages.insert(
            boundary.path.clone(),
            WorkspacePackageFacts {
                boolean_parameters,
                concept_evidence,
                export_graph,
                outgoing_imports,
                path: boundary.path.clone(),
                references,
                symbols: collected.iter().map(to_workspace_symbol_fact).collect(),
            },
        );
    }

    let program_files: Vec<String> = all_files
        .iter()
        .filter(|f| !f.is_node_modules)
        .map(|f| f.rel_path.clone())
        .collect();
    let mut source_files: Vec<String> = if root_files_rel.is_empty() {
        program_files.clone()
    } else {
        files.iter().map(|f| f.rel_path.clone()).collect()
    };
    source_files.sort();
    source_files.dedup();

    WorkspaceExtractionArtifacts {
        snapshot: WorkspaceSnapshot {
            diagnostics: Vec::new(),
            file_imports,
            module_edges,
            overlap,
            ownership_declarations,
            packages,
            program_files,
            schema_version: SEMANTIC_CONTRACT_SCHEMA_VERSION,
            source_files,
            type_metadata: None,
        },
        overlap_nodes,
        file_contexts: all_files,
    }
}
