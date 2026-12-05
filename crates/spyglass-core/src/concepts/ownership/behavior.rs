use std::collections::BTreeMap;

use indexmap::IndexSet;
use rustc_hash::{FxHashMap, FxHashSet};

use crate::concepts::inventory::{
    ConceptFamily, ConceptRelationshipKind, ConceptRepresentation,
    ConceptRepresentationRelationship, ConceptSeedKind,
};
use crate::discovery::{FileKind, classify_file};
use crate::ordering::{js_locale_compare, share};

use super::types::{
    BehaviorKindCounts, BehaviorMemberKind, BehaviorParticipantRole, ConceptBehaviorDistribution,
    ConceptBehaviorPackageSummary, ConceptBehaviorParticipant, ConceptRepresentationKinds,
    OwnershipClassMemberInput, OwnershipDeclarationInput, ParticipantLineRange,
};

#[derive(Default)]
struct BehaviorTally {
    constructors: usize,
    contract: usize,
    functions: usize,
    implementation: usize,
    kinds: BTreeMap<FileKind, BehaviorKindCounts>,
    methods: usize,
}

impl BehaviorTally {
    fn count(&mut self, kind: FileKind, role: BehaviorParticipantRole) {
        let entry = self.kinds.entry(kind).or_default();
        match role {
            BehaviorParticipantRole::Contract => {
                self.contract += 1;
                entry.contract += 1;
            }
            BehaviorParticipantRole::Implementation => {
                self.implementation += 1;
                entry.implementation += 1;
            }
        }
    }
}

fn is_behavior_relationship(kind: ConceptRelationshipKind) -> bool {
    matches!(
        kind,
        ConceptRelationshipKind::ParameterType
            | ConceptRelationshipKind::ReturnType
            | ConceptRelationshipKind::Constructs
    )
}

pub(super) fn behavior_of(
    family: &ConceptFamily,
    declarations_by_file: &BTreeMap<String, BTreeMap<String, OwnershipDeclarationInput>>,
) -> ConceptBehaviorDistribution {
    let mut lines_by_symbol: FxHashMap<&str, Vec<usize>> = FxHashMap::default();
    for item in &family.evidence {
        let Some(rel) = item.kind.as_relationship() else {
            continue;
        };
        if !is_behavior_relationship(rel) {
            continue;
        }
        let Some(source) = &item.source else {
            continue;
        };
        lines_by_symbol
            .entry(source.symbol_id.as_str())
            .or_default()
            .push(item.line);
    }

    let implementing: FxHashSet<&str> = family
        .representations
        .iter()
        .filter(|rep| {
            rep.relationship == ConceptRepresentationRelationship::Implementation
                || (rep.relationship == ConceptRepresentationRelationship::Extension
                    && family.seed.kind == ConceptSeedKind::Class)
        })
        .map(|rep| rep.symbol_id.as_str())
        .collect();

    let mut tallies: BTreeMap<String, BehaviorTally> = BTreeMap::new();
    let mut participants: Vec<ConceptBehaviorParticipant> = Vec::new();
    let mut seen: FxHashSet<&str> = FxHashSet::default();

    let count_member = |entry: &mut BehaviorTally,
                        rep: &ConceptRepresentation,
                        kind: FileKind,
                        member: &OwnershipClassMemberInput,
                        role: BehaviorParticipantRole,
                        participants: &mut Vec<ConceptBehaviorParticipant>| {
        let is_ctor = member.kind == "constructor";
        if is_ctor {
            entry.constructors += 1;
        } else {
            entry.methods += 1;
        }
        entry.count(kind, role);
        let member_label = if is_ctor {
            "constructor"
        } else if member.name.is_empty() {
            "member"
        } else {
            member.name.as_str()
        };
        participants.push(ConceptBehaviorParticipant {
            file: rep.file.clone(),
            kind,
            lines: Some(ParticipantLineRange {
                start: member.start_line,
                end: member.end_line,
            }),
            member: if is_ctor {
                BehaviorMemberKind::Constructor
            } else {
                BehaviorMemberKind::Method
            },
            package: rep.package.clone(),
            role,
            symbol: format!("{}.{member_label}", rep.name),
        });
    };

    for rep in &family.representations {
        if !seen.insert(rep.symbol_id.as_str()) {
            continue;
        }
        let Some(decl) = declarations_by_file
            .get(&rep.file)
            .and_then(|file_decls| file_decls.get(&rep.name))
        else {
            continue;
        };
        let kind = classify_file(&rep.file);
        let lines = lines_by_symbol
            .get(rep.symbol_id.as_str())
            .map_or(&[][..], Vec::as_slice);

        if decl.kind == "class" {
            let members = decl.bodied_members.as_deref().unwrap_or(&[]);
            if implementing.contains(rep.symbol_id.as_str()) {
                let entry = tallies.entry(rep.package.clone()).or_default();
                for member in members {
                    count_member(
                        entry,
                        rep,
                        kind,
                        member,
                        BehaviorParticipantRole::Implementation,
                        &mut participants,
                    );
                }
                continue;
            }
            let mut matched: IndexSet<usize> = IndexSet::new();
            for &line in lines {
                if let Some((idx, _)) = members
                    .iter()
                    .enumerate()
                    .find(|(_, m)| m.start_line <= line && line <= m.end_line)
                {
                    matched.insert(idx);
                }
            }
            if matched.is_empty() {
                continue;
            }
            let entry = tallies.entry(rep.package.clone()).or_default();
            for idx in matched {
                count_member(
                    entry,
                    rep,
                    kind,
                    &members[idx],
                    BehaviorParticipantRole::Contract,
                    &mut participants,
                );
            }
            continue;
        }

        if !lines.is_empty() && matches!(decl.kind.as_str(), "function-like" | "function") {
            let entry = tallies.entry(rep.package.clone()).or_default();
            entry.functions += 1;
            entry.count(kind, BehaviorParticipantRole::Contract);
            participants.push(ConceptBehaviorParticipant {
                file: rep.file.clone(),
                kind,
                lines: Some(ParticipantLineRange {
                    start: decl.start_line,
                    end: decl.end_line,
                }),
                member: BehaviorMemberKind::Function,
                package: rep.package.clone(),
                role: BehaviorParticipantRole::Contract,
                symbol: rep.name.clone(),
            });
        }
    }

    participants.sort_by(|a, b| {
        js_locale_compare(&a.file, &b.file)
            .then_with(|| js_locale_compare(&a.symbol, &b.symbol))
            .then_with(|| js_locale_compare(a.role.as_str(), b.role.as_str()))
    });

    let total: usize = tallies
        .values()
        .map(|entry| entry.contract + entry.implementation)
        .sum();
    let contract_total: usize = tallies.values().map(|entry| entry.contract).sum();

    let mut by_package: Vec<ConceptBehaviorPackageSummary> = tallies
        .into_iter()
        .map(|(package, entry)| {
            let own = entry.contract + entry.implementation;
            ConceptBehaviorPackageSummary {
                package,
                functions: entry.functions,
                methods: entry.methods,
                constructors: entry.constructors,
                contract: entry.contract,
                implementation: entry.implementation,
                share: share(own, total),
                kinds: entry.kinds,
            }
        })
        .collect();
    by_package.sort_by(|a, b| {
        (b.contract + b.implementation)
            .cmp(&(a.contract + a.implementation))
            .then_with(|| js_locale_compare(&a.package, &b.package))
    });

    ConceptBehaviorDistribution {
        by_package,
        contract_total,
        participants,
        total,
    }
}

pub(super) fn representation_kinds_of(family: &ConceptFamily) -> Vec<ConceptRepresentationKinds> {
    let mut rows: BTreeMap<String, BTreeMap<FileKind, usize>> = BTreeMap::new();
    let mut seen: FxHashSet<&str> = FxHashSet::default();
    seen.insert(family.seed.id.as_str());

    let mut add = |pkg: &str, file: &str| {
        let kind = classify_file(file);
        *rows
            .entry(pkg.to_string())
            .or_default()
            .entry(kind)
            .or_insert(0) += 1;
    };

    add(
        family.seed.declaration.package.as_str(),
        family.seed.declaration.file.as_str(),
    );
    for rep in &family.representations {
        if !seen.insert(rep.symbol_id.as_str()) {
            continue;
        }
        add(rep.package.as_str(), rep.file.as_str());
    }

    let mut out: Vec<ConceptRepresentationKinds> = rows
        .into_iter()
        .map(|(package, kinds)| ConceptRepresentationKinds { kinds, package })
        .collect();
    out.sort_by(|a, b| js_locale_compare(&a.package, &b.package));
    out
}
