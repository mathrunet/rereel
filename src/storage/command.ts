/**
 * Generic external CLI command storage provider.
 * Enables seamless integration with any asset database (e.g. Samurai Asset DB, DVC, custom internal registries)
 * without hardcoding backend dependencies into `@mathrunet/rereel`.
 */
import { existsSync } from "node:fs";
import type { StorageProviderConfig } from "../types.js";
import { EXIT_COMMAND, EXIT_USAGE, RereelError, fastCopyFile, runProcess } from "../utils.js";
import type { ResolveAssetOptions, StorageProvider, StoreAssetOptions } from "./provider.js";

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function interpolate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, key: string) => {
    const val = vars[key];
    return val !== undefined ? shellQuote(val) : "";
  });
}

function parseLastJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.trim().split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      continue;
    }
  }
  try {
    const parsed = JSON.parse(stdout);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore
  }
  return null;
}

export class CommandStorageProvider implements StorageProvider {
  readonly name: string;
  private readonly resolveCommand?: string;
  private readonly storeCommand?: string;
  private readonly defaultTags: string;

  constructor(name: string, cfg: StorageProviderConfig) {
    this.name = name;
    this.resolveCommand = cfg.resolveCommand;
    this.storeCommand = cfg.storeCommand;
    this.defaultTags = cfg.defaultTags ?? "rereel";
  }

  async store(options: StoreAssetOptions): Promise<string> {
    if (!this.storeCommand) {
      throw new RereelError(`Command provider "${this.name}" does not define storeCommand`, EXIT_USAGE);
    }
    const cmd = interpolate(this.storeCommand, {
      path: options.localPath,
      kind: options.kind,
      sha256: options.sha256,
      tags: options.tags ?? this.defaultTags,
    });
    const res = runProcess("/bin/sh", ["-c", cmd], { timeoutMs: 300_000 });
    const json = parseLastJson(res.stdout);
    if (json) {
      const uri = (json.uri ?? json.asset_uri) as string | undefined;
      if (uri) return uri;
      const id = (json.id ?? json.asset_id) as string | undefined;
      if (id) return id.includes("://") ? id : `asset://${id}`;
    }
    const plain = res.stdout.trim().split(/\r?\n/).pop()?.trim();
    if (!plain) {
      throw new RereelError(`storeCommand returned empty URI for ${options.localPath}`, EXIT_COMMAND);
    }
    return plain;
  }

  async resolve(options: ResolveAssetOptions): Promise<void> {
    if (!this.resolveCommand) {
      throw new RereelError(`Command provider "${this.name}" does not define resolveCommand`, EXIT_USAGE);
    }
    const cmd = interpolate(this.resolveCommand, {
      uri: options.uri,
      dest: options.destPath,
      sha256: options.expectedSha256 ?? "",
    });
    const res = runProcess("/bin/sh", ["-c", cmd], { timeoutMs: 300_000 });
    if (existsSync(options.destPath)) {
      return;
    }
    const json = parseLastJson(res.stdout);
    const localPath = (json?.localPath ?? json?.local_path ?? json?.path) as string | undefined;
    if (localPath && existsSync(localPath)) {
      fastCopyFile(localPath, options.destPath);
      return;
    }
    const lastLine = res.stdout.trim().split(/\r?\n/).pop()?.trim();
    if (lastLine && existsSync(lastLine)) {
      fastCopyFile(lastLine, options.destPath);
      return;
    }
    throw new RereelError(`resolveCommand did not produce a valid file for ${options.uri}`, EXIT_COMMAND, {
      stdout: res.stdout.slice(-500),
    });
  }
}
