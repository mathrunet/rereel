/**
 * Pluggable StorageProvider interface and factory.
 * Keeps @mathrunet/rereel completely independent of any specific asset backend.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { MediaKind, StorageConfig, StorageProviderConfig } from "../types.js";
import { EXIT_USAGE, RereelError, readJsonFile } from "../utils.js";
import { CommandStorageProvider } from "./command.js";
import { HttpStorageProvider } from "./http.js";
import { LocalCacheStorageProvider } from "./localCache.js";
import { S3CompatibleStorageProvider } from "./s3Compatible.js";

export interface StoreAssetOptions {
  localPath: string;
  sha256: string;
  kind: MediaKind;
  tags?: string;
}

export interface ResolveAssetOptions {
  uri: string;
  destPath: string;
  expectedSha256?: string;
}

export interface StorageProvider {
  readonly name: string;
  /** Upload/store a local asset and return its canonical URI. */
  store(options: StoreAssetOptions): Promise<string>;
  /** Fetch/copy an asset identified by URI to destPath. */
  resolve(options: ResolveAssetOptions): Promise<void>;
}

export function defaultStorageConfig(): StorageConfig {
  return {
    defaultProvider: "local-cache",
    providers: {
      "local-cache": {
        type: "local-cache",
        cacheDir: join(homedir(), ".cache", "rereel", "cas"),
      },
      http: {
        type: "http",
      },
    },
  };
}

export function loadStorageConfig(configPath?: string, cwd = process.cwd()): StorageConfig {
  const candidates = [
    configPath,
    process.env.REREEL_STORAGE_CONFIG,
    join(cwd, "rereel.storage.json"),
    join(homedir(), ".config", "rereel", "storage.json"),
  ].filter((p): p is string => Boolean(p));

  const base = defaultStorageConfig();
  for (const candidate of candidates) {
    const abs = resolve(candidate);
    if (existsSync(abs)) {
      const loaded = readJsonFile<Partial<StorageConfig>>(abs);
      return {
        defaultProvider: loaded.defaultProvider ?? base.defaultProvider,
        providers: {
          ...base.providers,
          ...(loaded.providers ?? {}),
        },
      };
    }
  }
  return base;
}

export function createStorageProvider(name: string, cfg: StorageProviderConfig): StorageProvider {
  switch (cfg.type) {
    case "local-cache":
      return new LocalCacheStorageProvider(name, cfg);
    case "s3":
      return new S3CompatibleStorageProvider(name, cfg);
    case "http":
      return new HttpStorageProvider(name, cfg);
    case "command":
      return new CommandStorageProvider(name, cfg);
    default:
      throw new RereelError(`Unsupported storage provider type: ${String((cfg as { type?: unknown }).type)}`, EXIT_USAGE);
  }
}

export class StorageRegistry {
  private readonly config: StorageConfig;
  private readonly instances = new Map<string, StorageProvider>();

  constructor(config: StorageConfig) {
    this.config = config;
  }

  get defaultProviderName(): string {
    return this.config.defaultProvider;
  }

  get(name?: string): StorageProvider {
    const key = name || this.config.defaultProvider;
    const cached = this.instances.get(key);
    if (cached) return cached;
    const cfg = this.config.providers[key];
    if (!cfg) {
      throw new RereelError(`Unknown storage provider: ${key}`, EXIT_USAGE, {
        available: Object.keys(this.config.providers),
      });
    }
    const provider = createStorageProvider(key, cfg);
    this.instances.set(key, provider);
    return provider;
  }
}
