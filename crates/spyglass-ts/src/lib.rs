mod extract;
mod pos;
mod program;
pub mod types;
mod vfs;

#[cfg(test)]
mod tests;

use std::cell::{RefCell, RefMut};
use std::collections::HashMap;
use std::rc::Rc;

use goport_core::checker::Checker;
use goport_core::gostd::context;
use goport_core::prelude::Node;
use goport_core::program::ls_program::{self, Release};
use rustc_hash::FxHashMap;

use crate::extract::{
    FileContext, evaluate_overlap_pairs_with_checker, extract_package_local_facts,
    extract_package_local_facts_with_checker, extract_workspace_snapshot,
    finalize_workspace_diagnostics_and_metadata,
};
use crate::program::{BuiltProgram, ProgramBuildInput, build_program, lock_goport};
use crate::types::*;

struct CheckerLease {
    checker: Option<Rc<RefCell<Checker>>>,
    release: Option<Release>,
}

impl CheckerLease {
    fn new(checker: Rc<RefCell<Checker>>, release: Release) -> Self {
        Self {
            checker: Some(checker),
            release: Some(release),
        }
    }

    fn borrow_mut(&self) -> RefMut<'_, Checker> {
        self.checker
            .as_ref()
            .expect("checker lease active")
            .borrow_mut()
    }
}

impl Drop for CheckerLease {
    fn drop(&mut self) {
        drop(self.checker.take());
        drop(self.release.take());
    }
}

struct ActiveWorkspaceSession {
    checker_lease: Option<CheckerLease>,
    overlap_nodes: FxHashMap<String, Node>,
    file_contexts: Vec<FileContext>,
    built: BuiltProgram,
}

impl Drop for ActiveWorkspaceSession {
    fn drop(&mut self) {
        drop(self.checker_lease.take());
    }
}

pub struct SemanticEngine {
    next_session_id: u64,
    sessions: HashMap<u64, ActiveWorkspaceSession>,
}

impl Default for SemanticEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for SemanticEngine {
    fn drop(&mut self) {
        if !self.sessions.is_empty() {
            let _guard = lock_goport();
            self.sessions.clear();
        }
    }
}

impl SemanticEngine {
    #[must_use]
    pub fn new() -> Self {
        Self {
            next_session_id: 1,
            sessions: HashMap::new(),
        }
    }

    pub fn extract_package_local(
        &mut self,
        source: PackageSource,
        policy: ExtractionPolicy,
    ) -> Result<PackageLocalFacts, String> {
        let _guard = lock_goport();
        let built = build_program(ProgramBuildInput {
            root: source.root,
            files: source.files,
            declarations: Default::default(),
            root_files: source.root_files,
            compiler_paths: source.compiler_paths,
            compiler_options: source.compiler_options,
            tsconfig: source.tsconfig,
            types_policy: Some("explicit-declarations-and-bundled-libs".to_string()),
            normalize_ts7_base_url: policy.normalize_ts7_base_url,
        })?;
        let facts = extract_package_local_facts(
            &built.program,
            &built.root,
            Some(&built.root_files_rel),
            &source.boundary,
            &policy,
        );
        drop(built);
        Ok(facts)
    }

    pub fn open_workspace(
        &mut self,
        input: WorkspaceInput,
        policy: ExtractionPolicy,
    ) -> Result<OpenWorkspaceReply, String> {
        let _guard = lock_goport();
        let mode = input
            .mode
            .clone()
            .unwrap_or_else(|| "in-memory".to_string());
        let include_module_edges = input.include_module_edges;
        let built = build_program(ProgramBuildInput {
            root: input.root,
            files: input.files,
            declarations: input.declarations,
            root_files: input.root_files,
            compiler_paths: input.compiler_paths,
            compiler_options: input.compiler_options,
            tsconfig: input.tsconfig,
            types_policy: input.types_policy,
            normalize_ts7_base_url: policy.normalize_ts7_base_url,
        })?;

        let ctx = context::background();
        let (checker, checker_release) = ls_program::get_type_checker(&built.program, &ctx);
        let checker_lease = CheckerLease::new(checker, checker_release);
        let session_id = self.next_session_id;
        self.next_session_id += 1;

        let mut artifacts = {
            let mut checker_mut = checker_lease.borrow_mut();
            extract_workspace_snapshot(
                &built.program,
                &mut checker_mut,
                &built.root,
                &built.root_files_rel,
                &input.boundaries,
                &policy,
                include_module_edges,
            )
        };

        finalize_workspace_diagnostics_and_metadata(
            &built,
            &mode,
            &artifacts.file_contexts,
            &mut artifacts.snapshot,
        );

        self.sessions.insert(
            session_id,
            ActiveWorkspaceSession {
                checker_lease: Some(checker_lease),
                overlap_nodes: artifacts.overlap_nodes,
                file_contexts: artifacts.file_contexts,
                built,
            },
        );

        Ok(OpenWorkspaceReply {
            session_id,
            snapshot: artifacts.snapshot,
        })
    }

    pub fn extract_package_local_from_session(
        &mut self,
        session_id: u64,
        boundary: &BoundaryInput,
        policy: &ExtractionPolicy,
    ) -> Result<PackageLocalFacts, String> {
        let Some(session) = self.sessions.get(&session_id) else {
            return Err(format!(
                "Unknown or disposed workspace session {session_id}"
            ));
        };
        let _guard = lock_goport();
        let _program_guard = ls_program::enter(&session.built.program);
        let mut checker = session
            .checker_lease
            .as_ref()
            .expect("checker lease active")
            .borrow_mut();
        Ok(extract_package_local_facts_with_checker(
            &session.built.program,
            &mut checker,
            &session.built.root,
            Some(&session.built.root_files_rel),
            Some(&session.file_contexts),
            boundary,
            policy,
        ))
    }

    pub fn evaluate_overlap_pairs(
        &mut self,
        session_id: u64,
        pairs: &[OverlapPairQuery],
    ) -> Result<Vec<OverlapPairFacts>, String> {
        let Some(session) = self.sessions.get(&session_id) else {
            return Err(format!(
                "Unknown or disposed workspace session {session_id}"
            ));
        };
        let _guard = lock_goport();
        let _program_guard = ls_program::enter(&session.built.program);
        let mut checker = session
            .checker_lease
            .as_ref()
            .expect("checker lease active")
            .borrow_mut();
        Ok(evaluate_overlap_pairs_with_checker(
            &mut checker,
            &session.overlap_nodes,
            pairs,
        ))
    }

    pub fn dispose_session(&mut self, session_id: u64) -> bool {
        let _guard = lock_goport();
        let removed = self.sessions.remove(&session_id);
        let existed = removed.is_some();
        drop(removed);
        existed
    }
}
