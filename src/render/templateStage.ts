/**
 * Remotion template staging, source hashing, and node_modules caching.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import type { StorageRegistry } from "../storage/provider.js";
import type { RereelSpec, TemplateRef } from "../types.js";
import { EXIT_DEPENDENCY, EXIT_USAGE, RereelError, fastCopyFile, runProcess, sha256File } from "../utils.js";

export const ENTRY_CANDIDATES = ["src/index.ts", "src/index.tsx", "src/index.js", "src/Root.tsx"];

/** Hashes template source files (`package.json`, `remotion.config.*`, `src/**`). Excludes dynamic `public/media/`. */
export function computeTemplateSourceSha(templateDir: string): string {
  const root = resolve(templateDir);
  const digest = createHash("sha256");

  for (const name of readdirSync(root).sort()) {
    const full = join(root, name);
    if (statSync(full).isFile() && (name === "package.json" || name.startsWith("remotion.config"))) {
      digest.update(name + "\0");
      digest.update(readFileSync(full));
    }
  }

  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(root, full).replace(/\\/g, "/");
        digest.update(rel + "\0");
        digest.update(readFileSync(full));
      }
    }
  };

  walk(join(root, "src"));
  return digest.digest("hex");
}

export function detectTemplateEntry(templateDir: string, explicitEntry?: string): string {
  if (explicitEntry) {
    if (!existsSync(join(templateDir, explicitEntry))) {
      throw new RereelError(`Remotion entry not found: ${explicitEntry}`, EXIT_USAGE);
    }
    return explicitEntry;
  }
  for (const candidate of ENTRY_CANDIDATES) {
    if (existsSync(join(templateDir, candidate))) return candidate;
  }
  throw new RereelError(`Could not find Remotion entry in ${templateDir}`, EXIT_USAGE);
}

export function resolveRemotionBin(templateDir: string): string[] {
  const override = process.env.REREEL_REMOTION_BIN || process.env.TSURUGI_REMOTION_BIN;
  if (override) return [override];
  const local = join(resolve(templateDir), "node_modules", ".bin", "remotion");
  if (existsSync(local)) return [local];
  return ["npx", "remotion"];
}

function copyTree(src: string, dest: string, skipNames: Set<string>): void {
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const from = join(src, entry.name);
    const to = join(dest, entry.name);
    if (entry.isDirectory()) {
      copyTree(from, to, new Set());
    } else if (entry.isFile()) {
      fastCopyFile(from, to);
    }
  }
}

function findArchiveTemplate(dir: string): string | undefined {
  return [dir, join(dir, "remotion")].find((candidate) => existsSync(join(candidate, "package.json")));
}

export async function resolveTemplateDirectory(
  template: TemplateRef,
  reelDir: string,
  storage: StorageRegistry,
): Promise<string> {
  if (template.source === "local") {
    if (!template.path) {
      throw new RereelError("template.path is required when template.source === 'local'", EXIT_USAGE);
    }
    const dir = resolve(reelDir, template.path);
    if (!existsSync(join(dir, "package.json"))) {
      throw new RereelError(`Local template package.json not found: ${dir}`, EXIT_USAGE);
    }
    return dir;
  }

  if (template.source === "builtin") {
    const builtinRoots = [
      process.env.REREEL_TEMPLATES_DIR,
      join(homedir(), ".samurai", "templates", "remotion"),
    ].filter((p): p is string => Boolean(p));
    for (const root of builtinRoots) {
      const candidate = join(root, template.name);
      if (existsSync(join(candidate, "package.json"))) {
        return candidate;
      }
    }
    throw new RereelError(`Builtin template "${template.name}" not found`, EXIT_DEPENDENCY);
  }

  // source === "storage" (tar.gz archive)
  if (!template.uri) {
    throw new RereelError("template.uri is required when template.source === 'storage'", EXIT_USAGE);
  }
  const archiveSha = template.archiveSha256;
  if (archiveSha !== undefined && (typeof archiveSha !== "string" || !/^[a-f0-9]{64}$/i.test(archiveSha))) {
    throw new RereelError("template.archiveSha256 must contain 64 hexadecimal digits", EXIT_USAGE);
  }
  const expectedSha = archiveSha?.toLowerCase();
  const cacheRoot = join(homedir(), ".cache", "rereel", "templates");
  mkdirSync(cacheRoot, { recursive: true });
  const identity = `${template.provider ?? ""}:${template.uri}`;
  const key = createHash("sha256").update(expectedSha ? `${identity}:${expectedSha}` : identity).digest("hex").slice(0, 16);
  if (!expectedSha) {
    const cached = findArchiveTemplate(join(cacheRoot, `${template.name}-${key}`));
    if (cached) return cached;
  }

  const extractedDir = join(cacheRoot, `archive-${key}`);
  const cachedArchive = findArchiveTemplate(extractedDir);
  if (cachedArchive) return cachedArchive;

  const stagingDir = mkdtempSync(join(cacheRoot, "incoming-"));
  try {
    const archivePath = join(stagingDir, "template.tar.gz");
    const unpacked = join(stagingDir, "unpacked");
    const provider = storage.get(template.provider);
    await provider.resolve({ uri: template.uri, destPath: archivePath, expectedSha256: expectedSha });
    if (expectedSha && sha256File(archivePath) !== expectedSha) {
      throw new RereelError("Template archive SHA-256 does not match template.archiveSha256", EXIT_USAGE);
    }
    mkdirSync(unpacked);
    runProcess("tar", ["-xzf", archivePath, "-C", unpacked], { timeoutMs: 120_000 });
    const templateDir = findArchiveTemplate(unpacked);
    if (!templateDir) {
      throw new RereelError("Template archive must contain package.json in its root or remotion/", EXIT_USAGE);
    }
    try {
      renameSync(unpacked, extractedDir);
    } catch (error) {
      // Another build can publish a complete copy while this one is downloading.
      const concurrentCopy = findArchiveTemplate(extractedDir);
      if (concurrentCopy) return concurrentCopy;
      throw error;
    }
    return join(extractedDir, relative(unpacked, templateDir));
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

/**
 * Stages a template workspace with cached `node_modules`.
 */
export async function stageTemplateWorkspace(
  spec: RereelSpec,
  reelDir: string,
  storage: StorageRegistry,
  explicitTemplateDir?: string,
): Promise<{ workTemplateDir: string; sourceTemplateDir: string }> {
  if (explicitTemplateDir && spec.template?.archiveSha256 !== undefined) {
    throw new RereelError("--template-dir cannot override a template pinned by archive SHA-256", EXIT_USAGE);
  }
  const sourceTemplateDir = explicitTemplateDir
    ? resolve(explicitTemplateDir)
    : spec.template
      ? await resolveTemplateDirectory(spec.template, reelDir, storage)
      : (() => {
          throw new RereelError("No template specified in rereel.json or --template-dir", EXIT_USAGE);
        })();

  const workTemplateDir = join(reelDir, "build", "template");
  const skip = new Set(["node_modules", ".remotion", "out", "props"]);
  copyTree(sourceTemplateDir, workTemplateDir, skip);

  // Reuse node_modules from source template or global lockfile cache
  const destModules = join(workTemplateDir, "node_modules");
  if (!existsSync(destModules)) {
    const sourceModules = join(sourceTemplateDir, "node_modules");
    if (existsSync(sourceModules)) {
      const cpRes = runProcess("cp", ["-Rc", sourceModules, workTemplateDir], { allowFailure: true });
      if (cpRes.status !== 0) {
        runProcess("cp", ["-R", sourceModules, workTemplateDir]);
      }
    } else {
      const lockFile = join(workTemplateDir, "package-lock.json");
      const lockHash = existsSync(lockFile) ? sha256File(lockFile).slice(0, 16) : "nolock";
      const cacheDir = join(homedir(), ".cache", "rereel", "node_modules", `${spec.template?.name ?? "tpl"}-${lockHash}`);
      const cachedModules = join(cacheDir, "node_modules");
      if (!existsSync(cachedModules)) {
        runProcess("npm", [existsSync(lockFile) ? "ci" : "install", "--no-audit", "--no-fund"], {
          cwd: workTemplateDir,
          timeoutMs: 600_000,
        });
        mkdirSync(cacheDir, { recursive: true });
        runProcess("cp", ["-Rc", destModules, cacheDir], { allowFailure: true });
      } else {
        const cpRes = runProcess("cp", ["-Rc", cachedModules, workTemplateDir], { allowFailure: true });
        if (cpRes.status !== 0) {
          runProcess("cp", ["-R", cachedModules, workTemplateDir]);
        }
      }
    }
  }

  return { workTemplateDir, sourceTemplateDir };
}

/** Copies hydrated bundle media into the staged Remotion public directory. */
export function stageTemplateMedia(reelDir: string, workTemplateDir: string): void {
  const mediaSrc = join(reelDir, "media");
  if (existsSync(mediaSrc)) {
    copyTree(mediaSrc, join(workTemplateDir, "public", "media"), new Set());
  }
}
