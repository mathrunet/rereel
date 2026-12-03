/**
 * Content-addressed local cache storage provider (`cas://<sha256><ext>`).
 */
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import type { StorageProviderConfig } from "../types.js";
import { EXIT_FAIL, RereelError, fastCopyFile } from "../utils.js";
import type { ResolveAssetOptions, StorageProvider, StoreAssetOptions } from "./provider.js";

export class LocalCacheStorageProvider implements StorageProvider {
  readonly name: string;
  private readonly cacheDir: string;

  constructor(name: string, cfg: StorageProviderConfig) {
    this.name = name;
    this.cacheDir = cfg.cacheDir ?? join(homedir(), ".cache", "rereel", "cas");
  }

  private objectPath(key: string): string {
    const clean = key.replace(/^cas:\/\//, "");
    const prefix = clean.slice(0, 2);
    return join(this.cacheDir, prefix, clean);
  }

  async store(options: StoreAssetOptions): Promise<string> {
    const ext = extname(options.localPath).toLowerCase();
    const key = `${options.sha256}${ext}`;
    const dest = this.objectPath(key);
    mkdirSync(this.cacheDir, { recursive: true });
    if (!existsSync(dest)) {
      fastCopyFile(options.localPath, dest);
    }
    return `cas://${key}`;
  }

  async resolve(options: ResolveAssetOptions): Promise<void> {
    const src = this.objectPath(options.uri);
    if (!existsSync(src)) {
      throw new RereelError(`Asset not found in local cache: ${options.uri} (${src})`, EXIT_FAIL);
    }
    fastCopyFile(src, options.destPath);
  }
}
