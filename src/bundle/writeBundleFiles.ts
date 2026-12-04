import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function bundleJson(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}

/** 素材の保存中に別の処理が行った変更を検出する。 */
export function snapshotBundleFiles(paths: string[]) {
  const read = (path: string) => existsSync(path) ? readFileSync(path) : undefined;
  const original = paths.map((path) => ({ path, data: read(path) }));
  return {
    isCurrent: () => original.every(({ path, data }) => {
      const current = read(path);
      return data && current ? data.equals(current) : data === current;
    }),
  };
}

/** 一時ファイルをすべて用意してから、バンドル内のファイルを置き換える。 */
export function writeBundleFiles(files: Map<string, Buffer | string>): void {
  const id = randomUUID();
  const staged: Array<{ path: string; next: string; backup?: string }> = [];
  let committed = 0;
  try {
    for (const [path, data] of files) {
      mkdirSync(dirname(path), { recursive: true });
      const entry = { path, next: `${path}.${id}.new`, backup: existsSync(path) ? `${path}.${id}.bak` : undefined };
      staged.push(entry);
      if (entry.backup) copyFileSync(path, entry.backup);
      writeFileSync(entry.next, data, { flag: "wx" });
    }
    for (const { path, next } of staged) {
      renameSync(next, path);
      committed++;
    }
  } catch (error) {
    const rollbackErrors: unknown[] = [];
    for (const entry of staged.slice(0, committed).reverse()) {
      try {
        if (entry.backup) renameSync(entry.backup, entry.path);
        else rmSync(entry.path);
      } catch (rollbackError) {
        rollbackErrors.push(rollbackError);
        entry.backup = undefined; // 復旧用にバックアップを残す。
      }
    }
    if (rollbackErrors.length) throw new AggregateError([error, ...rollbackErrors], "Could not restore bundle files");
    throw error;
  } finally {
    for (const { next, backup } of staged) {
      rmSync(next, { force: true });
      if (backup) rmSync(backup, { force: true });
    }
  }
}
