import { statSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { StorageRegistry } from "../storage/provider.js";
import type { LockedAsset, RereelLock } from "../types.js";
import { EXIT_USAGE, RereelError, detectMediaKind, fastCopyFile, fileByteSize, probeMedia, sha256File } from "../utils.js";

function resolveCandidateFile(raw: string, searchBases: string[]): string | null {
  if (isAbsolute(raw)) {
    return statSync(raw, { throwIfNoEntry: false })?.isFile() ? resolve(raw) : null;
  }
  for (const base of searchBases) {
    const candidate = resolve(base, raw);
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return null;
}

function slugFileName(absPath: string, sha: string): string {
  const ext = extname(absPath).toLowerCase();
  const stem = basename(absPath, ext)
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "asset";
  return `media/${stem}_${sha.slice(0, 8)}${ext}`;
}

interface MediaLockerOptions {
  reelDir: string;
  existingLock: RereelLock;
  searchBases: string[];
  templateDir?: string;
  knownUris?: Record<string, string>;
  providerName?: string;
  tags?: string;
  keepLocalMedia?: boolean;
  storage: StorageRegistry;
}

export function createMediaLocker({
  reelDir, existingLock, searchBases, templateDir, knownUris: rawKnownUris, providerName, tags, keepLocalMedia, storage,
}: MediaLockerOptions) {
  const provider = storage.get(providerName);
  const existingBySha = new Map<string, { relPath: string; entry: LockedAsset }>();
  for (const [relPath, entry] of Object.entries(existingLock.items)) {
    existingBySha.set(entry.sha256, { relPath, entry });
  }
  const knownUris = new Map(Object.entries(rawKnownUris ?? {}).map(([path, uri]) => [resolve(path), uri]));
  const templatePublicDir = templateDir ? resolve(templateDir, "public") : undefined;
  const lockItems: Record<string, LockedAsset> = Object.create(null);
  let storedCount = 0;
  let templateCount = 0;

  async function lockFile(rawRef: string, required = false): Promise<string> {
    const abs = resolveCandidateFile(rawRef, searchBases);
    if (!abs) {
      // Keep reference untouched if it already exists in existingLock
      if (Object.hasOwn(existingLock.items, rawRef)) {
        lockItems[rawRef] = existingLock.items[rawRef];
        return rawRef;
      }
      if (required) throw new RereelError(`Asset file not found: ${rawRef}`, EXIT_USAGE);
      return rawRef;
    }

    const sha = sha256File(abs);
    const previous = Object.hasOwn(existingLock.items, rawRef) ? existingLock.items[rawRef] : undefined;
    if (previous?.source === "template" && previous.sha256 === sha) {
      const templateFile = templateDir && previous.templateRel
        ? resolveCandidateFile(previous.templateRel, [resolve(templateDir)])
        : null;
      // Keep a hydrated template asset at its original path when the bytes still match.
      if (!templateDir || (templateFile && sha256File(templateFile) === sha)) {
        if (!lockItems[rawRef]) templateCount++;
        lockItems[rawRef] = previous;
        return rawRef;
      }
    }

    const bytes = fileByteSize(abs);
    const kind = detectMediaKind(abs);

    // Check if file lives inside template public/ (e.g., fonts/catalog assets)
    if (templatePublicDir && abs.startsWith(templatePublicDir + "/")) {
      const templateRel = relative(resolve(templateDir!), abs).replace(/\\/g, "/");
      // Only treat as template-static if it is under fonts/ or sfx/ or sample/
      if (/^public\/(fonts|sfx|sample)\//.test(templateRel)) {
        const relKey = relative(templatePublicDir, abs).replace(/\\/g, "/");
        if (!lockItems[relKey]) {
          lockItems[relKey] = {
            source: "template",
            templateRel,
            sha256: sha,
            bytes,
            kind,
          };
          templateCount++;
        }
        return relKey;
      }
    }

    const prev = existingBySha.get(sha);
    if (prev && prev.entry.source === "storage" && prev.entry.uri) {
      lockItems[prev.relPath] = prev.entry;
      if (keepLocalMedia !== false) {
        fastCopyFile(abs, join(reelDir, prev.relPath));
      }
      return prev.relPath;
    }

    const relKey = slugFileName(abs, sha);
    let uri = knownUris.get(abs);
    if (!uri) {
      uri = await provider.store({
        localPath: abs,
        sha256: sha,
        kind,
        tags: tags,
      });
      storedCount++;
    }

    let probeMeta: Partial<LockedAsset> = {};
    if (kind === "video" || kind === "audio" || kind === "image") {
      try {
        const info = probeMedia(abs);
        probeMeta = {
          ...(info.durationSec !== undefined ? { durationSec: Math.round(info.durationSec * 10000) / 10000 } : {}),
          ...(info.width !== undefined ? { width: info.width } : {}),
          ...(info.height !== undefined ? { height: info.height } : {}),
          ...(info.fps !== undefined ? { fps: info.fps } : {}),
          ...(info.vfr ? { vfr: true } : {}),
        };
      } catch {
        // Non-fatal probe skip for exotic formats
      }
    }

    const entry: LockedAsset = {
      source: "storage",
      provider: provider.name,
      uri,
      sha256: sha,
      bytes,
      kind,
      ...probeMeta,
    };
    lockItems[relKey] = entry;
    existingBySha.set(sha, { relPath: relKey, entry });

    if (keepLocalMedia !== false) {
      fastCopyFile(abs, join(reelDir, relKey));
    }
    return relKey;
  }

  return {
    lockFile,
    items: lockItems,
    get storedCount() { return storedCount; },
    get templateCount() { return templateCount; },
  };
}
