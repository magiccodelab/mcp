import {
  chmod,
  link,
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { DaemonToClientMethods } from "@/contracts";
import type { RpcHandlers } from "@/utils/rpc";

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".md": "text/markdown",
  ".zip": "application/zip",
};

/**
 * Ensures `dir` exists with optional permissions. When `dirMode === 0o700`,
 * rejects symlinks and directories owned by another user to protect private exports.
 */
async function ensureOutputDir(dir: string, dirMode?: number): Promise<void> {
  if (dirMode === undefined) {
    await mkdir(dir, { recursive: true });
    return;
  }
  try {
    const stats = await lstat(dir);
    if (dirMode === 0o700) {
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        throw new Error(
          `Unsafe output directory (not a real directory): ${dir}`,
        );
      }
      if (
        typeof process.getuid === "function" &&
        stats.uid !== process.getuid()
      ) {
        throw new Error(`Unsafe output directory (wrong owner): ${dir}`);
      }
    }
    await chmod(dir, dirMode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
    await mkdir(dir, { recursive: true, mode: dirMode });
    await chmod(dir, dirMode);
  }
}

/**
 * The daemon's `readFile` / `writeFile` (for `upload`, and `screenshot --path`, `pdf`, `download`, `--path`, `--save`). Any path on the machine works, as for the shell commands the agent runs with the user's permissions: `~` is the home directory, and relative paths resolve against the first of the AI app's MCP roots (its working directory when it has none)
 */
export function createFileAccess(
  roots: () => Promise<string[]>,
  home: string = homedir(),
): RpcHandlers<DaemonToClientMethods> {
  async function resolveFile(file: string): Promise<string> {
    if (!file || !file.trim()) {
      throw new Error("File path cannot be empty");
    }
    if (file === "~" || file.startsWith("~/") || file.startsWith("~\\")) {
      return path.join(home, file.slice(1));
    }
    if (path.isAbsolute(file)) {
      return path.normalize(file);
    }
    const [base = process.cwd()] = await roots();
    return path.resolve(base, file);
  }

  return {
    async readFile({ path: file }) {
      const absolute = await resolveFile(file);
      const data = await readFile(absolute);
      return {
        name: path.basename(absolute),
        mimeType:
          MIME_TYPES[path.extname(absolute).toLowerCase()] ??
          "application/octet-stream",
        base64: data.toString("base64"),
      };
    },
    async writeFile({ path: file, base64, exclusive, mode, dirMode }) {
      const absolute = await resolveFile(file);
      const dir = path.dirname(absolute);
      await ensureOutputDir(dir, dirMode);
      const data = Buffer.from(base64, "base64");
      const tempPath = path.join(
        dir,
        `.${path.basename(absolute)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      await writeFile(tempPath, data, {
        flag: "wx",
        ...(mode !== undefined ? { mode } : {}),
      });
      if (mode !== undefined) {
        await chmod(tempPath, mode);
      }
      try {
        if (exclusive) {
          try {
            await link(tempPath, absolute);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code === "EEXIST") throw error;
            // Fallback on filesystems without hard-link support
            await writeFile(absolute, data, {
              flag: "wx",
              ...(mode !== undefined ? { mode } : {}),
            });
            if (mode !== undefined) {
              await chmod(absolute, mode);
            }
          }
          await unlink(tempPath).catch(() => {});
        } else {
          await rename(tempPath, absolute);
        }
      } catch (error) {
        await unlink(tempPath).catch(() => {});
        throw error;
      }
      return { path: absolute };
    },
  };
}
