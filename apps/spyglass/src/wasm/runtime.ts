const encoder = new TextEncoder();
const decoder = new TextDecoder();

const OP_VERSION = 0;
const OP_RESET = 1;
const OP_PUT_FILE = 2;
const OP_SET_CONFIG = 3;
const OP_SET_GIT_HISTORY = 4;
const OP_SET_OPTIONS = 5;
const OP_LOAD_SOURCE_TREE = 6;
const OP_ANALYZE = 7;
const OP_MANIFEST = 8;
const OP_LIST_FILES = 9;
const OP_READ_FILE = 10;
const OP_EXPORT_VIRTUAL_FILES = 11;

const STATUS_MISSING = 0;
const STATUS_OK = 1;

const WASI_SUCCESS = 0;
const WASI_EBADF = 8;
const WASI_ENOSYS = 52;
const RANDOM_CHUNK = 65_536;

export type SpyglassProgressHandler = (phase: string, detail?: string) => void;

export interface SpyglassEngineVersion {
  analysisPolicy: number;
  datasetSchema: number;
  projectionSchema: number;
  workspaceSchema: number;
}

export interface SpyglassWorkspaceSummary {
  checkOutcome: "clean" | "incomplete" | "violations";
  diagnostics: number;
  exitCode: number;
  modules: number;
  packages: string[];
  root: string;
}

export interface SpyglassSourceTreeInput {
  config?: unknown;
  files: Record<string, string>;
  git?: {
    log: string;
    shallow?: boolean;
    trackedFiles?: string[];
  };
  gitUnavailableReason?:
    | "git-unavailable"
    | "not-collected"
    | "not-git-repository";
  options?: {
    analyzedAt?: string;
    includeInternals?: boolean;
    includeModuleEdges?: boolean;
    normalizeTs7BaseUrl?: boolean;
  };
  root: string;
}

interface RawExports {
  memory: WebAssembly.Memory;
  spyglass_call(op: number): number;
  spyglass_input(len: number): number;
  spyglass_output_len(): number;
  spyglass_output_ptr(): number;
}

class WasiExitError extends Error {
  readonly code: number;

  constructor(code: number, stderr: string) {
    const detail = stderr.trim();
    super(
      detail === ""
        ? `Spyglass WASM exited with status ${code}.`
        : `Spyglass WASM exited with status ${code}: ${detail}`
    );
    this.code = code;
    this.name = "WasiExitError";
  }
}

function createWasiImports(
  module: WebAssembly.Module,
  getMemory: () => WebAssembly.Memory,
  onStderr: (chunk: string) => void
): WebAssembly.ModuleImports {
  const u8 = () => new Uint8Array(getMemory().buffer);
  const dv = () => new DataView(getMemory().buffer);
  const stderrDecoder = new TextDecoder();

  const writeEmptySizes = (countPtr: number, sizePtr: number): number => {
    const view = dv();
    view.setUint32(countPtr, 0, true);
    view.setUint32(sizePtr, 0, true);
    return WASI_SUCCESS;
  };

  const wasi: Record<string, (...args: number[]) => number> = {
    args_get: () => WASI_SUCCESS,
    args_sizes_get: writeEmptySizes,
    clock_res_get: (_id: number, out: number) => {
      dv().setBigUint64(out, 1000n, true);
      return WASI_SUCCESS;
    },
    clock_time_get: (id: number, _precision: number, out: number) => {
      const ms =
        id === 0
          ? performance.timeOrigin + performance.now()
          : performance.now();
      dv().setBigUint64(out, BigInt(Math.round(ms * 1e6)), true);
      return WASI_SUCCESS;
    },
    environ_get: () => WASI_SUCCESS,
    environ_sizes_get: writeEmptySizes,
    fd_fdstat_get: (fd: number, out: number) => {
      if (fd > 2) {
        return WASI_EBADF;
      }
      u8().fill(0, out, out + 24);
      return WASI_SUCCESS;
    },
    fd_prestat_get: () => WASI_EBADF,
    fd_write: (fd: number, iovs: number, iovsLen: number, nwritten: number) => {
      if (fd !== 1 && fd !== 2) {
        return WASI_EBADF;
      }
      const view = dv();
      let total = 0;
      for (let i = 0; i < iovsLen; i += 1) {
        const ptr = view.getUint32(iovs + i * 8, true);
        const len = view.getUint32(iovs + i * 8 + 4, true);
        const bytes = u8().slice(ptr, ptr + len);
        if (fd === 2) {
          onStderr(stderrDecoder.decode(bytes, { stream: true }));
        }
        total += len;
      }
      view.setUint32(nwritten, total, true);
      return WASI_SUCCESS;
    },
    poll_oneoff: (_in: number, _out: number, _n: number, nevents: number) => {
      dv().setUint32(nevents, 0, true);
      return WASI_SUCCESS;
    },
    proc_exit: (code: number) => {
      throw new WasiExitError(code, "");
    },
    random_get: (buf: number, len: number) => {
      const target = u8();
      for (let at = 0; at < len; at += RANDOM_CHUNK) {
        crypto.getRandomValues(
          target.subarray(buf + at, buf + Math.min(len, at + RANDOM_CHUNK))
        );
      }
      return WASI_SUCCESS;
    },
    sched_yield: () => WASI_SUCCESS,
  };

  const resolved: WebAssembly.ModuleImports = {};
  for (const imp of WebAssembly.Module.imports(module)) {
    if (imp.module === "wasi_snapshot_preview1") {
      resolved[imp.name] = wasi[imp.name] ?? (() => WASI_ENOSYS);
    }
  }
  return resolved;
}

export class SpyglassWasmWorkspace {
  private readonly exports: RawExports;
  private progressHandler: SpyglassProgressHandler | undefined;
  private stderrBuffer = "";

  private constructor(module: WebAssembly.Module) {
    let memoryRef: WebAssembly.Memory | undefined;
    const getMemory = (): WebAssembly.Memory => {
      if (memoryRef === undefined) {
        throw new Error("Spyglass WASM memory not initialized.");
      }
      return memoryRef;
    };

    const wasi = createWasiImports(module, getMemory, (chunk) => {
      this.stderrBuffer += chunk;
    });
    wasi.proc_exit = (code: number) => {
      throw new WasiExitError(code, this.stderrBuffer);
    };

    const instance = new WebAssembly.Instance(module, {
      spyglass_host: {
        on_progress: (ptr: number, len: number) => {
          if (this.progressHandler === undefined) {
            return;
          }
          const raw = decoder.decode(
            new Uint8Array(getMemory().buffer, ptr, len)
          );
          const sep = raw.indexOf("\0");
          if (sep === -1) {
            this.progressHandler(raw);
          } else {
            this.progressHandler(raw.slice(0, sep), raw.slice(sep + 1));
          }
        },
      },
      wasi_snapshot_preview1: wasi,
    });

    const raw = instance.exports as unknown as RawExports;
    memoryRef = raw.memory;
    this.exports = raw;
  }

  static fromModule(module: WebAssembly.Module): SpyglassWasmWorkspace {
    return new SpyglassWasmWorkspace(module);
  }

  static fromBytes(bytes: BufferSource): SpyglassWasmWorkspace {
    return new SpyglassWasmWorkspace(new WebAssembly.Module(bytes));
  }

  static async fromBytesAsync(
    bytes: BufferSource
  ): Promise<SpyglassWasmWorkspace> {
    const module = await WebAssembly.compile(bytes);
    return new SpyglassWasmWorkspace(module);
  }

  static async fromResponse(
    response: Promise<Response> | Response
  ): Promise<SpyglassWasmWorkspace> {
    const resolved = await response;
    if (!resolved.ok) {
      throw new Error(
        `Failed to fetch Spyglass WASM module (${resolved.status}).`
      );
    }
    const module =
      typeof WebAssembly.compileStreaming === "function"
        ? await WebAssembly.compileStreaming(resolved).catch(async () =>
            WebAssembly.compile(await resolved.clone().arrayBuffer())
          )
        : await WebAssembly.compile(await resolved.arrayBuffer());
    return new SpyglassWasmWorkspace(module);
  }

  engineVersion(): SpyglassEngineVersion {
    const raw = this.callRequired(OP_VERSION, "");
    return JSON.parse(raw) as SpyglassEngineVersion;
  }

  reset(root: string): void {
    this.callRequired(OP_RESET, root);
  }

  putFile(path: string, content: string): void {
    this.callRequired(OP_PUT_FILE, `${path}\0${content}`);
  }

  setConfig(config?: unknown): void {
    this.callRequired(
      OP_SET_CONFIG,
      config === undefined ? "" : JSON.stringify(config)
    );
  }

  setGitHistory(
    git?: SpyglassSourceTreeInput["git"],
    unavailableReason?: SpyglassSourceTreeInput["gitUnavailableReason"]
  ): void {
    const reason = unavailableReason ?? "";
    const payload = git === undefined ? "" : JSON.stringify(git);
    this.callRequired(OP_SET_GIT_HISTORY, `${reason}\0${payload}`);
  }

  setOptions(options: NonNullable<SpyglassSourceTreeInput["options"]>): void {
    this.callRequired(OP_SET_OPTIONS, JSON.stringify(options));
  }

  loadSourceTree(input: SpyglassSourceTreeInput): void {
    this.callRequired(OP_LOAD_SOURCE_TREE, JSON.stringify(input));
  }

  analyze(onProgress?: SpyglassProgressHandler): SpyglassWorkspaceSummary {
    this.progressHandler = onProgress;
    try {
      const raw = this.callRequired(OP_ANALYZE, "");
      return JSON.parse(raw) as SpyglassWorkspaceSummary;
    } finally {
      this.progressHandler = undefined;
    }
  }

  manifestJson(): string {
    return this.callRequired(OP_MANIFEST, "");
  }

  listFiles(): string[] {
    const raw = this.callRequired(OP_LIST_FILES, "");
    return JSON.parse(raw) as string[];
  }

  readFile(path: string): string | undefined {
    return this.call(OP_READ_FILE, path);
  }

  exportVirtualFiles(): Record<string, string> {
    const raw = this.callRequired(OP_EXPORT_VIRTUAL_FILES, "");
    return JSON.parse(raw) as Record<string, string>;
  }

  private callRequired(op: number, payload: string): string {
    const result = this.call(op, payload);
    if (result === undefined) {
      throw new Error(`Spyglass WASM op ${op} unexpectedly returned no value.`);
    }
    return result;
  }

  private call(op: number, payload: string): string | undefined {
    this.stderrBuffer = "";
    const bytes = encoder.encode(payload);
    const inputPtr = this.exports.spyglass_input(bytes.length);
    new Uint8Array(this.exports.memory.buffer, inputPtr, bytes.length).set(
      bytes
    );

    const status = this.exports.spyglass_call(op);
    const outPtr = this.exports.spyglass_output_ptr();
    const outLen = this.exports.spyglass_output_len();
    const text =
      outLen === 0
        ? ""
        : decoder.decode(
            new Uint8Array(this.exports.memory.buffer, outPtr, outLen)
          );

    if (status === STATUS_OK) {
      return text;
    }
    if (status === STATUS_MISSING) {
      return undefined;
    }
    throw new Error(
      text === "" ? `Spyglass WASM call ${op} failed (${status}).` : text
    );
  }
}
