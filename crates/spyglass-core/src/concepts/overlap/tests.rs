use crate::concepts::inventory::{
    ConceptInventoryPolicy, ConceptSeedKind, ConceptSymbolInput, SymbolKind,
    build_concept_inventory,
};

use super::*;

#[test]
fn tokenizes_names_and_normalizes_symbol_property_names() {
    assert_eq!(name_tokens("HTTPServer"), vec!["http", "server"]);
    assert_eq!(
        name_tokens("XMLHttpRequest"),
        vec!["xml", "http", "request"]
    );
    assert_eq!(
        name_tokens("user_account-v2Record"),
        vec!["user", "account", "v2", "record"]
    );
    assert_eq!(
        stable_property_name("__@iterator@42"),
        "__@iterator".to_string()
    );
    assert_eq!(stable_property_name("plainProp"), "plainProp".to_string());

    let policy = ConceptOverlapPolicy::default();

    let affinity = name_affinity("UserRecord", "UserDto", &policy).expect("affinity");
    assert_eq!(affinity.shared_tokens, vec!["user"]);
    assert!((affinity.jaccard - 1.0).abs() < 1e-12);
}

#[test]
fn assesses_near_equivalent_and_discounts_error_base_properties() {
    let policy = ConceptOverlapPolicy::default();
    let left = ConceptIdentity {
        file: "packages/a/src/user.ts".into(),
        id: "packages/a/src/user.ts#UserRecord".into(),
        in_target: true,
        kind: ConceptSeedKind::Interface,
        name: "UserRecord".into(),
        package: "@acme/a".into(),
    };
    let right = ConceptIdentity {
        file: "packages/b/src/user.ts".into(),
        id: "packages/b/src/user.ts#UserDto".into(),
        in_target: false,
        kind: ConceptSeedKind::Interface,
        name: "UserDto".into(),
        package: "@acme/b".into(),
    };

    let facts = OverlapFacts {
        assignability: Some(ConceptAssignability::Both),
        conversions: vec![
            ConceptConversion {
                file: "packages/b/src/map.ts".into(),
                from: left.id.clone(),
                function: "toDto".into(),
                to: right.id.clone(),
            },
            ConceptConversion {
                file: "packages/b/src/map.ts".into(),
                from: right.id.clone(),
                function: "fromDto".into(),
                to: left.id.clone(),
            },
        ],
        distribution_context: None,
        left: left.clone(),
        name: name_affinity(&left.name, &right.name, &policy),
        right: right.clone(),
        structure: Some(ConceptPropertyOverlap {
            base_shared: Vec::new(),
            compatible_shared: vec!["email".into(), "handle".into(), "role".into()],
            jaccard: 1.0,
            left_only: Vec::new(),
            right_only: Vec::new(),
            shared: vec!["email".into(), "handle".into(), "role".into()],
            shared_over_left: 1.0,
            shared_over_right: 1.0,
        }),
        temporal_context: None,
        usage: None,
    };

    let candidate = assess_overlap(&facts, &policy).expect("overlap candidate");
    assert!(candidate.cross_package);
    assert!(candidate.bidirectional_conversion);
    assert!(
        candidate
            .shapes
            .contains(&ConceptOverlapShape::NearEquivalent)
    );
    assert!(
        candidate
            .shapes
            .contains(&ConceptOverlapShape::ConversionPair)
    );
    assert_eq!(
        candidate.dimensions,
        vec![
            ConceptOverlapDimension::Name,
            ConceptOverlapDimension::Structure,
            ConceptOverlapDimension::Conversion,
        ]
    );

    let error_facts = OverlapFacts {
        assignability: Some(ConceptAssignability::Both),
        conversions: Vec::new(),
        distribution_context: None,
        left,
        name: Some(ConceptNameAffinity {
            jaccard: 1.0,
            shared_tokens: vec!["auth".into()],
        }),
        right,
        structure: Some(ConceptPropertyOverlap {
            base_shared: vec!["message".into(), "name".into(), "stack".into()],
            compatible_shared: vec!["message".into(), "name".into(), "stack".into()],
            jaccard: 1.0,
            left_only: Vec::new(),
            right_only: Vec::new(),
            shared: vec!["message".into(), "name".into(), "stack".into()],
            shared_over_left: 1.0,
            shared_over_right: 1.0,
        }),
        temporal_context: None,
        usage: None,
    };
    assert!(assess_overlap(&error_facts, &policy).is_none());
}

#[test]
fn deduplicates_syntax_properties_and_runs_overlap_end_to_end() {
    let policy = ConceptOverlapPolicy::default();
    let inventory = build_concept_inventory(
        "@acme/a",
        &[ConceptSymbolInput {
            id: "packages/a/src/user.ts#UserRecord".into(),
            name: "UserRecord".into(),
            kind: SymbolKind::Interface,
            declaration_file: "packages/a/src/user.ts".into(),
            declaration_package: "@acme/a".into(),
            start_line: 1,
            exported: true,
        }],
        &[],
        &[],
        &ConceptInventoryPolicy::default(),
    );

    let declarations = vec![
        OverlapDeclarationInput {
            declaration_key: "k1".into(),
            file: "packages/a/src/user.ts".into(),
            id: "packages/a/src/user.ts#UserRecord".into(),
            kind: ConceptSeedKind::Interface,
            name: "UserRecord".into(),
            package: "@acme/a".into(),
            seed_of_packages: vec!["@acme/a".into()],
            syntax_properties: vec!["email".into(), "email".into(), "email".into()],
        },
        OverlapDeclarationInput {
            declaration_key: "k2".into(),
            file: "packages/b/src/account.ts".into(),
            id: "packages/b/src/account.ts#AccountSnapshot".into(),
            kind: ConceptSeedKind::Interface,
            name: "AccountSnapshot".into(),
            package: "@acme/b".into(),
            seed_of_packages: vec!["@acme/b".into()],
            syntax_properties: vec!["email".into(), "email".into(), "email".into()],
        },
        OverlapDeclarationInput {
            declaration_key: "k3".into(),
            file: "packages/c/src/user.ts".into(),
            id: "packages/c/src/user.ts#UserDto".into(),
            kind: ConceptSeedKind::Interface,
            name: "UserDto".into(),
            package: "@acme/c".into(),
            seed_of_packages: vec!["@acme/c".into()],
            syntax_properties: vec!["email".into(), "handle".into(), "role".into()],
        },
    ];

    let conversions = vec![OverlapConversionInput {
        file: "packages/c/src/map.ts".into(),
        from_id: "packages/a/src/user.ts#UserRecord".into(),
        from_key: "k1".into(),
        function: "toDto".into(),
        to_id: "packages/c/src/user.ts#UserDto".into(),
        to_key: "k3".into(),
    }];

    let plan = generate_overlap_pairs(
        "@acme/a",
        &declarations,
        &conversions,
        &inventory,
        None,
        &policy,
    );
    assert_eq!(plan.pairs_generated.property, 0);
    assert_eq!(plan.pairs.len(), 1);
    assert_eq!(plan.pairs[0].right_key, "k3");

    let pair_facts = vec![OverlapPairStructuralInput {
        left_key: "k1".into(),
        right_key: "k3".into(),
        assignability: Some(ConceptAssignability::Both),
        has_structure: true,
        left_data_like: true,
        right_data_like: true,
        left_error_like: false,
        right_error_like: false,
        left_property_count: 3,
        right_property_count: 3,
        shared_properties: vec!["email".into(), "handle".into(), "role".into()],
        compatible_shared_properties: vec!["email".into(), "handle".into(), "role".into()],
        left_only_properties: Vec::new(),
        right_only_properties: Vec::new(),
    }];

    let report = analyze_concept_overlap(&plan, &inventory, None, &pair_facts, &policy);
    assert_eq!(report.summary.candidates, 1);
    assert_eq!(report.summary.conversion_pairs, 1);
    assert_eq!(report.candidates[0].conversions.len(), 1);
}

#[test]
fn sorts_overlap_candidates_using_js_locale_compare_tie_break() {
    let policy = ConceptOverlapPolicy::default();
    let make_candidate = |left_id: &str, right_id: &str| {
        let left = ConceptIdentity {
            file: "packages/a/src/a.ts".into(),
            id: left_id.into(),
            in_target: true,
            kind: ConceptSeedKind::Interface,
            name: "UserRecord".into(),
            package: "@acme/a".into(),
        };
        let right = ConceptIdentity {
            file: "packages/b/src/b.ts".into(),
            id: right_id.into(),
            in_target: false,
            kind: ConceptSeedKind::Interface,
            name: "UserDto".into(),
            package: "@acme/b".into(),
        };
        let facts = OverlapFacts {
            assignability: Some(ConceptAssignability::Both),
            conversions: Vec::new(),
            distribution_context: None,
            left: left.clone(),
            name: name_affinity(&left.name, &right.name, &policy),
            right,
            structure: Some(ConceptPropertyOverlap {
                base_shared: Vec::new(),
                compatible_shared: vec!["a".into(), "b".into(), "c".into()],
                jaccard: 1.0,
                left_only: Vec::new(),
                right_only: Vec::new(),
                shared: vec!["a".into(), "b".into(), "c".into()],
                shared_over_left: 1.0,
                shared_over_right: 1.0,
            }),
            temporal_context: None,
            usage: None,
        };
        assess_overlap(&facts, &policy).expect("candidate")
    };

    let mut candidates = vec![
        make_candidate("packages/a/src/Button.ts#Banana", "packages/b/src/x.ts#X"),
        make_candidate("packages/a/src/api.ts#apple", "packages/b/src/x.ts#X"),
    ];
    sort_candidates(&mut candidates);
    let ids: Vec<&str> = candidates.iter().map(|c| c.left.id.as_str()).collect();
    assert_eq!(
        ids,
        vec![
            "packages/a/src/api.ts#apple",
            "packages/a/src/Button.ts#Banana",
        ]
    );
}
