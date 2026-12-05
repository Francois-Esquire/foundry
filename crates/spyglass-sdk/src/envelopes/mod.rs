mod layout;
mod lenses;
mod manifest;
mod modules;
mod places;

pub use layout::*;
pub use lenses::*;
pub use manifest::*;
pub use modules::*;
pub(crate) use places::{posix_basename, to_json};

use std::borrow::Cow;
use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use spyglass_core::config::{AnalysisPolicy, WorkspaceConfig};
use spyglass_core::dependencies::DependencyInventory;
use spyglass_core::evolution::churn::WorkspaceModuleGraph;
use spyglass_core::internals::pipeline::PackageInternals;
use spyglass_core::workspace::concepts::ConceptsIndex;
use spyglass_core::workspace::ingest::WorkspaceReport;
use spyglass_core::workspace::projections::WorkspaceProjections;

use crate::SdkError;
use crate::discovery::DiscoveredPackage;
use crate::surface_envelope::SurfaceReportV35;
use crate::vfs::{DatasetSink, encode_package_file};

#[derive(Clone, Copy)]
pub(crate) enum VirtualPath<'a> {
    Static(&'static str),
    Dynamic(&'a str),
    Encoded {
        prefix: &'static str,
        id: &'a str,
        suffix: &'static str,
    },
}

fn matches_encoded(id: &str, mut encoded: &str) -> bool {
    let mut first = true;
    for part in id.split('/') {
        if !first {
            let Some(rest) = encoded.strip_prefix("__") else {
                return false;
            };
            encoded = rest;
        }
        first = false;
        let Some(rest) = encoded.strip_prefix(part) else {
            return false;
        };
        encoded = rest;
    }
    encoded.is_empty()
}

impl<'a> VirtualPath<'a> {
    pub(crate) fn matches(self, candidate: &str) -> bool {
        match self {
            Self::Static(path) => path == candidate,
            Self::Dynamic(path) => path == candidate,
            Self::Encoded { prefix, id, suffix } => candidate
                .strip_prefix(prefix)
                .and_then(|rest| rest.strip_suffix(suffix))
                .is_some_and(|mid| matches_encoded(id, mid)),
        }
    }

    pub(crate) fn to_cow(self) -> Cow<'a, str> {
        match self {
            Self::Static(path) => Cow::Borrowed(path),
            Self::Dynamic(path) => Cow::Borrowed(path),
            Self::Encoded { prefix, id, suffix } => {
                Cow::Owned(format!("{prefix}{}{suffix}", encode_package_file(id)))
            }
        }
    }
}

#[derive(Clone, Copy)]
pub(crate) enum EnvelopeDoc<'a> {
    Manifest(&'a DatasetManifestV5),
    DependencyInventory(&'a DependencyInventory),
    ModuleIndex(&'a SemanticsModuleIndexV5),
    ModuleShard(&'a SemanticsModuleShardV5),
    ModuleEdgeShard(&'a SemanticsModuleEdgeShardV5),
    Lens(LensRef<'a>),
}

impl EnvelopeDoc<'_> {
    pub(crate) fn to_json(self) -> Result<String, SdkError> {
        match self {
            Self::Manifest(v) => to_json(v),
            Self::DependencyInventory(v) => to_json(v),
            Self::ModuleIndex(v) => to_json(v),
            Self::ModuleShard(v) => to_json(v),
            Self::ModuleEdgeShard(v) => to_json(v),
            Self::Lens(v) => v.to_json(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatasetEnvelopesV5 {
    pub manifest: DatasetManifestV5,
    pub module_index: SemanticsModuleIndexV5,
    pub module_shards: Vec<SemanticsModuleShardV5>,
    pub module_edge_shards: Vec<SemanticsModuleEdgeShardV5>,
    pub lenses: LensEnvelopes,
    pub dependency_inventory: DependencyInventory,
}

impl DatasetEnvelopesV5 {
    pub(crate) fn for_each_virtual_file<'a, E>(
        &'a self,
        f: &mut impl FnMut(VirtualPath<'a>, EnvelopeDoc<'a>) -> Result<(), E>,
    ) -> Result<(), E> {
        f(
            VirtualPath::Static("manifest.json"),
            EnvelopeDoc::Manifest(&self.manifest),
        )?;
        let inventory_path = self
            .manifest
            .files
            .dependency_inventory
            .as_deref()
            .unwrap_or(DEPENDENCY_INVENTORY_FILE);
        f(
            VirtualPath::Dynamic(inventory_path),
            EnvelopeDoc::DependencyInventory(&self.dependency_inventory),
        )?;
        f(
            VirtualPath::Static("modules/index.json"),
            EnvelopeDoc::ModuleIndex(&self.module_index),
        )?;
        for shard in &self.module_shards {
            f(
                VirtualPath::Encoded {
                    prefix: "modules/",
                    id: &shard.package,
                    suffix: ".json",
                },
                EnvelopeDoc::ModuleShard(shard),
            )?;
        }
        for shard in &self.module_edge_shards {
            f(
                VirtualPath::Encoded {
                    prefix: "modules/edges/",
                    id: &shard.package,
                    suffix: ".json",
                },
                EnvelopeDoc::ModuleEdgeShard(shard),
            )?;
        }
        for (id, lens) in self.lenses.entries() {
            f(
                VirtualPath::Encoded {
                    prefix: "lenses/",
                    id,
                    suffix: ".json",
                },
                EnvelopeDoc::Lens(lens),
            )?;
        }
        Ok(())
    }

    pub fn write_to_sink(&self, sink: &mut dyn DatasetSink) -> Result<(), SdkError> {
        self.for_each_virtual_file(&mut |path, doc| {
            let owned = path.to_cow();
            sink.write_file(owned.as_ref(), &doc.to_json()?)
        })
    }

    pub fn insert_into_virtual_files(
        &self,
        files: &mut BTreeMap<String, String>,
    ) -> Result<(), SdkError> {
        struct MapSink<'a>(&'a mut BTreeMap<String, String>);
        impl DatasetSink for MapSink<'_> {
            fn write_file(&mut self, rel_path: &str, content: &str) -> Result<(), SdkError> {
                self.0.insert(rel_path.to_owned(), content.to_owned());
                Ok(())
            }
        }
        self.write_to_sink(&mut MapSink(files))
    }
}

pub struct DatasetEnvelopesInputV5<'a> {
    pub root: &'a str,
    pub packages: &'a [DiscoveredPackage],
    pub config: &'a WorkspaceConfig,
    pub policy: &'a AnalysisPolicy,
    pub surfaces: &'a BTreeMap<String, SurfaceReportV35>,
    pub internals: &'a BTreeMap<String, PackageInternals>,
    pub workspace_report: &'a WorkspaceReport,
    pub projections: &'a WorkspaceProjections,
    pub concepts_index: &'a ConceptsIndex,
    pub module_graph: &'a WorkspaceModuleGraph,
    pub dependency_inventory: DependencyInventory,
}

#[must_use]
pub fn build_dataset_envelopes_v5(
    input: DatasetEnvelopesInputV5<'_>,
    options: &DatasetManifestOptions,
) -> DatasetEnvelopesV5 {
    let module_records = build_module_records_v5(input.workspace_report, input.surfaces);
    let module_shards = build_module_shards_v5(&module_records);
    let module_edge_shards = build_module_edge_shards_v5(input.surfaces, input.workspace_report);
    let module_index = build_module_index_v5(&module_shards, &module_edge_shards);

    let lenses = build_lens_envelopes(&LensEnvelopesInput {
        packages: input.packages,
        surfaces: input.surfaces,
        internals: input.internals,
        workspace: input.workspace_report,
        projections: input.projections,
        module_index: &module_index,
        edge_shards: &module_edge_shards,
        config: input.config,
        policy: input.policy,
    });

    let mut manifest_options = options.clone();
    if manifest_options.dependency_inventory_file.is_none() {
        manifest_options.dependency_inventory_file = Some(DEPENDENCY_INVENTORY_FILE.to_owned());
    }

    let manifest = build_dataset_manifest_v5(
        &DatasetManifestInputV5 {
            root: input.root,
            packages: input.packages,
            surfaces: input.surfaces,
            internals: input.internals,
            workspace: input.workspace_report,
            projections: input.projections,
            concepts_index: input.concepts_index,
            module_shards: &module_shards,
            module_edge_shards: &module_edge_shards,
        },
        &manifest_options,
    );

    DatasetEnvelopesV5 {
        manifest,
        module_index,
        module_shards,
        module_edge_shards,
        lenses,
        dependency_inventory: input.dependency_inventory,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::{AnalyzeOptions, SpyglassSdk};
    use crate::vfs::MemoryFs;
    use spyglass_core::config::domains::DomainDeclaration;
    use spyglass_core::config::rules::{Rule, RuleEffect, RuleOperator};

    #[test]
    fn emits_exact_ts_v5_manifest_module_shards_and_all_ten_lens_envelopes() {
        let config = WorkspaceConfig {
            domains: vec![DomainDeclaration {
                name: "commerce".to_owned(),
                facets: vec!["packages/core".to_owned(), "packages/app".to_owned()],
                domains: vec![],
                reason: Some("core commerce domain".to_owned()),
                weight: None,
            }],
            exclude: vec![],
            history: Default::default(),
            rules: vec![
                Rule {
                    effect: RuleEffect::Require,
                    operator: RuleOperator::Internalize,
                    subject: "packages/core/src/index.ts#unusedHelper".to_owned(),
                },
                Rule {
                    effect: RuleEffect::Permit,
                    operator: RuleOperator::Internalize,
                    subject: "packages/missing/src/nope.ts".to_owned(),
                },
            ],
        };

        let fs = MemoryFs::new("/virtual-repo")
            .with_config(config)
            .with_file(
                "package.json",
                r#"{"name":"virtual-monorepo","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","strict":false}}"#,
            )
            .with_file(
                "packages/core/package.json",
                r#"{"name":"@acme/core","private":true,"exports":{".":"./src/index.ts"}}"#,
            )
            .with_file(
                "packages/core/src/order.ts",
                "export interface Order { id: string; }\nexport function formatOrder(o: Order): string { return o.id; }\n",
            )
            .with_file(
                "packages/core/src/index.ts",
                "export type { Order } from './order';\nexport { formatOrder } from './order';\nexport function unusedHelper(): number { return 1; }\n",
            )
            .with_file(
                "packages/app/package.json",
                r#"{"name":"@acme/app","private":true,"exports":{".":"./src/index.ts"}}"#,
            )
            .with_file(
                "packages/app/src/index.ts",
                "import { formatOrder, type Order } from '@acme/core';\nexport function run(o: Order): string { return formatOrder(o); }\n",
            );

        let model = SpyglassSdk::new()
            .analyze(&fs, &AnalyzeOptions::default())
            .expect("analyze virtual workspace");

        let envelopes = &model.envelopes;

        let manifest_val = serde_json::to_value(&envelopes.manifest).expect("manifest json");
        assert_eq!(manifest_val["schemaVersion"], 5);
        assert_eq!(manifest_val["coverage"], "complete");
        assert_eq!(manifest_val["workspace"]["root"], "virtual-repo");
        assert_eq!(manifest_val["versions"]["packageSchema"], 35);
        assert_eq!(manifest_val["versions"]["packagePolicy"], 27);
        assert_eq!(manifest_val["versions"]["workspaceSchema"], 7);
        assert_eq!(manifest_val["versions"]["workspaceIntelligencePolicy"], 2);
        assert_eq!(manifest_val["versions"]["projectionSchema"], 1);
        assert_eq!(
            manifest_val["lenses"]["responsibility-groups"]["schemaVersion"],
            2
        );
        assert_eq!(
            manifest_val["lenses"]["domains"]["file"],
            "lenses/domains.json"
        );
        assert_eq!(manifest_val["files"]["manifest"], "manifest.json");
        assert_eq!(
            manifest_val["files"]["dependencyInventory"],
            "dependencies/inventory.json"
        );
        assert!(manifest_val["files"].get("visualization").is_none());

        let mod_index_val =
            serde_json::to_value(&envelopes.module_index).expect("module index json");
        assert_eq!(mod_index_val["schemaVersion"], 5);
        assert_eq!(mod_index_val["coverage"]["moduleEdges"], "sharded");
        assert!(!envelopes.module_shards.is_empty());
        assert!(!envelopes.module_edge_shards.is_empty());

        let core_shard = envelopes
            .module_shards
            .iter()
            .find(|s| s.package == "@acme/core")
            .expect("@acme/core module shard");
        let core_index = core_shard
            .modules
            .iter()
            .find(|m| m.id == "packages/core/src/index.ts")
            .expect("core index module");
        assert!(core_index.gravity.is_some());
        assert!(core_index.role.is_some());
        assert!(
            !core_index
                .cautions
                .iter()
                .any(|c| c == "gravity-unobserved")
        );
        assert_eq!(
            core_index.dependencies.incoming,
            vec!["packages/app/src/index.ts".to_owned()]
        );

        let app_edge_shard = envelopes
            .module_edge_shards
            .iter()
            .find(|s| s.package == "@acme/app")
            .expect("@acme/app edge shard");
        let cross_edge = app_edge_shard
            .edges
            .iter()
            .find(|e| {
                e.source == "packages/app/src/index.ts" && e.target == "packages/core/src/index.ts"
            })
            .expect("cross-package edge targeting barrel index.ts");
        assert_eq!(cross_edge.scope, SemanticsModuleEdgeScope::CrossPackage);
        assert_eq!(cross_edge.type_only, Some(false));

        let pkg_sizes_val = serde_json::to_value(&envelopes.lenses.package_sizes).unwrap();
        assert!(pkg_sizes_val.get("schemaVersion").is_none());
        assert!(pkg_sizes_val["packages"][0]["modules"]["byKind"].is_object());
        assert!(pkg_sizes_val["packages"][0]["modules"]["total"].is_number());

        let traffic_val = serde_json::to_value(&envelopes.lenses.import_traffic).unwrap();
        assert!(traffic_val.get("schemaVersion").is_none());
        assert_eq!(traffic_val["pairs"][0]["from"], "@acme/app");
        assert_eq!(traffic_val["pairs"][0]["to"], "@acme/core");

        let rules_val = serde_json::to_value(&envelopes.lenses.rules).unwrap();
        assert_eq!(rules_val["unmatched"], serde_json::json!([1]));
        assert_eq!(rules_val["violations"].as_array().unwrap().len(), 1);

        let domains_val = serde_json::to_value(&envelopes.lenses.domains).unwrap();
        assert_eq!(domains_val["domains"][0]["name"], "commerce");
        assert!(domains_val["domains"][0].get("weight").is_none());

        let placement_val = serde_json::to_value(&envelopes.lenses.placement).unwrap();
        assert_eq!(placement_val["policy"]["dominantShare"], 0.6);

        let resp_groups_val =
            serde_json::to_value(&envelopes.lenses.responsibility_groups).unwrap();
        assert!(resp_groups_val["packages"].is_array());
        assert!(resp_groups_val["missing"].is_array());

        let mut vfiles = BTreeMap::new();
        envelopes
            .insert_into_virtual_files(&mut vfiles)
            .expect("insert virtual files");
        assert!(vfiles.contains_key("manifest.json"));
        assert!(vfiles.contains_key("dependencies/inventory.json"));
        assert!(vfiles.contains_key("modules/index.json"));
        assert!(vfiles.contains_key("modules/@acme__core.json"));
        assert!(vfiles.contains_key("lenses/rules.json"));
    }

    #[test]
    fn nameless_workspace_omits_workspace_name_and_edges_source_internal_edges() {
        let fs = MemoryFs::new("/unnamed-repo")
            .with_file(
                "package.json",
                r#"{"private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "tsconfig.json",
                r#"{"compilerOptions":{"module":"ESNext","moduleResolution":"Bundler","target":"ES2022","strict":false}}"#,
            )
            .with_file(
                "packages/core/package.json",
                r#"{"name":"@acme/core","private":true,"exports":{".":"./src/index.ts"}}"#,
            )
            .with_file(
                "packages/core/src/helper.ts",
                "export const helper = (): number => 1;\n",
            )
            .with_file(
                "packages/core/src/index.ts",
                "export { helper } from './helper';\n",
            );

        let model = SpyglassSdk::new()
            .analyze(&fs, &AnalyzeOptions::default())
            .expect("analyze unnamed workspace");

        let manifest_val = serde_json::to_value(&model.envelopes.manifest).unwrap();
        assert!(manifest_val["workspace"].get("name").is_none());
        assert_eq!(manifest_val["workspace"]["root"], "unnamed-repo");

        let core_edges = model
            .envelopes
            .module_edge_shards
            .iter()
            .find(|s| s.package == "@acme/core")
            .expect("@acme/core edge shard");
        assert!(core_edges.edges.iter().any(|e| {
            e.scope == SemanticsModuleEdgeScope::IntraPackage
                && e.source == "packages/core/src/index.ts"
                && e.target == "packages/core/src/helper.ts"
        }));
    }

    #[test]
    fn shard_map_positions_use_locale_compare_for_mixed_case_ids() {
        let make_mod = |id: &str| SemanticsModuleRecordV5 {
            cautions: Vec::new(),
            concepts: SemanticsModuleConceptsV5::default(),
            dependencies: SemanticsModuleDependenciesV5::default(),
            evolution: None,
            file_kind: None,
            graph: None,
            gravity: None,
            id: id.to_owned(),
            package: "@acme/core".to_owned(),
            path: id.to_owned(),
            role: None,
        };
        let modules_a = vec![
            make_mod("packages/core/src/Zebra.ts"),
            make_mod("packages/core/src/alpha.ts"),
        ];
        let modules_b = vec![
            make_mod("packages/core/src/alpha.ts"),
            make_mod("packages/core/src/Zebra.ts"),
        ];
        let pos_a = modules::compute_shard_map_positions(&modules_a, &[]);
        let pos_b = modules::compute_shard_map_positions(&modules_b, &[]);
        assert_eq!(pos_a, pos_b);
        assert!(pos_a["packages/core/src/alpha.ts"].x.is_finite());
        assert!(pos_a["packages/core/src/Zebra.ts"].y.is_finite());
    }

    #[test]
    fn custom_dependency_inventory_path_matches_written_file() {
        let fs = MemoryFs::new("/virtual-repo")
            .with_file(
                "package.json",
                r#"{"name":"virtual-monorepo","private":true,"workspaces":["packages/*"]}"#,
            )
            .with_file(
                "packages/core/package.json",
                r#"{"name":"@acme/core","private":true,"exports":{".":"./src/index.ts"}}"#,
            )
            .with_file("packages/core/src/index.ts", "export const x = 1;\n");
        let mut model = SpyglassSdk::new()
            .analyze(&fs, &AnalyzeOptions::default())
            .expect("analyze");
        model.envelopes.manifest.files.dependency_inventory =
            Some("custom/inventory.json".to_owned());
        let mut files = BTreeMap::new();
        model
            .envelopes
            .insert_into_virtual_files(&mut files)
            .expect("emit virtual files");
        assert!(files.contains_key("custom/inventory.json"));
        assert!(!files.contains_key(DEPENDENCY_INVENTORY_FILE));
    }
}
