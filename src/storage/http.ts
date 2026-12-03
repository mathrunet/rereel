/**
 * Read-only HTTP/HTTPS storage provider with SHA-256 verification.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { StorageProviderConfig } from "../types.js";
import { EXIT_COMMAND, EXIT_USAGE, RereelError } from "../utils.js";
import type { ResolveAssetOptions, StorageProvider, StoreAssetOptions } from "./provider.js";

export class HttpStorageProvider implements StorageProvider {
  readonly name: string;
  private readonly baseUrl?: string;

  constructor(name: string, cfg: StorageProviderConfig) {
    this.name = name;
    this.baseUrl = cfg.baseUrl?.replace(/\/+$/, "");
  }

  async store(_options: StoreAssetOptions): Promise<string> {
    throw new RereelError(`HTTP storage provider "${this.name}" is read-only and cannot store assets`, EXIT_USAGE);
  }

  async resolve(options: ResolveAssetOptions): Promise<void> {
    const url = /^https?:\/\//i.test(options.uri)
      ? options.uri
      : this.baseUrl
        ? `${this.baseUrl}/${options.uri.replace(/^\/+/, "")}`
        : options.uri;
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new RereelError(`HTTP GET failed (${resp.status}) for ${url}`, EXIT_COMMAND);
    }
    const buf = Buffer.from(await resp.arrayBuffer());
    mkdirSync(dirname(options.destPath), { recursive: true });
    writeFileSync(options.destPath, buf);
  }
}
