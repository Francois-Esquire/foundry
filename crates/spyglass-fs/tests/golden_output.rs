use std::collections::BTreeMap;
use std::path::PathBuf;

use spyglass_core::WorkspaceConfig;
use spyglass_core::config::domains::DomainDeclaration;
use spyglass_core::config::rules::{Rule, RuleEffect, RuleOperator};
use spyglass_core::hash::sha256_hex;
use spyglass_fs::NativeFs;
use spyglass_sdk::{AnalyzeOptions, Workspace};

const DETERMINISTIC_NOW: &str = "2027-01-01T00:00:00.000Z";

fn fixture_dir(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../apps/spyglass/test/lib/fixtures")
        .join(name)
}

fn semantics_config() -> WorkspaceConfig {
    WorkspaceConfig {
        domains: vec![
            DomainDeclaration {
                name: "product".to_owned(),
                facets: vec!["apps/a".to_owned()],
                domains: vec![DomainDeclaration {
                    name: "geometry".to_owned(),
                    facets: vec!["packages/b".to_owned()],
                    domains: vec![],
                    reason: Some("Shared shape primitives".to_owned()),
                    weight: None,
                }],
                reason: Some("End-user product surface".to_owned()),
                weight: None,
            },
            DomainDeclaration {
                name: "tooling".to_owned(),
                facets: vec!["tooling/c".to_owned()],
                domains: vec![],
                reason: None,
                weight: None,
            },
        ],
        exclude: vec![],
        history: Default::default(),
        rules: vec![
            Rule {
                effect: RuleEffect::Require,
                operator: RuleOperator::Internalize,
                subject: "packages/b".to_owned(),
            },
            Rule {
                effect: RuleEffect::Permit,
                operator: RuleOperator::Internalize,
                subject: "tooling/c".to_owned(),
            },
        ],
    }
}

fn locality_config() -> WorkspaceConfig {
    WorkspaceConfig {
        domains: vec![
            DomainDeclaration {
                name: "foundation".to_owned(),
                facets: vec!["packages/core".to_owned(), "packages/store".to_owned()],
                domains: vec![],
                reason: Some("Core domain and persistence".to_owned()),
                weight: None,
            },
            DomainDeclaration {
                name: "delivery".to_owned(),
                facets: vec![
                    "packages/app".to_owned(),
                    "packages/plug-a".to_owned(),
                    "packages/plug-b".to_owned(),
                ],
                domains: vec![],
                reason: None,
                weight: None,
            },
        ],
        exclude: vec![],
        history: Default::default(),
        rules: vec![Rule {
            effect: RuleEffect::Permit,
            operator: RuleOperator::Internalize,
            subject: "packages/core".to_owned(),
        }],
    }
}

fn normalize_modules_index_bytes(content: &str) -> Vec<u8> {
    let mut value: serde_json::Value =
        serde_json::from_str(content).expect("parse modules/index.json");
    let modules = value
        .get_mut("modules")
        .and_then(serde_json::Value::as_array_mut)
        .expect("modules/index.json must contain a modules array");
    for module in modules {
        if let Some(map_pos_val) = module.get_mut("mapPosition") {
            let map_pos = map_pos_val
                .as_object_mut()
                .expect("mapPosition must be a JSON object");
            for axis in ["x", "y"] {
                let raw = map_pos
                    .get(axis)
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or_else(|| panic!("mapPosition.{axis} must be a finite f64"));
                assert!(raw.is_finite(), "mapPosition.{axis} must be finite");
                let rounded = (raw * 1e6).round() / 1e6;
                let normalized = if rounded == 0.0 { 0.0 } else { rounded };
                let number = serde_json::Number::from_f64(normalized)
                    .expect("rounded coordinate must be a finite JSON number");
                map_pos.insert(axis.to_owned(), serde_json::Value::Number(number));
            }
        }
    }
    serde_json::to_vec(&value).expect("serialize normalized modules/index.json")
}

fn compute_dataset_digests(fixture: &str, config: WorkspaceConfig) -> BTreeMap<String, String> {
    let fs = NativeFs::new(fixture_dir(fixture))
        .expect("open fixture NativeFs")
        .with_git_log(false)
        .with_config(config);
    let mut workspace = Workspace::from_source(&fs).expect("hydrate workspace from fixture");
    workspace.set_options(AnalyzeOptions {
        analyzed_at: Some(DETERMINISTIC_NOW.to_owned()),
        ..AnalyzeOptions::default()
    });
    let files = workspace
        .to_virtual_files()
        .expect("materialize virtual dataset");
    files
        .into_iter()
        .map(|(path, content)| {
            let digest = if path == "modules/index.json" {
                let normalized = normalize_modules_index_bytes(&content);
                sha256_hex(&normalized)
            } else {
                sha256_hex(content.as_bytes())
            };
            (path, digest)
        })
        .collect()
}

fn assert_matches_golden(
    label: &str,
    actual: &BTreeMap<String, String>,
    expected: &[(&str, &str)],
) {
    if std::env::var("PRINT_GOLDEN").is_ok() {
        eprintln!("=== GOLDEN {label} ({} files) ===", actual.len());
        for (path, hash) in actual {
            eprintln!("    ({path:?}, {hash:?}),");
        }
    }

    let expected_map: BTreeMap<&str, &str> = expected.iter().copied().collect();
    let actual_keys: Vec<&str> = actual.keys().map(String::as_str).collect();
    let expected_keys: Vec<&str> = expected_map.keys().copied().collect();
    assert_eq!(
        actual_keys, expected_keys,
        "{label}: emitted dataset file list drifted"
    );

    let mut mismatched = Vec::new();
    for (path, expected_hash) in &expected_map {
        let actual_hash = actual[*path].as_str();
        if actual_hash != *expected_hash {
            mismatched.push(format!(
                "  {path}: expected={expected_hash} actual={actual_hash}"
            ));
        }
    }
    assert!(
        mismatched.is_empty(),
        "{label}: {} dataset file(s) changed bytes:\n{}",
        mismatched.len(),
        mismatched.join("\n")
    );
}

const SEMANTICS_GOLDEN: &[(&str, &str)] = &[
    (
        "concepts/index.json",
        "3f13bbe8e6f1e14228df5ca3bfb14c319fc92454a7c28f6c7c90c3b575172697",
    ),
    (
        "dependencies/inventory.json",
        "5072e7880c5aae15c536dd44d4915c25de72ae0fb35cff5f321a61b00475ae55",
    ),
    (
        "internals/@s__a.json",
        "be045709f8ce7a74e5f02e8f5ba65c9e1a8be8d30884af27f70a0d5e3bd7f7be",
    ),
    (
        "internals/@s__b.json",
        "a3e54526600f4722f9c1e0756c2d3325840ccf63a75a288ab7e4fdb4901aee3a",
    ),
    (
        "internals/@s__c.json",
        "1a93df9216d992a90844393cac06d7ca106d19e16f84a3dc69a6a6364d76ceb5",
    ),
    (
        "lenses/domains.json",
        "9cae2de33b63e08540c7c2e1bb375a87a1f1cd99813419913d389827507e3259",
    ),
    (
        "lenses/file-roles.json",
        "1b8795d669494b4b7cc468df02e6931b1578beb3c1dbfe3e7dbb7c13a3bcfe4d",
    ),
    (
        "lenses/frequent-change.json",
        "c2e83c93dc6ffbc818aaf5770aa76882b574221624d97f6ec7268de0497234e7",
    ),
    (
        "lenses/import-traffic.json",
        "d76ba36ca0f75e3a8df6900073d763aa12faa45c6e5c8b81dcf85caa36bb154e",
    ),
    (
        "lenses/nesting.json",
        "ddb5e70f11aa923b6529a2f1603070818caa6ac2f30c359058af2de2031c7e20",
    ),
    (
        "lenses/package-sizes.json",
        "04b11e9b051cb0fe10e8157d9dd85a5c2ad459a41b1545b4548e5d3e07294022",
    ),
    (
        "lenses/placement.json",
        "ecd8c4ded23c43fe1cd008844f74fbdee92f3ada1f9c7d625b9594e51b5088b0",
    ),
    (
        "lenses/proximity.json",
        "1d8a4dea5a0fe38ef9304abbd719316bb143e42284e930db7fc314ed2f2afb08",
    ),
    (
        "lenses/responsibility-groups.json",
        "4d94e64b4d2a27c3944dcb1eac187a1e031555c06f928bdda7d5eaaa5fb6d3bd",
    ),
    (
        "lenses/rules.json",
        "09cc8985435d6dcf0ec00cd1cf5eb2647796c69ccebe17a9f4a2a1e8e5375a02",
    ),
    (
        "manifest.json",
        "44f8ad1e7c8351b5c89ea331d92e40f54f84ceefb223379c38cc1f7a16e2d159",
    ),
    (
        "modules/@s__a.json",
        "c7bff7326cb372cf01822acc98d2cae733d0e81f61515b871385223d53e5f332",
    ),
    (
        "modules/@s__b.json",
        "60420894c65a808a20287badd2881cf9eac976f8194b591fa8e35d8c4886a81b",
    ),
    (
        "modules/@s__c.json",
        "b7c6ed309a595f40f56cc3c8180ca968a5568344df9973815d35042bb1970ff4",
    ),
    (
        "modules/edges/@s__a.json",
        "b41cd6d1d02ed15efbaeb46a40a170e1e27fe7979bd51ac1cece0b2a6bf93009",
    ),
    (
        "modules/edges/@s__b.json",
        "30bc618ad2ea9bde024f708fa61c53362bdef3f28338612448925a791de5813d",
    ),
    (
        "modules/edges/@s__c.json",
        "6874ece8146add28b641bf6d45066c7f4ffa79a230d52ac5fc7b9f92ed709a58",
    ),
    (
        "modules/index.json",
        "1ccb8a21b26649c0cb9199814530dbbc2e1aae170eec2b451ff624bde427d866",
    ),
    (
        "packages/@s__a.json",
        "25a034080ce4a1e5e1c81aeab61d527579fdea155748d0bee6a1597cccde74a2",
    ),
    (
        "packages/@s__a.projection.json",
        "3086227d44887bb884f23e68529e5b49e76b85f19db8712a7dcf9763bfcb5bae",
    ),
    (
        "packages/@s__b.json",
        "fe8420bc48035230b8c1f648d40d93def98a9526fa943c40bf73a3f757da88b0",
    ),
    (
        "packages/@s__b.projection.json",
        "fd7913652c441fb5616a81edaa9feecb5695b4b031ac6fbd5db9040c9feac6c9",
    ),
    (
        "packages/@s__c.json",
        "bd27eb79487917060d4c14fe42c86188d298d1be5886a1bdc5467bb6a875a4e2",
    ),
    (
        "packages/@s__c.projection.json",
        "4dcdb7a034325e79a390853b2a954112483d386abfa8f836810b6344141a991e",
    ),
    (
        "projections/behavior-flow.json",
        "d14229eafe1f5ad1cfef0faef38dea083bbf480dbd2b3a76dfa7c11b90f6a5a2",
    ),
    (
        "projections/boundaries.json",
        "a252f5e58beb9328b9fdb69f9ddf8ab60844de4c82fd661cb8efc55c918b21e9",
    ),
    (
        "projections/dependency-graph.json",
        "242e2b53dcb8f23356b4a026b9e2004e99905bfe8e2fdd196da52bc7b94cfb56",
    ),
    (
        "projections/directions.json",
        "d8898b45f15b3f84808e48d44b8cf6c3852a3a0a2ce49eecfcd4feaea9773a2e",
    ),
    (
        "projections/implementation-flow.json",
        "f501480ebfe55774b9b09955d3ab1ec79e12b9b28a7539ddebdfd25397ba4429",
    ),
    (
        "projections/manifest.json",
        "21569e7f965c784d977a3fa5df059dc8b5664bf87726fe64b5ffec170c472ba1",
    ),
    (
        "projections/overview.json",
        "b023b155254bf5fc269c54197f000dd6aa2a5ec145864bacff8ff085c63e0ce5",
    ),
    (
        "projections/package-roles.json",
        "35a8f02e1bd19879e7e67b1864dc4120bb3e0e682b94b853c9063eb05d54f78d",
    ),
    (
        "projections/patterns.json",
        "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945",
    ),
    (
        "workspace.json",
        "7df1f95ece5c2169539209869010a48a3bd9e7e6a7b1a74dc4ecafac0eb8bbf3",
    ),
];

const LOCALITY_GOLDEN: &[(&str, &str)] = &[
    (
        "concepts/index.json",
        "c7aeef09b0ca8c04d34ccdfb1eadb3aa7a5baeff77ddfd7e74f4d36dd6e6d0b4",
    ),
    (
        "dependencies/inventory.json",
        "ee17fd67946267484bd4a5eca6b8fbc58c77b00181ca762c3a6689d92cd6fb47",
    ),
    (
        "internals/@l__app.json",
        "eec1029675cb40c753cd1cd236a1ebc0e1a638b633d570302cc797cdc505b6a0",
    ),
    (
        "internals/@l__core.json",
        "c5b633184f62c9364bb183f10645e6b4df860bbb8747f8f28a92f3ab2fff1f78",
    ),
    (
        "internals/@l__plug-a.json",
        "b489f8def91f1500c2b45cd4f565a53498ab7aace9f823335d747011a4237868",
    ),
    (
        "internals/@l__plug-b.json",
        "4947055580ceabcf69fec7992251e2d85643e9734da485aa32fff7d387ebcbba",
    ),
    (
        "internals/@l__store.json",
        "b33ee5dffcfbbfd6cbf776f0a7ebd597b3515ab62efc3dcdafc0237c84f61a48",
    ),
    (
        "lenses/domains.json",
        "f1a6655fbe9fae5c9ec10556ea1beb5217ccae770b856c623420f86b07097c48",
    ),
    (
        "lenses/file-roles.json",
        "41ce3268480b05d1950f09f41f87d71c0ce41b5dcfbe3dab62fd9d32995dc38f",
    ),
    (
        "lenses/frequent-change.json",
        "0da128c4dd7cdd1440c8f82c9c1637e118e26159f7605608d23b0a7a9a21fdc7",
    ),
    (
        "lenses/import-traffic.json",
        "f3403c2b33d09fce4d09076426402e8cc6a825efd3ec4d410787e0495a5a85cf",
    ),
    (
        "lenses/nesting.json",
        "4dd3e8ed8a1ebe4896743f2a93fdc9eb31bd99453be3082916d1747fb5f665a7",
    ),
    (
        "lenses/package-sizes.json",
        "40505c82943046781a42c48d96103835472adf6feedde49c414b18bb2b4464b9",
    ),
    (
        "lenses/placement.json",
        "5546f79059a6b41e0c58096c529b962a02b3e350e3d244df245f778aaf8b4ff6",
    ),
    (
        "lenses/proximity.json",
        "abfb15318b554392bcffe142d102e833e384c31da23ff0f4efa77127d291dc9e",
    ),
    (
        "lenses/responsibility-groups.json",
        "c799e2479b51e2ab1165cfe842cd426f03cec5eed10b8567e2b98b247401cea1",
    ),
    (
        "lenses/rules.json",
        "1f5a3fd294ebee1aadfcf440b145db3139152e004158ec5fce1877cd79a48c9a",
    ),
    (
        "manifest.json",
        "66ae93853c89ce5ebf2687cbf97ec0922e2c77e15998f2b3e5e664d896da6481",
    ),
    (
        "modules/@l__app.json",
        "e71d30b52db7de9f56c87eff20cf310d0fab6568a35b0d76140f6a701f21c442",
    ),
    (
        "modules/@l__core.json",
        "478ccad4de0b3b4f9e6fe5c7d772ef2477c01ccf9978ec6c6577ce94c25ac24f",
    ),
    (
        "modules/@l__plug-a.json",
        "f35eb939895ecc0cd18709c1b2c8f44cd8f61fb8ea7debbc743640e2019c472f",
    ),
    (
        "modules/@l__plug-b.json",
        "a9355bf90a8ac24945679d08258b24ca8727caf332d4a201a9f9ffc0982a0030",
    ),
    (
        "modules/@l__store.json",
        "519e6f0a65e815962d5d6dfe647cc4551161cea03ced7fb55ce3f4093924bd30",
    ),
    (
        "modules/edges/@l__app.json",
        "aa5efc98e7eed3e924c06751eec9c2d0a46335b4361f3481d0bf20266dde54ec",
    ),
    (
        "modules/edges/@l__core.json",
        "695d544a88b31f1a83cf9d69d5dea8c121da6a685da902098eed6de709a674fa",
    ),
    (
        "modules/edges/@l__plug-a.json",
        "f2ade41c193b1f670ad7122361ccb7c7fb3a360891bbf2c39d629cbae4f1ab2a",
    ),
    (
        "modules/edges/@l__plug-b.json",
        "7c3f61ae8032e9d871758257d20272c1d6cb4cc1d45aa10d13060ea03cf82e6e",
    ),
    (
        "modules/edges/@l__store.json",
        "59434c090cf7e3049e27e82cd29792c521cb34aa1ac8a91302eb5060722875b8",
    ),
    (
        "modules/index.json",
        "6f32e60ca03669149b3171da44b870ea448af7fcd0c7646429a8de7e1e0057bd",
    ),
    (
        "packages/@l__app.json",
        "9061f78ef6f51385af3817ffbab4b8d113441b9d97dda59db93ff86b6d5e7072",
    ),
    (
        "packages/@l__app.projection.json",
        "ea0902cbe8e60cc827008f4d0a7234c39afc672ce96ac6ffce6e10590e062bea",
    ),
    (
        "packages/@l__core.json",
        "2ddc9c5314dcbf203b2af6f74ca31f1e49522fad18ae0077f2991d29b711be23",
    ),
    (
        "packages/@l__core.projection.json",
        "cddc066747a69bdf9c1be4ee03c4e5751e5aaac3c55c9c641f60bf0f486d27ec",
    ),
    (
        "packages/@l__plug-a.json",
        "db6078ea657c9d96c45c6f00724139eb7778a386c586ead529d34f0165673383",
    ),
    (
        "packages/@l__plug-a.projection.json",
        "833f9cbdde43cb4219343b64478ff8f495fef4cc53cd5ce5ccb4d90cb8581dee",
    ),
    (
        "packages/@l__plug-b.json",
        "8035754ea354bd5a36a30f705e9adbca83ed27af924cfdcb54facb62f0c2b504",
    ),
    (
        "packages/@l__plug-b.projection.json",
        "28108bd9324d336e62205bd586692b5683d40987f4dbb7b29d2b521fe7ee0c5c",
    ),
    (
        "packages/@l__store.json",
        "0f2d099b70b8590d4e66d2a5a7e3e632507929da143d33fbc6e3b682ad49e4eb",
    ),
    (
        "packages/@l__store.projection.json",
        "7bc1e43e278134e5e2be74d28270d136aa18219b5abf9bef99c08934ca1c6f23",
    ),
    (
        "projections/behavior-flow.json",
        "e7f4bd12801fe4b23d063e08f6d3df76b25caff22466c1d676f0b5e51ea53f66",
    ),
    (
        "projections/boundaries.json",
        "474593df49083de37bfca960f7e95e911b789d8a210e54f296afa776bba39b5f",
    ),
    (
        "projections/dependency-graph.json",
        "d3f9b2726bfb5a5f20d14eeeacccd92f282b03e8f83c7b073c55f36de0371427",
    ),
    (
        "projections/directions.json",
        "1b7843aaa76d4e797b5e5ae824d52436c033ce4c41f6ccdb2a643eb42b8b0cbb",
    ),
    (
        "projections/implementation-flow.json",
        "3ae9279e89b051c5807f582b3a3078d65e1089956b8eafb917040f934b509a83",
    ),
    (
        "projections/manifest.json",
        "21569e7f965c784d977a3fa5df059dc8b5664bf87726fe64b5ffec170c472ba1",
    ),
    (
        "projections/overview.json",
        "aa2a61f574338f83ad159f6efc6da3fcbc3c35181f6db5dbd29ceb5c3b26b228",
    ),
    (
        "projections/package-roles.json",
        "98a041747107b11cfc08ab38cc9631f9c2b9d0119c73aa892034428631160bbc",
    ),
    (
        "projections/patterns.json",
        "6b7a0ea78081775fd403aa5b6e9edda5181aaa7815d2306adcb79ae83bdc1f20",
    ),
    (
        "workspace.json",
        "951b31335c0b35d952b1eaf44dcfc3900ca6e46dfb7d97f6f5522c53cb10dfab",
    ),
];

#[test]
fn semantics_fixture_dataset_matches_golden_digests() {
    let actual = compute_dataset_digests("semantics", semantics_config());
    assert_matches_golden("semantics", &actual, SEMANTICS_GOLDEN);
}

#[test]
fn locality_fixture_dataset_matches_golden_digests() {
    let actual = compute_dataset_digests("locality", locality_config());
    assert_matches_golden("locality", &actual, LOCALITY_GOLDEN);
}
