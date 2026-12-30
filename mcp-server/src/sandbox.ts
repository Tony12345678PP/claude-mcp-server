import path from 'node:path';
import fs from 'node:fs';

/**
 * Path sandbox: every operation must stay inside the vault root.
 * Checks every path component with lstat so neither existing nor dangling
 * symlinks can escape the vault root.
 */
export class Sandbox {
  private readonly root: string;

  constructor(root: string) {
    this.root = fs.realpathSync(root);
  }

  private isInsideRoot(target: string): boolean {
    return target === this.root || target.startsWith(this.root + path.sep);
  }

  /** Resolve a vault-relative path and verify it stays inside the root. */
  resolve(relPath: string): string {
    if (typeof relPath !== 'string' || relPath.includes('\0')) throw new Error('Invalid path');
    if (relPath === '' || relPath === '.') return this.root;
    if (path.isAbsolute(relPath)) throw new Error('Absolute paths are not allowed');
    const normalized = path.normalize(path.join(this.root, relPath));
    if (!this.isInsideRoot(normalized)) {
      throw new Error('Path escapes the vault');
    }

    // Walk every component from root downward with lstatSync so dangling symlinks
    // are never skipped (fs.existsSync returns false for dangling symlinks).
    const relFromRoot = path.relative(this.root, normalized);
    const segments = relFromRoot ? relFromRoot.split(path.sep).filter(Boolean) : [];
    let current = this.root;
    let idx = 0;
    for (; idx < segments.length; idx++) {
      const nextPath = path.join(current, segments[idx]);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(nextPath);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
          break; // remaining segments do not exist yet; parent chain is already verified
        }
        throw err;
      }
      if (lst.isSymbolicLink()) {
        let resolved: string;
        try {
          resolved = fs.realpathSync(nextPath);
        } catch {
          throw new Error('Dangling symlinks are not allowed inside the vault');
        }
        if (!this.isInsideRoot(resolved)) {
          throw new Error('Path resolves outside the vault');
        }
        current = resolved;
      } else {
        current = nextPath;
      }
    }

    const finalPath = idx < segments.length ? path.normalize(path.join(current, ...segments.slice(idx))) : current;
    if (!this.isInsideRoot(finalPath)) {
      throw new Error('Path resolves outside the vault');
    }
    return finalPath;
  }

  toRelative(abs: string): string {
    return path.relative(this.root, abs).split(path.sep).join('/');
  }
}
