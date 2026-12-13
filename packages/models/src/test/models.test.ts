import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModelV4, LanguageModelV4Usage } from "@ai-sdk/provider";
import {
  beginTurnObservation,
  claudeCodeCallCost,
  configureModelObservability,
  formatSelection,
  fromSdk,
  isModelObservabilityEnabled,
  languageModelTextGenerator,
  type ModelKind,
  type ModelSelection,
  Models,
  modelErrors,
  observeAgentTurn,
  type Provider,
  type ProviderModelDefinition,
  servesKind,
} from "@foundry/models";
import { gatewayProvider } from "@foundry/models/providers/gateway";
import { vercelProvider } from "@foundry/models/providers/vercel";
import { embedMany, generateImage, generateText, streamText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { EvlogError } from "evlog";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";
import { fakeProvider } from "./helpers/fake-provider";
import {
  type Answer,
  type FakeApi,
  fakeApi,
  openAiCompatible,
  type Received,
  vercelGateway,
} from "./helpers/http";

type Build = (
  url: string,
  id: string,
  models: ProviderModelDefinition[],
  defaults?: Partial<Record<ModelKind, string>>
) => Provider;

const PRIMARY: ProviderModelDefinition[] = [
  {
    costs: { input: 1, output: 2 },
    id: "chat",
    kind: "text",
    limits: { maxInputTokens: 1000, maxOutputTokens: 100 },
    modelId: "served/chat",
  },
  { id: "fast", kind: "text", modelId: "served/fast" },
  { id: "shared", kind: "text", modelId: "served/shared" },
  { id: "embed", kind: "embedding", modelId: "served/embed" },
  { id: "draw", kind: "image", modelId: "served/draw" },
];

const BACKUP: ProviderModelDefinition[] = [
  { id: "shared", kind: "text", modelId: "backup/shared" },
  {
    id: "backup-only",
    kind: "text",
    limits: { maxInputTokens: 50 },
    modelId: "backup/only",
  },
  { id: "embed", kind: "embedding", modelId: "backup/embed" },
];

const ADAPTERS: [string, Answer, Build, string, string | undefined][] = [
  [
    "gateway",
    openAiCompatible,
    (url, id, models, defaults) =>
      gatewayProvider({
        config: {
          apiKey: "key",
          baseURL: `${url}/v1/`,
          headers: { "x-team": "core" },
          queryParams: { tenant: "t1" },
        },
        ...(defaults ? { defaults } : {}),
        id,
        models,
      }),
    "<think>plan</think>answer",
    undefined,
  ],
  [
    "vercel",
    vercelGateway,
    (url, id, models, defaults) =>
      vercelProvider({
        config: { apiKey: "key", baseURL: `${url}/v1` },
        ...(defaults ? { defaults } : {}),
        id,
        models,
      }),
    "answer",
    "plan",
  ],
  [
    "an AI SDK provider",
    openAiCompatible,
    (url, id, models, defaults) =>
      fromSdk(
        { available: true, ...(defaults ? { defaults } : {}), id, models },
        createOpenAICompatible({
          apiKey: "key",
          baseURL: `${url}/v1`,
          includeUsage: true,
          name: id,
        })
      ),
    "<think>plan</think>answer",
    undefined,
  ],
];

const wireModel = (request: Received) =>
  request.body.model ??
  request.headers["ai-language-model-id"] ??
  request.headers["ai-model-id"];

afterEach(() => {
  configureModelObservability({ enabled: true, logger: {} });
});

describe.each(ADAPTERS)(
  "Models over %s",
  (_, answer, build, text, reasoning) => {
    let api: FakeApi;
    beforeAll(async () => {
      api = await fakeApi(answer);
    });
    afterAll(() => api.close());

    it("serves every kind through the registry as providers come and go", async () => {
      const drained: Record<string, unknown>[] = [];
      configureModelObservability({
        logger: {
          drain: (context) => {
            drained.push(context.event);
          },
        },
      });
      const primary = build(api.url, "primary", PRIMARY, { text: "chat" });
      const backup = build(api.url, "backup", BACKUP);
      const models = new Models({ providers: [primary, backup] });
      const changes: string[] = [];
      models.events.on("providers-changed", () => changes.push("changed"));
      models.events.on("provider-retired", (provider: Provider) =>
        changes.push(`retired:${provider.id}`)
      );

      expect(
        models.providers.map((provider) => [
          provider.id,
          provider.available,
          ...(["text", "embedding", "image"] as const).map((kind) =>
            servesKind(provider, kind)
          ),
        ]),
        "registered"
      ).toEqual([
        ["primary", true, true, true, true],
        ["backup", true, true, true, false],
      ]);

      const selections: [ModelKind, ModelSelection | undefined][] = [
        ["text", undefined],
        ["text", "fast"],
        ["text", "shared"],
        ["text", "backup/shared"],
        ["text", { provider: "backup" }],
        ["text", { model: "backup-only" }],
        ["embedding", undefined],
        ["embedding", "backup/embed"],
        ["image", "draw"],
        ["image", { provider: "primary" }],
      ];
      expect(
        selections.map(([kind, selection]) =>
          formatSelection(models.resolve(kind, selection).route)
        ),
        "resolved routes"
      ).toEqual([
        "primary/chat",
        "primary/fast",
        "primary/shared",
        "backup/shared",
        "backup/shared",
        "backup/backup-only",
        "primary/embed",
        "backup/embed",
        "primary/draw",
        "primary/draw",
      ]);

      expect(
        [
          "chat",
          "primary/chat",
          "backup/chat",
          "draw",
          "backup/draw",
          "missing",
          { model: "embed", provider: "backup" },
        ].map((selection) => models.available(selection)),
        "availability"
      ).toEqual([true, true, false, true, false, false, true]);

      {
        using resolution = models.resolve("text");
        const chat = resolution.open();
        expect(
          {
            limits: chat.limits,
            modelId: resolution.definition.modelId,
            route: chat.route,
            turnLimit: resolution.turnLimit,
          },
          "opened text model"
        ).toEqual({
          limits: { contextWindow: 1000, maxOutputTokens: 100 },
          modelId: "served/chat",
          route: { id: "chat", provider: "primary" },
          turnLimit: "steps",
        });

        const observation = beginTurnObservation({
          model: "chat",
          provider: "primary",
        });
        const generated = await generateText({
          experimental_telemetry: observation?.telemetry,
          model: observation?.wrap(chat) ?? chat,
          prompt: "hi",
        });
        observation?.emit();
        expect(
          {
            input: generated.usage.inputTokens,
            output: generated.usage.outputTokens,
            reasoning: generated.reasoningText,
            text: generated.text,
          },
          "generated text"
        ).toEqual({ input: 12, output: 5, reasoning, text });
        expect(drained, "observed turn").toMatchObject([
          { model: "chat", provider: "primary", task: "models.inference" },
        ]);

        const streamed = streamText({ model: chat, prompt: "hi" });
        expect(
          {
            input: (await streamed.totalUsage).inputTokens,
            text: await streamed.text,
          },
          "streamed text"
        ).toEqual({ input: 12, text });

        const oneShot = await primary.textGenerator?.generate({ prompt: "hi" });
        expect(oneShot?.text, "provider.textGenerator default text").toBe(text);
        const fastShot = await primary.textGenerator?.generate({
          modelId: "fast",
          prompt: "hi",
        });
        expect(fastShot?.text, "provider.textGenerator named model").toBe(text);
      }

      {
        using embedding = models.resolve("embedding");
        using drawing = models.resolve("image");
        const { embeddings } = await embedMany({
          model: embedding.open(),
          values: ["a", "b"],
        });
        expect(embeddings, "embedded").toEqual([
          [0.1, 0.2],
          [0.3, 0.4],
        ]);
        const { image } = await generateImage({
          model: drawing.open(),
          prompt: "a cat",
        });
        expect(image.base64, "drawn").toBe("aW1hZ2U=");
      }

      expect(
        api.received.splice(0).map((request) => ({
          authorization: request.headers.authorization,
          model: wireModel(request),
        })),
        "requests at the provider API"
      ).toEqual(
        [
          "served/chat",
          "served/chat",
          "served/chat",
          "served/fast",
          "served/embed",
          "served/draw",
        ].map((model) => ({ authorization: "Bearer key", model }))
      );

      const held = models.resolve("text", "primary/fast");
      held.hold();
      held.hold();
      const second = models.resolve("text", "chat");
      second.open();
      models.setProviders([backup]);
      expect(changes, "primary leaves while held").toEqual(["changed"]);
      expect(
        formatSelection(models.resolve("text", "shared").route),
        "a bare selection moves to backup"
      ).toBe("backup/shared");
      const late = await generateText({ model: held.open(), prompt: "again" });
      expect(late.text, "a held route still answers").toBe(text);
      held.release();
      held.release();
      expect(changes, "still held by the second route").toEqual(["changed"]);
      second.release();
      await vi.waitFor(() =>
        expect(changes, "retired after the last lease").toEqual([
          "changed",
          "retired:primary",
        ])
      );

      const stale = models.resolve("text", "shared");
      models.setProviders([primary]);
      expect(() => stale.open(), "a route whose provider left").toThrow(
        "The route backup/shared left the provider set before it was opened."
      );
      await models.dispose();
    });
  }
);

describe("refusals", () => {
  it("keeps an explicit instance even when another catalog lists the full selector", () => {
    const ids = [
      "family:work/org/chat",
      "family:missing/org/chat",
      "other:work/org/chat",
      "family:work/absent",
      "@vendor/family:missing/org/chat",
      "offline/org/chat",
    ];
    const rows = (names: string[]) =>
      names.map((id) => ({ id, kind: "text" as const, modelId: id }));
    const models = new Models();
    models.setProviders([
      fakeProvider("gateway", { models: rows(["hf:org/model"]) }),
    ]);
    expect(models.resolve("text", "hf:org/model").provider).toBe("gateway");
    models.setProviders(
      [
        fakeProvider("primary", { models: rows(["org/chat", ...ids]) }),
        fakeProvider("work", { models: rows(["org/chat"]) }),
      ],
      new Map([
        ["family", "primary"],
        ["family:work", "work"],
        ["@vendor/family:work", "work"],
        ["offline", "offline"],
      ])
    );
    expect(models.resolve("text", "family/org/chat").provider).toBe("primary");
    expect(models.resolve("text", "family:work/org/chat").route).toEqual({
      model: "org/chat",
      provider: "work",
    });
    expect(
      models.resolve("text", "@vendor/family:work/org/chat").provider
    ).toBe("work");
    for (const selector of ids.slice(1)) {
      expect(models.available(selector)).toBe(false);
    }
  });

  it("refuses every selection no provider can serve, before or at open", async () => {
    const text = (id: string): ProviderModelDefinition => ({
      id,
      kind: "text",
      modelId: `wire/${id}`,
    });
    const alpha = fakeProvider("alpha", {
      defaults: {},
      kinds: [],
      models: [
        text("smart"),
        { id: "pic", kind: "image", modelId: "wire/pic" },
        { id: "vec", kind: "embedding", modelId: "wire/vec" },
      ],
    });
    const beta = fakeProvider("beta", {
      available: false,
      defaults: {},
      models: [text("smart"), text("solo")],
    });
    const gamma = fakeProvider("gamma", {
      defaults: {},
      models: [text("alpha/smart")],
    });
    const registries = {
      all: new Models({ providers: [alpha, beta, gamma] }),
      down: new Models({ providers: [beta] }),
      none: new Models(),
    };
    const rows: [
      keyof typeof registries,
      ModelKind,
      ModelSelection | undefined,
      { nativeMaxTurns: number } | undefined,
      string,
      number,
      string,
    ][] = [
      [
        "all",
        "text",
        "missing",
        undefined,
        "MODEL_NOT_FOUND",
        404,
        'No configured provider lists "missing" (searched: alpha, beta, gamma).',
      ],
      [
        "all",
        "text",
        "solo",
        undefined,
        "MODEL_NOT_FOUND",
        404,
        'No configured provider lists "solo" (searched: alpha, beta, gamma; skipped: beta (unavailable)).',
      ],
      [
        "all",
        "text",
        "alpha/missing",
        undefined,
        "MODEL_NOT_FOUND",
        404,
        'No configured provider lists "missing" (searched: alpha).',
      ],
      [
        "all",
        "text",
        { model: "missing", provider: "alpha" },
        undefined,
        "MODEL_NOT_FOUND",
        404,
        'No configured provider lists "missing" (searched: alpha).',
      ],
      [
        "none",
        "text",
        "missing",
        undefined,
        "MODEL_NOT_FOUND",
        404,
        'No configured provider lists "missing" (searched: none).',
      ],
      [
        "all",
        "text",
        { provider: "delta" },
        undefined,
        "PROVIDER_NOT_CONFIGURED",
        404,
        'Provider "delta" is not configured here.',
      ],
      [
        "all",
        "text",
        "beta/solo",
        undefined,
        "PROVIDER_UNAVAILABLE",
        503,
        'Provider "beta" is unavailable.',
      ],
      [
        "down",
        "text",
        undefined,
        undefined,
        "PROVIDER_UNAVAILABLE",
        503,
        'No available provider serves "text".',
      ],
      [
        "none",
        "text",
        undefined,
        undefined,
        "NO_MODEL_OF_KIND",
        404,
        'Provider "any" has no text model registered.',
      ],
      [
        "all",
        "image",
        { provider: "gamma" },
        undefined,
        "NO_MODEL_OF_KIND",
        404,
        'Provider "gamma" has no image model registered.',
      ],
      [
        "all",
        "text",
        "pic",
        undefined,
        "MODEL_KIND_MISMATCH",
        422,
        'Provider "alpha" model "pic" is kind "image", expected "text".',
      ],
      [
        "all",
        "text",
        { model: "vec", provider: "alpha" },
        undefined,
        "MODEL_KIND_MISMATCH",
        422,
        'Provider "alpha" model "vec" is kind "embedding", expected "text".',
      ],
      [
        "all",
        "text",
        "alpha/smart",
        undefined,
        "SELECTION_AMBIGUOUS",
        409,
        '"alpha/smart" names a provider and model and also a model id; name it as { provider, model } instead.',
      ],
      [
        "all",
        "image",
        "pic",
        {} as never,
        "CAPABILITY_UNSUPPORTED",
        501,
        'Provider "alpha" does not support image models.',
      ],
      [
        "all",
        "embedding",
        "vec",
        {} as never,
        "CAPABILITY_UNSUPPORTED",
        501,
        'Provider "alpha" does not support embedding models.',
      ],
      [
        "all",
        "text",
        "smart",
        { nativeMaxTurns: 3 },
        "CAPABILITY_UNSUPPORTED",
        501,
        'Provider "alpha" does not support a native turn limit.',
      ],
    ];
    const refusal = (attempt: () => unknown) => {
      try {
        attempt();
      } catch (error) {
        return error;
      }
    };
    expect(
      rows.map(([registry, kind, selection, open]) => {
        const error = refusal(() => {
          const resolution = registries[registry].resolve(kind, selection);
          if (open) {
            (resolution.open as (options: object) => unknown)(open);
          }
        });
        return EvlogError.isEvlogError(error)
          ? [error.code, error.status, error.message]
          : error;
      }),
      "refusals"
    ).toEqual(
      rows.map(([, , , , code, status, message]) => [
        `models.${code}`,
        status,
        message,
      ])
    );
    expect(
      () => registries.all.setProviders([alpha, alpha]),
      "a set naming one id twice"
    ).toThrow("Each provider id may appear once in the set");

    registries.all.setProviders([]);
    await vi.waitFor(() =>
      expect(alpha.disposed, "a refused open takes no lease").toBe(1)
    );
  });
});

describe("disposal", () => {
  it("settles every provider, reporting each one that fails to stop", async () => {
    const rejects = fakeProvider("rejects");
    rejects.dispose = () => Promise.reject(new Error("stuck"));
    const throws = fakeProvider("throws");
    throws.dispose = () => {
      throw new Error("boom");
    };
    const fine = fakeProvider("fine");
    const models = new Models({ providers: [rejects, throws, fine] });
    const failed: unknown[] = [];
    models.events.on("dispose-failed", (event: { provider: string }) =>
      failed.push(event.provider)
    );

    models.setProviders([fine]);
    expect(
      models.providers.map((provider) => provider.id),
      "the set changes at once"
    ).toEqual(["fine"]);
    await vi.waitFor(() =>
      expect(failed, "failed disposals").toEqual(["rejects", "throws"])
    );

    const again = new Models({ providers: [rejects, fine] });
    await again.dispose();
    expect(fine.disposed, "disposed despite a failing neighbour").toBe(1);
  });
});

describe("observability", () => {
  it("observes turns only while enabled, recording each failure once", () => {
    const drained: Record<string, unknown>[] = [];
    configureModelObservability({
      cost: { "custom/model": { input: 1, output: 2 } },
      enabled: false,
      logger: {
        drain: (context) => {
          drained.push(context.event);
        },
      },
    });
    expect(
      [
        isModelObservabilityEnabled(),
        beginTurnObservation(),
        observeAgentTurn({ model: { id: "m" }, sessionId: "s" } as never),
      ],
      "disabled"
    ).toEqual([false, null, null]);

    configureModelObservability({ enabled: true });
    observeAgentTurn({
      model: { id: "m", provider: "p" },
      sessionId: "s",
    } as never)?.emit();
    observeAgentTurn({ model: { id: "m" }, sessionId: "s" } as never)?.emit(
      new Error("turn blew up")
    );
    observeAgentTurn({ model: { id: "m" }, sessionId: "s" } as never)?.emit(
      "plain failure"
    );
    const twice = beginTurnObservation({ model: "m" });
    twice?.emit({ reason: "structured" });
    twice?.emit(new Error("ignored"));
    expect(
      drained.map((event) => [
        event.model,
        event.provider,
        (event.error as { message?: string } | undefined)?.message,
      ]),
      "drained events"
    ).toEqual([
      ["m", "p", undefined],
      ["m", undefined, "turn blew up"],
      ["m", undefined, "plain failure"],
      ["m", undefined, '{"reason":"structured"}'],
    ]);
  });

  it("isolates per-instance cost tables and enabled state from module globals", async () => {
    const usage: LanguageModelV4Usage = {
      inputTokens: {
        cacheRead: undefined,
        cacheWrite: undefined,
        noCache: 1_000_000,
        total: 1_000_000,
      },
      outputTokens: { reasoning: undefined, text: 1_000_000, total: 1_000_000 },
    };
    const mockModel = (modelId: string): LanguageModelV4 =>
      new MockLanguageModelV4({
        doGenerate: () =>
          Promise.resolve({
            content: [{ text: "ok", type: "text" }],
            finishReason: { raw: undefined, unified: "stop" },
            usage,
            warnings: [],
          }),
        modelId,
      });

    const events: {
      ai?: { estimatedCost?: number; model?: string };
      tenant?: string;
    }[] = [];
    configureModelObservability({
      enabled: true,
      logger: {
        drain: (ctx) => {
          events.push(
            ctx.event as {
              ai?: { estimatedCost?: number; model?: string };
              tenant?: string;
            }
          );
        },
      },
    });

    const providerFor = (input: number, output: number): Provider => ({
      available: true,
      id: "custom",
      languageModel: (modelId) => mockModel(modelId),
      models: [
        {
          costs: { input, output },
          id: "shared-model",
          kind: "text",
          modelId: "shared-model",
        },
      ],
    });

    const tenantA = new Models({ providers: [providerFor(1, 2)] });
    const tenantB = new Models({ providers: [providerFor(10, 20)] });

    const obsA = tenantA.beginTurnObservation({ tenant: "a" });
    const obsB = tenantB.beginTurnObservation({ tenant: "b" });
    const obsGlobal = beginTurnObservation({ tenant: "global" });
    if (!(obsA && obsB && obsGlobal)) {
      throw new Error("expected observations");
    }

    for (const [obs, prompt] of [
      [obsA, "a"],
      [obsB, "b"],
      [obsGlobal, "global"],
    ] as const) {
      await generateText({
        experimental_telemetry: obs.telemetry,
        model: obs.wrap(mockModel("shared-model")),
        prompt,
      });
      obs.emit();
    }

    expect(
      events.map((event) => event.ai?.estimatedCost),
      "per-instance cost tables stay isolated"
    ).toEqual([3, 30, undefined]);

    configureModelObservability({ enabled: false });
    const defaultModels = new Models();
    const enabledModels = new Models({ observability: { enabled: true } });
    const disabledModels = new Models({ observability: { enabled: false } });
    expect(
      [
        beginTurnObservation() !== null,
        beginTurnObservation({}, { enabled: true }) !== null,
        defaultModels.beginTurnObservation() !== null,
        enabledModels.beginTurnObservation() !== null,
        enabledModels.observeAgentTurn({
          model: { id: "m", provider: "p" },
          sessionId: "s",
        }) !== null,
        disabledModels.beginTurnObservation() !== null,
        disabledModels.beginTurnObservation({}, { enabled: true }) !== null,
      ],
      "per-instance enabled isolation"
    ).toEqual([false, true, true, true, true, false, true]);
  });
});

it("reads the cost of a fresh Claude Code call and nothing else", () => {
  const fresh = { foundry: { claudeCodeFresh: true } };
  const rows: [Record<string, unknown> | undefined, number | undefined][] = [
    [{ ...fresh, "claude-code": { costUsd: 0.25 } }, 0.25],
    [{ ...fresh, "claude-code": { costUsd: 0 } }, 0],
    [{ "claude-code": { costUsd: 0.25 } }, undefined],
    [
      { "claude-code": { costUsd: 0.25 }, foundry: { claudeCodeFresh: "yes" } },
      undefined,
    ],
    [{ ...fresh, "claude-code": { costUsd: -1 } }, undefined],
    [{ ...fresh, "claude-code": { costUsd: Number.NaN } }, undefined],
    [{ ...fresh, "claude-code": { costUsd: "0.25" } }, undefined],
    [{ ...fresh, "claude-code": null }, undefined],
    [{ foundry: null }, undefined],
    [undefined, undefined],
  ];
  expect(rows.map(([metadata]) => claudeCodeCallCost(metadata))).toEqual(
    rows.map(([, cost]) => cost)
  );
});

describe("TextGenerator and optional languageModel providers", () => {
  const usage: LanguageModelV4Usage = {
    inputTokens: {
      cacheRead: 0,
      cacheWrite: 0,
      noCache: 12,
      total: 12,
    },
    outputTokens: {
      reasoning: 0,
      text: 6,
      total: 6,
    },
  };

  it("generates plain text and schema-validated JSON via languageModelTextGenerator", async () => {
    const requestedIds: (string | undefined)[] = [];
    const replies = ["Short title", '{"label":"bug","priority":2}'];
    const calls: unknown[] = [];

    const makeModel = (modelId: string) =>
      new MockLanguageModelV4({
        doGenerate: (options) => {
          calls.push(options);
          const text = replies.shift() ?? "";
          return Promise.resolve({
            content: [{ text, type: "text" }],
            finishReason: { raw: undefined, unified: "stop" },
            usage,
            warnings: [],
          });
        },
        modelId,
      });

    const controller = new AbortController();
    const direct = languageModelTextGenerator(makeModel("direct-model"));
    const plain = await direct.generate({
      maxOutputTokens: 32,
      prompt: "Summarize",
      signal: controller.signal,
      system: "Be brief",
      temperature: 0.2,
    });
    expect(plain.text, "plain text").toBe("Short title");
    expect(plain.usage?.totalTokens, "plain usage").toBe(18);
    expect(calls[0], "forwarded call options").toMatchObject({
      abortSignal: controller.signal,
      maxOutputTokens: 32,
      temperature: 0.2,
    });

    const resolved = languageModelTextGenerator((modelId) => {
      requestedIds.push(modelId);
      return makeModel(modelId ?? "default-model");
    });
    const structured = await resolved.generateObject({
      modelId: "fast-model",
      prompt: "Classify",
      schema: z.object({
        label: z.enum(["bug", "feature"]),
        priority: z.number().int(),
      }),
    });
    expect(requestedIds, "modelId passed to resolver").toEqual(["fast-model"]);
    expect(structured.output, "validated structured output").toEqual({
      label: "bug",
      priority: 2,
    });
    expect(structured.text, "raw json text").toBe(
      '{"label":"bug","priority":2}'
    );
    expect(structured.usage?.totalTokens, "structured usage").toBe(18);
  });

  it("rejects open() for text on a provider without languageModel and releases its lease", async () => {
    let disposed = 0;
    const provider: Provider = {
      available: true,
      dispose: () => {
        disposed += 1;
        return Promise.resolve();
      },
      id: "driver-only",
      models: [{ id: "m1", kind: "text", modelId: "m1" }],
      textGenerator: {
        generate: () => Promise.resolve({ text: "ok" }),
        generateObject: () =>
          Promise.resolve({ output: {} as never, text: "{}" }),
      },
    };
    const models = new Models({ providers: [provider] });
    const route = models.resolve("text", "driver-only/m1");
    expect(() => route.open(), "open without languageModel").toThrow(
      'Provider "driver-only" does not support language models.'
    );
    try {
      route.open();
    } catch (error) {
      expect(error, "capability error code").toMatchObject({
        code: modelErrors.CAPABILITY_UNSUPPORTED.code,
      });
    }

    const retired = new Promise<Provider>((resolve) => {
      models.events.once("provider-retired", resolve);
    });
    models.setProviders([]);
    expect(await retired, "lease was released on failed open").toBe(provider);
    expect(disposed, "provider disposed cleanly").toBe(1);
  });
});
