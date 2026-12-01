import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { execFileSync } from 'node:child_process';

const GITHUB_URL_REGEX = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i;

export function isGitHubUrl(input: string): boolean {
  return GITHUB_URL_REGEX.test((input || '').trim());
}

export interface ResolvedRepoInput {
  localPath: string;
  clonedFrom?: string;
}

/**
 * Resolves either a local directory path or a public GitHub URL.
 * GitHub URLs are shallow-cloned (--depth 1) into a local cache directory
 * using execFileSync (no shell interpolation) and never executed.
 */
export function resolveRepositoryInput(input: string): ResolvedRepoInput {
  const trimmed = (input || '').trim();
  const match = trimmed.match(GITHUB_URL_REGEX);

  if (!match) {
    return { localPath: path.resolve(trimmed) };
  }

  const owner = match[1];
  const repo = match[2];
  const cleanUrl = `https://github.com/${owner}/${repo}.git`;

  const cacheRoot = path.join(os.tmpdir(), 'repopulse-clones');
  if (!fs.existsSync(cacheRoot)) {
    fs.mkdirSync(cacheRoot, { recursive: true });
  }

  const targetDir = path.join(cacheRoot, `${owner}__${repo}`);

  if (fs.existsSync(path.join(targetDir, '.git'))) {
    try {
      execFileSync('git', ['-C', targetDir, 'pull', '--ff-only'], {
        stdio: 'pipe',
        timeout: 20000
      });
    } catch {
      // If offline or diverged, still scan the cached clone
    }
    return { localPath: targetDir, clonedFrom: cleanUrl };
  }

  if (fs.existsSync(targetDir)) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  execFileSync('git', ['clone', '--depth', '1', cleanUrl, targetDir], {
    stdio: 'pipe',
    timeout: 45000
  });

  return { localPath: targetDir, clonedFrom: cleanUrl };
}
