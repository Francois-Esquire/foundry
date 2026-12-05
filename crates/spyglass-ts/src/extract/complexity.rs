use std::collections::BTreeMap;

use goport_core::ast;
use goport_core::checker::Checker;
use goport_core::prelude::{ModifierFlags, Node, SyntaxKind, TypeFlags};
use rustc_hash::FxHashMap;

use crate::types::*;

use super::*;

fn is_boolean_parameter(checker: &mut Checker, param: Node) -> bool {
    let annotation = param.type_();
    if annotation.is_nil() {
        return false;
    }
    if annotation.kind() == SyntaxKind::BooleanKeyword {
        return true;
    }
    if annotation.kind() != SyntaxKind::UnionType && annotation.kind() != SyntaxKind::TypeReference
    {
        return false;
    }
    let ty = checker.get_type_at_location(annotation);
    if ty.is_nil() {
        return false;
    }
    let flags = checker.ty(ty).flags();
    if flags.intersects(TypeFlags::BOOLEAN) {
        return true;
    }
    if flags.intersects(TypeFlags::UNION) {
        let members = checker.ty(ty).types().to_vec();
        return !members.is_empty()
            && members
                .into_iter()
                .all(|m| checker.ty(m).flags().intersects(TypeFlags::BOOLEAN_LITERAL));
    }
    false
}

fn function_kind_of(node: Node) -> Option<&'static str> {
    match node.kind() {
        SyntaxKind::FunctionDeclaration => Some("function"),
        SyntaxKind::FunctionExpression => Some("function-expression"),
        SyntaxKind::ArrowFunction => Some("arrow"),
        SyntaxKind::MethodDeclaration => Some("method"),
        SyntaxKind::Constructor => Some("constructor"),
        SyntaxKind::GetAccessor => Some("getter"),
        SyntaxKind::SetAccessor => Some("setter"),
        _ => None,
    }
}

fn function_name_of(node: Node, file_ctx: &FileContext) -> String {
    if node.kind() == SyntaxKind::Constructor {
        return "constructor".to_string();
    }
    if let Some(n) = name_text(node, file_ctx) {
        return n;
    }
    let parent = node.parent();
    if !parent.is_nil()
        && matches!(
            parent.kind(),
            SyntaxKind::VariableDeclaration
                | SyntaxKind::BindingElement
                | SyntaxKind::PropertyDeclaration
                | SyntaxKind::PropertyAssignment
        )
        && let Some(n) = name_text(parent, file_ctx)
    {
        return n;
    }
    "<anonymous>".to_string()
}

pub(super) fn boolean_parameter_counts_for_boundary(
    checker: &mut Checker,
    root: &str,
    boundary: &BoundaryInput,
    files: &[FileContext],
) -> BTreeMap<String, usize> {
    let matcher = BoundaryMatcher::new(root, boundary);
    let mut counts = BTreeMap::new();
    for file in files {
        if !matcher.contains(&file.abs_path) || file.is_declaration {
            continue;
        }
        let text = file.parsed.text();
        let mut stack = vec![file.root];
        while let Some(node) = stack.pop() {
            if node.is_nil() {
                continue;
            }
            if function_kind_of(node).is_some() && !node.body().is_nil() {
                let start_byte = file.pos.token_start(text, node);
                let (line, col) = file.pos.line_and_column_1based(text, start_byte);
                let name = function_name_of(node, file);
                let mut bool_count = 0usize;
                for param in node.parameters().iter() {
                    if is_boolean_parameter(checker, param) {
                        bool_count += 1;
                    }
                }
                counts.insert(
                    format!("{}#L{line}C{col}#{name}", file.rel_path),
                    bool_count,
                );
            }
            push_children_preorder(node, &mut stack);
        }
    }
    counts
}

struct ComplexityFrame {
    control_depth: usize,
    record: FunctionComplexityFact,
}

enum WalkStep {
    Visit(Node),
    ExitFunction,
    ExitNesting,
}

fn push_walk_children(node: Node, walk: &mut Vec<WalkStep>) {
    let start = walk.len();
    node.for_each_child(|c| {
        walk.push(WalkStep::Visit(c));
        false
    });
    walk[start..].reverse();
}

pub(super) fn analyze_local_complexity(
    checker: &mut Checker,
    root: &str,
    boundary: &BoundaryInput,
    files: &[FileContext],
    collected: &[CollectedDecl],
    policy: &ExtractionPolicy,
) -> Vec<FunctionComplexityFact> {
    let matcher = BoundaryMatcher::new(root, boundary);
    let mut owners_by_node: FxHashMap<Node, &CollectedDecl> = FxHashMap::default();
    for sym in collected {
        for &n in &sym.all_nodes {
            owners_by_node.insert(n, sym);
        }
    }

    let mut functions = Vec::new();
    for file in files {
        if !matcher.contains(&file.abs_path) || file.is_declaration {
            continue;
        }
        walk_file_complexity(checker, file, &owners_by_node, policy, &mut functions);
    }

    functions.sort_by(|a, b| {
        a.file
            .cmp(&b.file)
            .then_with(|| a.line.cmp(&b.line))
            .then_with(|| a.name.cmp(&b.name))
    });
    functions
}

fn is_else_if(node: Node) -> bool {
    let parent = node.parent();
    !parent.is_nil() && parent.kind() == SyntaxKind::IfStatement && parent.else_statement() == node
}

fn deepens_nesting(node: Node) -> bool {
    match node.kind() {
        SyntaxKind::IfStatement => !is_else_if(node),
        SyntaxKind::ForStatement
        | SyntaxKind::ForOfStatement
        | SyntaxKind::ForInStatement
        | SyntaxKind::WhileStatement
        | SyntaxKind::DoStatement
        | SyntaxKind::SwitchStatement
        | SyntaxKind::TryStatement => true,
        _ => false,
    }
}

fn is_statement_kind(kind: SyntaxKind) -> bool {
    matches!(
        kind,
        SyntaxKind::VariableStatement
            | SyntaxKind::ExpressionStatement
            | SyntaxKind::IfStatement
            | SyntaxKind::DoStatement
            | SyntaxKind::WhileStatement
            | SyntaxKind::ForStatement
            | SyntaxKind::ForInStatement
            | SyntaxKind::ForOfStatement
            | SyntaxKind::ContinueStatement
            | SyntaxKind::BreakStatement
            | SyntaxKind::ReturnStatement
            | SyntaxKind::SwitchStatement
            | SyntaxKind::LabeledStatement
            | SyntaxKind::ThrowStatement
            | SyntaxKind::TryStatement
            | SyntaxKind::DebuggerStatement
            | SyntaxKind::ClassDeclaration
            | SyntaxKind::EnumDeclaration
    )
}

fn measure_complexity(
    node: Node,
    metrics: &mut LocalComplexityMetricsFact,
    policy: &ExtractionPolicy,
) {
    let kind = node.kind();
    match kind {
        SyntaxKind::IfStatement => {
            if is_else_if(node) {
                metrics.decisions.else_ifs += 1;
            } else {
                metrics.decisions.ifs += 1;
            }
            metrics.decisions.control_flow += 1;
            metrics.decisions.total += 1;
        }
        SyntaxKind::ConditionalExpression => {
            metrics.decisions.ternaries += 1;
            metrics.decisions.expression += 1;
            metrics.decisions.total += 1;
        }
        SyntaxKind::SwitchStatement => {
            metrics.decisions.switches += 1;
        }
        SyntaxKind::CaseClause => {
            metrics.decisions.cases += 1;
            metrics.decisions.control_flow += 1;
            metrics.decisions.total += 1;
        }
        SyntaxKind::DefaultClause => {
            metrics.decisions.defaults += 1;
        }
        SyntaxKind::BinaryExpression => {
            let op = node.operator_token().kind();
            let counts = match op {
                SyntaxKind::QuestionQuestionToken | SyntaxKind::QuestionQuestionEqualsToken => {
                    policy.count_nullish_coalescing
                }
                SyntaxKind::AmpersandAmpersandToken
                | SyntaxKind::BarBarToken
                | SyntaxKind::AmpersandAmpersandEqualsToken
                | SyntaxKind::BarBarEqualsToken => policy.count_logical_operators,
                _ => false,
            };
            if counts {
                metrics.decisions.logical += 1;
                metrics.decisions.expression += 1;
                metrics.decisions.total += 1;
            }
        }
        SyntaxKind::TryStatement => {
            metrics.exceptions.tries += 1;
            if !node.finally_block().is_nil() {
                metrics.exceptions.finals += 1;
            }
        }
        SyntaxKind::CatchClause => {
            metrics.exceptions.catches += 1;
            metrics.decisions.catches += 1;
            metrics.decisions.control_flow += 1;
            metrics.decisions.total += 1;
        }
        SyntaxKind::AwaitExpression => {
            metrics.r#async.awaits += 1;
        }
        SyntaxKind::YieldExpression => {
            metrics.r#async.yields += 1;
        }
        _ => {}
    }

    match kind {
        SyntaxKind::ForStatement => {
            metrics.loops.r#for += 1;
            metrics.loops.total += 1;
            metrics.decisions.loops += 1;
            metrics.decisions.control_flow += 1;
            metrics.decisions.total += 1;
        }
        SyntaxKind::ForOfStatement => {
            metrics.loops.for_of += 1;
            metrics.loops.total += 1;
            metrics.decisions.loops += 1;
            metrics.decisions.control_flow += 1;
            metrics.decisions.total += 1;
        }
        SyntaxKind::ForInStatement => {
            metrics.loops.for_in += 1;
            metrics.loops.total += 1;
            metrics.decisions.loops += 1;
            metrics.decisions.control_flow += 1;
            metrics.decisions.total += 1;
        }
        SyntaxKind::WhileStatement => {
            metrics.loops.r#while += 1;
            metrics.loops.total += 1;
            metrics.decisions.loops += 1;
            metrics.decisions.control_flow += 1;
            metrics.decisions.total += 1;
        }
        SyntaxKind::DoStatement => {
            metrics.loops.do_while += 1;
            metrics.loops.total += 1;
            metrics.decisions.loops += 1;
            metrics.decisions.control_flow += 1;
            metrics.decisions.total += 1;
        }
        _ => {}
    }

    match kind {
        SyntaxKind::ReturnStatement => metrics.exits.returns += 1,
        SyntaxKind::ThrowStatement => metrics.exits.throws += 1,
        SyntaxKind::BreakStatement => metrics.exits.breaks += 1,
        SyntaxKind::ContinueStatement => metrics.exits.continues += 1,
        _ => {}
    }

    if is_statement_kind(kind) {
        metrics.statements += 1;
    }
}

fn walk_file_complexity(
    checker: &mut Checker,
    file: &FileContext,
    owners_by_node: &FxHashMap<Node, &CollectedDecl>,
    policy: &ExtractionPolicy,
    out: &mut Vec<FunctionComplexityFact>,
) {
    let text = file.parsed.text();
    let mut stack: Vec<ComplexityFrame> = Vec::new();
    let mut walk: Vec<WalkStep> = vec![WalkStep::Visit(file.root)];

    while let Some(step) = walk.pop() {
        match step {
            WalkStep::ExitFunction => {
                if let Some(done) = stack.pop() {
                    out.push(done.record);
                }
            }
            WalkStep::ExitNesting => {
                if let Some(frame) = stack.last_mut() {
                    frame.control_depth = frame.control_depth.saturating_sub(1);
                }
            }
            WalkStep::Visit(node) => {
                if node.is_nil() {
                    continue;
                }
                if node != file.root {
                    if let Some(kind) = function_kind_of(node) {
                        if node.body().is_nil() {
                            continue;
                        }
                        let stack_len = stack.len();
                        for (index, frame) in stack.iter_mut().enumerate() {
                            frame.record.metrics.callbacks.nested_functions += 1;
                            let depth = stack_len - index;
                            if depth > frame.record.metrics.callbacks.max_depth {
                                frame.record.metrics.callbacks.max_depth = depth;
                            }
                        }

                        let start_byte = file.pos.token_start(text, node);
                        let (line, col) = file.pos.line_and_column_1based(text, start_byte);
                        let name = function_name_of(node, file);
                        let mut metrics = LocalComplexityMetricsFact::default();
                        for param in node.parameters().iter() {
                            metrics.parameters.total += 1;
                            if !param.question_token().is_nil() {
                                metrics.parameters.optional += 1;
                            }
                            if !param.initializer().is_nil() {
                                metrics.parameters.defaulted += 1;
                            }
                            if !param.dot_dot_dot_token().is_nil() {
                                metrics.parameters.rest += 1;
                            }
                            if is_boolean_parameter(checker, param) {
                                metrics.parameters.boolean += 1;
                            }
                        }
                        let mod_flags = ast::get_combined_modifier_flags(node);
                        metrics.r#async.r#async = mod_flags.intersects(ModifierFlags::ASYNC);
                        metrics.r#async.generator = !node.asterisk_token().is_nil();

                        let mut owner: Option<&CollectedDecl> = None;
                        let mut cur = node;
                        while !cur.is_nil() && owner.is_none() {
                            owner = owners_by_node.get(&cur).copied();
                            cur = cur.parent();
                        }
                        let direct = stack.is_empty()
                            && owner.is_some_and(|o| {
                                o.all_nodes.contains(&node)
                                    || o.all_nodes.contains(&node.parent())
                                    || o.node.kind() == SyntaxKind::ClassDeclaration
                            });

                        let record = FunctionComplexityFact {
                            exported: direct && owner.is_some_and(|o| o.exported),
                            file: file.rel_path.clone(),
                            id: format!("{}#L{line}C{col}#{name}", file.rel_path),
                            kind: kind.to_string(),
                            line,
                            metrics,
                            name,
                            owner_symbol_id: owner.map(|o| o.id.clone()),
                            package_public: direct && owner.is_some_and(|o| o.package_public),
                        };

                        stack.push(ComplexityFrame {
                            control_depth: 0,
                            record,
                        });
                        walk.push(WalkStep::ExitFunction);
                        push_walk_children(node, &mut walk);
                        continue;
                    }

                    if let Some(frame) = stack.last_mut() {
                        measure_complexity(node, &mut frame.record.metrics, policy);
                        if deepens_nesting(node) {
                            frame.control_depth += 1;
                            if frame.control_depth > frame.record.metrics.nesting.max {
                                frame.record.metrics.nesting.max = frame.control_depth;
                            }
                            walk.push(WalkStep::ExitNesting);
                        }
                        push_walk_children(node, &mut walk);
                        continue;
                    }
                }

                push_walk_children(node, &mut walk);
            }
        }
    }
}
