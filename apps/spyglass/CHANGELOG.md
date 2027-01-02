# Changelog

## [0.0.5](https://github.com/Francois-Esquire/foundry/compare/spyglass-v0.0.4...spyglass-v0.0.5) (2027-01-02)


### ⚠ BREAKING CHANGES

* **events,marbles:** extract shared events and move host state to JSON ([#371](https://github.com/Francois-Esquire/foundry/issues/371))
* **marbles:** centralize configurable paths, rename rootDir to marblesDir, and separate top-level workspaces ([#365](https://github.com/Francois-Esquire/foundry/issues/365))
* **marbles,queue:** `@foundry/queue` no longer writes a new run for a retry. `listRuns({ jobId })` returns one run whose `attempt` counts its attempts, and a retried attempt's failure is only in the `run.failed` or `run.interrupted` event.
* **marbles:** simplify the authoring API to one way per concept ([#343](https://github.com/Francois-Esquire/foundry/issues/343))
* **marbles,models,agents,workflows:** 

### Features

* **agents:** unify authorization checkpoint, ApprovalHook, and AI SDK v7 toolApproval ([#274](https://github.com/Francois-Esquire/foundry/issues/274)) ([ce93546](https://github.com/Francois-Esquire/foundry/commit/ce935461ea61f08a7ef817d64ac176abc7fba635))
* **control-plane:** retire CLI AI SDK shims and migrate Claude Code directly onto Agent SDK ([#277](https://github.com/Francois-Esquire/foundry/issues/277)) ([0249d0c](https://github.com/Francois-Esquire/foundry/commit/0249d0c15a65a8026ad00034688f3e9b02d77f03))
* **core,models,agents:** add control-plane contracts, TextGenerator, and denied tool_result translation ([#273](https://github.com/Francois-Esquire/foundry/issues/273)) ([aa366c0](https://github.com/Francois-Esquire/foundry/commit/aa366c0f23c109f7d38fa12affb817e5dc4e0aca))
* **events,marbles:** extract shared events and move host state to JSON ([#371](https://github.com/Francois-Esquire/foundry/issues/371)) ([5660b4e](https://github.com/Francois-Esquire/foundry/commit/5660b4ef905b08220e8cc07554d1bbedc5485cfb))
* **harness:** extract JsonRpcPeer, open harness descriptors, guest env guard, and turn driver contract suite ([#271](https://github.com/Francois-Esquire/foundry/issues/271)) ([c07460c](https://github.com/Francois-Esquire/foundry/commit/c07460c83ed2d4cb7e8947021c96cd8ebf1f60e3))
* **marbles,queue:** add run retry, stable run ids, and the Node SDK entry ([#344](https://github.com/Francois-Esquire/foundry/issues/344)) ([f1fb77e](https://github.com/Francois-Esquire/foundry/commit/f1fb77e85bfc18dabfd00686872772d61cf8aa00))
* **marbles:** add declarative workflow pipeline, input inference, and throwOnError ([#302](https://github.com/Francois-Esquire/foundry/issues/302)) ([5bf5b83](https://github.com/Francois-Esquire/foundry/commit/5bf5b83ed2d224ab9efa88bf9169fc5d98c53f6b))
* **marbles:** add direct schema output, skills arrays, smart extend, and JSON SessionRef ([#299](https://github.com/Francois-Esquire/foundry/issues/299)) ([8cdb09d](https://github.com/Francois-Esquire/foundry/commit/8cdb09d06ec0b00bdd019ff2b0ab89bbb5ea76e2))
* **marbles:** add top-level git and worktree resources with async dispose ([#300](https://github.com/Francois-Esquire/foundry/issues/300)) ([70e2296](https://github.com/Francois-Esquire/foundry/commit/70e229664164765e0416a459c334c9b3dab9066b))
* **marbles:** flatten workspace access and add path-based read/write helpers ([#301](https://github.com/Francois-Esquire/foundry/issues/301)) ([d50f412](https://github.com/Francois-Esquire/foundry/commit/d50f4128cbbba693ae33261e53475f0b2ba28bb7))
* **website,docs:** overhaul OG art, SEO, AEO, and migrate docs to docs.foundry.sh ([#367](https://github.com/Francois-Esquire/foundry/issues/367)) ([07f97ac](https://github.com/Francois-Esquire/foundry/commit/07f97acf2451d2a98abca4fe54cca74236a85845))
* **website:** introduce the Ranch and redraw Foundry in ink on paper ([#285](https://github.com/Francois-Esquire/foundry/issues/285)) ([1801aab](https://github.com/Francois-Esquire/foundry/commit/1801aabe96bfb7be259c31771f10b82ed58ed233))


### Bug Fixes

* **authorization,agents,models,usage:** harden permissions, preflight, streams, and token handling ([#313](https://github.com/Francois-Esquire/foundry/issues/313)) ([63762ae](https://github.com/Francois-Esquire/foundry/commit/63762aed741945a88b7d73622e6e5799705ca558))
* **core,lib,prompts:** harden primitives, file locks, sqlite writeTransaction, and prompt refs ([#315](https://github.com/Francois-Esquire/foundry/issues/315)) ([eb86361](https://github.com/Francois-Esquire/foundry/commit/eb86361fc994a4c5d922e46a45ed908bf964f024))
* **deps:** relax consumer peers and omit adapter SDK copies ([#253](https://github.com/Francois-Esquire/foundry/issues/253)) ([948039f](https://github.com/Francois-Esquire/foundry/commit/948039f75d35ef53b72c8bb85fe577441d24f42d))
* eliminate flaky CI tests and remove one-time migration script ([#339](https://github.com/Francois-Esquire/foundry/issues/339)) ([57d801b](https://github.com/Francois-Esquire/foundry/commit/57d801b494a15fedae6b9625c1cbdefe94fc9d95))
* **lib,models,marbles:** harden process-group teardown and unify sandbox process-injection env blocklist ([#287](https://github.com/Francois-Esquire/foundry/issues/287)) ([0426e69](https://github.com/Francois-Esquire/foundry/commit/0426e69d521e0362512347a1f4c0740fc39b8823))
* **marbles,sandbox:** respect .gitignore in source watcher and copy-on-write staging ([#303](https://github.com/Francois-Esquire/foundry/issues/303)) ([0e40b3f](https://github.com/Francois-Esquire/foundry/commit/0e40b3fb409dd0e473fa504079590888740687cf))


### Performance Improvements

* **spyglass:** speed up Spyglass tests, WASM dev builds, and CI caching ([#247](https://github.com/Francois-Esquire/foundry/issues/247)) ([024ec9e](https://github.com/Francois-Esquire/foundry/commit/024ec9ef2083b4ac7cd4b21a509ba25f99142330))


### Code Refactoring

* **marbles,models,agents,workflows:** adopt host-owned telemetry and SessionStream.ending ([#338](https://github.com/Francois-Esquire/foundry/issues/338)) ([563f992](https://github.com/Francois-Esquire/foundry/commit/563f992c5f1f634a1437b5f4a0a0c4c852803a84))
* **marbles:** centralize configurable paths, rename rootDir to marblesDir, and separate top-level workspaces ([#365](https://github.com/Francois-Esquire/foundry/issues/365)) ([aa6cd01](https://github.com/Francois-Esquire/foundry/commit/aa6cd017b435007b4261d7694712e031b08716bc))
* **marbles:** simplify the authoring API to one way per concept ([#343](https://github.com/Francois-Esquire/foundry/issues/343)) ([b3b1717](https://github.com/Francois-Esquire/foundry/commit/b3b17177f69a1a79f3d0dc7c65f3a452117b9551))

## [0.0.4](https://github.com/Francois-Esquire/foundry/compare/spyglass-v0.0.3...spyglass-v0.0.4) (2026-12-05)


### ⚠ BREAKING CHANGES

* portable authoring, cloud store seams, and stateless execution primitives ([#156](https://github.com/Francois-Esquire/foundry/issues/156))
* **agents:** remove unused subsystems ahead of the harness rewrite ([#154](https://github.com/Francois-Esquire/foundry/issues/154))
* **marbles:** stateProviders is no longer exported from @foundry.sh/marbles/lib; call DatabaseProviderStore.forState(state).
* **marbles:** stateProviders is no longer exported from @foundry.sh/marbles/lib; call DatabaseProviderStore.forState(state).
* **marbles:** ProviderConfigurationOptions.state is replaced by `store`; the configuration is read by `read()` or `refresh()`, which a starting engine runs, not at construction. CONFIGURATION_PARTIAL is gone, since no write can land in part.
* **marbles:** ProviderConfigurationOptions.state is replaced by `store`; the configuration is read by `read()` or `refresh()`, which a starting engine runs, not at construction. CONFIGURATION_PARTIAL is gone, since no write can land in part.

### Features

* **agents:** cloud-native runtime readiness for @foundry/agents (Track C5) ([#181](https://github.com/Francois-Esquire/foundry/issues/181)) ([29929ea](https://github.com/Francois-Esquire/foundry/commit/29929ea9138cba0b1e5816c871b8984cd9f5075b))
* **artifacts:** stage blob bytes before the store transaction ([#82](https://github.com/Francois-Esquire/foundry/issues/82)) ([26be7aa](https://github.com/Francois-Esquire/foundry/commit/26be7aadabe54954fc062ce0c17b08f9d8791758))
* **authorization:** add unified authorization control plane package ([#155](https://github.com/Francois-Esquire/foundry/issues/155)) ([52dcf21](https://github.com/Francois-Esquire/foundry/commit/52dcf21040ce554918ef0a69b45839f5d80fdb89))
* **authorization:** migrate callers to @foundry/authorization and retire legacy module ([#163](https://github.com/Francois-Esquire/foundry/issues/163)) ([ce867c4](https://github.com/Francois-Esquire/foundry/commit/ce867c4ca8c75996dead56a351e9ea85391ef702))
* **marbles,agents,models:** native activity lifecycle, typed fields, stop state, and recovery ([#221](https://github.com/Francois-Esquire/foundry/issues/221)) ([a0ea047](https://github.com/Francois-Esquire/foundry/commit/a0ea047f6ff2834d3d7ba7af849caed0750ea002))
* **marbles:** host every workspace in one engine generation and switch generations on change ([#98](https://github.com/Francois-Esquire/foundry/issues/98)) ([b90c18d](https://github.com/Francois-Esquire/foundry/commit/b90c18d5abe8623c8b74ec44a3f056c56198ea26))
* **marbles:** keep all remaining state in the Marbles database and derive every path from the Foundry home ([#95](https://github.com/Francois-Esquire/foundry/issues/95)) ([308794a](https://github.com/Francois-Esquire/foundry/commit/308794ab382536a3c0a8b9e2c827552230f16fa9))
* **marbles:** observe every source over one change log ([#99](https://github.com/Francois-Esquire/foundry/issues/99)) ([6aa0360](https://github.com/Francois-Esquire/foundry/commit/6aa03604afc65c5f41ebf96c0e59c9028762a7b7))
* **marbles:** recover the database, containers and child processes at engine start ([#97](https://github.com/Francois-Esquire/foundry/issues/97)) ([3e0bdee](https://github.com/Francois-Esquire/foundry/commit/3e0bdeef08481fdd7e852a67bd287516a833b42e))
* **modules:** centralize the reusable Module library ([#53](https://github.com/Francois-Esquire/foundry/issues/53)) ([3e5548c](https://github.com/Francois-Esquire/foundry/commit/3e5548c300f576caaf01fcdc34b08389cf01a498))
* **spyglass-fs:** add native FS adapter, golden regression tests, and TS parity suite ([#234](https://github.com/Francois-Esquire/foundry/issues/234)) ([ad3cc13](https://github.com/Francois-Esquire/foundry/commit/ad3cc13918095854011247b3c23157667d81724d))
* **spyglass:** add universal wasm32-wasip1 spyglass-wasm crate and runtime ([#238](https://github.com/Francois-Esquire/foundry/issues/238)) ([26699eb](https://github.com/Francois-Esquire/foundry/commit/26699eb9ca80de3614a8886329c84fce7ec63ae3))
* **spyglass:** port dependency inventory to Rust and fix optional manifest defaults ([#237](https://github.com/Francois-Esquire/foundry/issues/237)) ([5a972f1](https://github.com/Francois-Esquire/foundry/commit/5a972f1bdcfcd8f477599149217733ffda750ee2))
* **spyglass:** run browser GitHub scanner on universal WASM in a Web Worker ([#239](https://github.com/Francois-Esquire/foundry/issues/239)) ([e79f952](https://github.com/Francois-Esquire/foundry/commit/e79f9525a086ab84920975c9b2f0d461b0c04295))
* **tasks:** SQLite store, tables and conformance suite beside the in-memory store ([#77](https://github.com/Francois-Esquire/foundry/issues/77)) ([d812871](https://github.com/Francois-Esquire/foundry/commit/d812871dfedb0b65d9a9d99016e5ff383141f442))


### Bug Fixes

* **ci:** enforce --offline --ignore-scripts for bun install in package tests ([#197](https://github.com/Francois-Esquire/foundry/issues/197)) ([cce555f](https://github.com/Francois-Esquire/foundry/commit/cce555fea8142c5b0deaca57c822ee25a57aa67e))
* **lib:** honor injected process lookups for the current pid ([#216](https://github.com/Francois-Esquire/foundry/issues/216)) ([8300372](https://github.com/Francois-Esquire/foundry/commit/83003722c48d5c829a66b26f21d9074335f29dbc))
* **spyglass:** resolve Rust analysis correctness bugs and TS extractor gaps ([#235](https://github.com/Francois-Esquire/foundry/issues/235)) ([1da5df3](https://github.com/Francois-Esquire/foundry/commit/1da5df3c4b4917d2c73a6beee208ce3dafcb748e))


### Code Refactoring

* **agents:** remove unused subsystems ahead of the harness rewrite ([#154](https://github.com/Francois-Esquire/foundry/issues/154)) ([0eb9fbf](https://github.com/Francois-Esquire/foundry/commit/0eb9fbfa219d0725b6166cc227ae322477a2049d))
* portable authoring, cloud store seams, and stateless execution primitives ([#156](https://github.com/Francois-Esquire/foundry/issues/156)) ([58ee506](https://github.com/Francois-Esquire/foundry/commit/58ee5062d0070366e4065252bb0391c814e4f2c3))

## [0.0.3](https://github.com/Francois-Esquire/foundry/compare/spyglass-v0.0.2...spyglass-v0.0.3) (2026-11-09)


### Features

* **spyglass:** draw the map with the Islands WebGPU renderer ([#36](https://github.com/Francois-Esquire/foundry/issues/36)) ([404ea9a](https://github.com/Francois-Esquire/foundry/commit/404ea9a70a5b6eb3140bc175a4c3a5088678633a))
* **spyglass:** one GPU context for the chart ([#16](https://github.com/Francois-Esquire/foundry/issues/16)) ([497bac6](https://github.com/Francois-Esquire/foundry/commit/497bac6b00863da02d218f4cb7d6ae7f05c514bd))
* **spyglass:** rendering foundation, shared dependency foundations and the geology preview ([#22](https://github.com/Francois-Esquire/foundry/issues/22)) ([9b56c3a](https://github.com/Francois-Esquire/foundry/commit/9b56c3adf5f9d84f7189b1ef1515e3216a301b5a))
* **spyglass:** SDF trial: islands meshed by dual contouring in WebGPU compute ([#21](https://github.com/Francois-Esquire/foundry/issues/21)) ([2c682e5](https://github.com/Francois-Esquire/foundry/commit/2c682e53fa82445c863fd6c213e9ef545d82c3a2))
* **spyglass:** show scan progress live in the terminal ([#18](https://github.com/Francois-Esquire/foundry/issues/18)) ([c83be84](https://github.com/Francois-Esquire/foundry/commit/c83be847d11db73a40db248299e9059326d498c5))


### Bug Fixes

* correct edge cases across storage, process, parsing and tool handling ([#27](https://github.com/Francois-Esquire/foundry/issues/27)) ([23d01d0](https://github.com/Francois-Esquire/foundry/commit/23d01d0d52fd42b5193195bce7d12f24eb185cdc))
* **spyglass:** stop the water material test timing out in CI ([99e2257](https://github.com/Francois-Esquire/foundry/commit/99e225798344a89e1d2841dc84a67e1ca3f7fb1d))

## [0.0.2](https://github.com/Francois-Esquire/foundry/compare/spyglass-v0.0.1...spyglass-v0.0.2) (2026-10-17)


### Bug Fixes

* **spyglass:** document the published alpha release flow ([2ad4f00](https://github.com/Francois-Esquire/foundry/commit/2ad4f00006e7d041e64412b1c7fe3ce3ff834efb))

## 0.0.1 (2026-10-17)


### Features

* **atlas:** add atlas apply ([cba611e](https://github.com/Francois-Esquire/foundry/commit/cba611e3419a572b2e25ed27ae583ee81047e32c))
* **atlas:** add the library serve and retire the second server ([630af14](https://github.com/Francois-Esquire/foundry/commit/630af140ddc6642f504958272f4a27fdf1929303))
* **atlas:** harden the mutator and preview an authorized plan ([4aa6b2a](https://github.com/Francois-Esquire/foundry/commit/4aa6b2a337f5a5ffc0fab52e61efd329b83f1b51))
* **atlas:** lock the state directory and keep a workspace record ([9408044](https://github.com/Francois-Esquire/foundry/commit/94080446cf2367207af2d495ea81dbf6da253401))
* **lib:** file-backed grant repository on the reference transitions ([a99b276](https://github.com/Francois-Esquire/foundry/commit/a99b27654c4a517ebb943640b5c2925e5d28c46f))
* **marbles,lib:** command steps and a body's exec ([aa34e6d](https://github.com/Francois-Esquire/foundry/commit/aa34e6d97ebb16e88eb716653456b48da1132c1c))
* **prompts:** add harness prompt dialects with live reference checks ([#10](https://github.com/Francois-Esquire/foundry/issues/10)) ([2fcbfa6](https://github.com/Francois-Esquire/foundry/commit/2fcbfa6071cc63b35dea9ffeffde5a6fde345cf6))
* **quirks:** copy app and supporting packages ([addb1fb](https://github.com/Francois-Esquire/foundry/commit/addb1fb5915f248201caba4f714f4dfa449e3401))
* **release:** queue protected publishing and prepare Spyglass alpha ([9698911](https://github.com/Francois-Esquire/foundry/commit/969891154d1e1559767039e48e64ce07b0cab99d))
* sync agent composition and workspace file creation ([7a2f752](https://github.com/Francois-Esquire/foundry/commit/7a2f752d86372eac6df74353ab4d0823bac52eb5))
* **workspaces:** adopt shared storage entries and align Quirks ([d936e5c](https://github.com/Francois-Esquire/foundry/commit/d936e5c8b333acd3742a869c1708f6eb91318b81))
* **workspaces:** drive Quirks monitoring through workspace change events ([31d7375](https://github.com/Francois-Esquire/foundry/commit/31d73756b5d1b4ffadbfdc09881454a83bdd716f))
* **workspaces:** support filesystem-resolved sources and load references ([8a20bfe](https://github.com/Francois-Esquire/foundry/commit/8a20bfed18fa3a44231feb7c17eede9b96e6d687))


### Bug Fixes

* **ci:** avoid expensive buffer assertions and retain bundled model types ([81b5790](https://github.com/Francois-Esquire/foundry/commit/81b579091fc1b4df7b80da81a416525370815a34))
* **lib:** harden the file lock against wedges, stray releases and racing breakers ([d249694](https://github.com/Francois-Esquire/foundry/commit/d249694d93ab37e8ec5a49a675993d463833b243))
* **lib:** share the queue and lock, pin grant schemas, flush directories ([6b9def0](https://github.com/Francois-Esquire/foundry/commit/6b9def0ae82b2af587869dff71ecf59c6526f10f))
* **spyglass:** unify source edits and harden dataset publication ([1af5229](https://github.com/Francois-Esquire/foundry/commit/1af5229bfdcb57772b736a2c31157f2ce601ecb2))

## 0.1.0 (2026-09-16)

### Features

* adapters ([852c0cf](https://github.com/Francois-Esquire/foundry/commit/852c0cfad0534e96cd88d5e6b896518b617638b7))
* add memory and examples ([de0e0e1](https://github.com/Francois-Esquire/foundry/commit/de0e0e17af6e65e3304e04d8479cd8aacc008d20))
* **agent:** cleaner agent framework ([d085d35](https://github.com/Francois-Esquire/foundry/commit/d085d356a64ec13ba1869c23093782d2dd0e28ef))
* **cli:** add command line app ([625a67a](https://github.com/Francois-Esquire/foundry/commit/625a67ab6b8711384e43b316919f2603392efbfd))
* create artifacts ([1e82dae](https://github.com/Francois-Esquire/foundry/commit/1e82dae0fff7d7c33e25c5b1b9074a32c3be762b))
* **detector:** add detector/analyzer ([814b33d](https://github.com/Francois-Esquire/foundry/commit/814b33dda04f139240edf0fc76f9961b76d3f7ac))
* **memory:** add knowledge ([3b37f85](https://github.com/Francois-Esquire/foundry/commit/3b37f85843407e3abb0c8aca4b90375f2a4bdcea))
* **memory:** added memory server ([2442ab0](https://github.com/Francois-Esquire/foundry/commit/2442ab075fc498bf106c7b786bd75f3e00eda813))
* modules in place ([77e8cc9](https://github.com/Francois-Esquire/foundry/commit/77e8cc92e5abc0d99b12c2b4673b90b4a8306d9e))
* **quirks:** copy app and supporting packages ([addb1fb](https://github.com/Francois-Esquire/foundry/commit/addb1fb5915f248201caba4f714f4dfa449e3401))
* **tests:** prototype introspection ([f05ac06](https://github.com/Francois-Esquire/foundry/commit/f05ac065131d06840a295db16bf7e3d6ea4cfed2))
