/**
 * Update notice for the stdio MCP server.
 *
 * An outdated install keeps working against whatever it was built for — when the API host moved
 * (v1.3.7), every older install silently got 503s and nobody was told to update. On start we look
 * up the latest published version (non-blocking, at most once a day) and, if this install is behind,
 * the first tool result of the session carries a one-line notice after its normal content.
 * The same line goes to stderr.
 *
 * Off with AINOTE_NO_UPDATE_CHECK=1 (also off under NODE_ENV=test and CI).
 */
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_NAME = '@ainote/mcp';
const REGISTRY_URL = `https://registry.npmjs.org/${PACKAGE_NAME.replace('/', '%2F')}/latest`;
const DAY_MS = 24 * 60 * 60 * 1000;
// Strict: the version is printed into a tool result, so nothing but a plain semver gets through.
const VERSION_RE = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-([0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*))?$/;

let cachedOwnVersion;
export function getOwnVersion() {
  if (cachedOwnVersion) return cachedOwnVersion;
  try {
    const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    cachedOwnVersion = JSON.parse(readFileSync(pkgPath, 'utf8')).version || '0.0.0';
  } catch {
    cachedOwnVersion = '0.0.0';
  }
  return cachedOwnVersion;
}

function parse(version) {
  if (typeof version !== 'string' || version.length > 64) return null;
  const match = VERSION_RE.exec(version.trim());
  if (!match) return null;
  return { nums: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split('.') : null };
}

export function isVersion(value) {
  return parse(value) !== null;
}

function comparePrerelease(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === undefined) return -1;
    if (b[i] === undefined) return 1;
    const na = /^\d+$/.test(a[i]), nb = /^\d+$/.test(b[i]);
    if (na && nb) {
      const d = Number(a[i]) - Number(b[i]);
      if (d !== 0) return d < 0 ? -1 : 1;
    } else if (na !== nb) {
      return na ? -1 : 1;  // numeric identifiers sort before alphanumeric ones (semver §11)
    } else if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return 0;
}

/** -1 if a < b, 0 if equal, 1 if a > b, null if either is not a version. A prerelease sorts before its release. */
export function compareVersions(a, b) {
  const pa = parse(a), pb = parse(b);
  if (!pa || !pb) return null;
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return comparePrerelease(pa.pre, pb.pre);
}

export function updateCheckDisabled(env = process.env) {
  return env.AINOTE_NO_UPDATE_CHECK === '1' || env.NODE_ENV === 'test' || Boolean(env.CI);
}

export function defaultCachePath(env = process.env) {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length > 0 ? env.XDG_CONFIG_HOME : path.join(os.homedir(), '.config');
  return path.join(base, 'ainote', 'update-check.json');
}

async function readCache(cachePath) {
  try {
    const data = JSON.parse(await readFile(cachePath, 'utf8'));
    if (!Number.isFinite(data?.checkedAt)) return null;
    return { checkedAt: data.checkedAt, latest: isVersion(data.latest) ? data.latest : null };
  } catch {
    return null;
  }
}

async function writeCache(cachePath, data) {
  try {
    await mkdir(path.dirname(cachePath), { recursive: true });
    // Write-then-rename so a concurrent reader never sees half a file.
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await rename(tmp, cachePath);
  } catch { /* a cache we cannot write only means we ask again next start */ }
}

async function fetchLatest(fetchImpl, timeoutMs, signal) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const timer = setTimeout(onAbort, timeoutMs);
  timer.unref?.();  // never keep the process alive for an update check
  try {
    const response = await fetchImpl(REGISTRY_URL, { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!response.ok) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      return null;
    }
    const body = await response.json();
    return isVersion(body?.version) ? body.version.trim() : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

/**
 * Resolve {current, latest, outdated}. Never throws; latest is null when unknown.
 * The registry is asked at most once per ttl — a failed lookup is recorded too, keeping the last known version.
 */
export async function checkForUpdate({
  current = getOwnVersion(),
  fetchImpl = globalThis.fetch,
  cachePath = defaultCachePath(),
  now = Date.now(),
  ttlMs = DAY_MS,
  timeoutMs = 3000,
  signal
} = {}) {
  const cache = await readCache(cachePath);
  let latest = cache?.latest ?? null;
  if (!(cache && now - cache.checkedAt < ttlMs) && typeof fetchImpl === 'function' && !signal?.aborted) {
    const fetched = await fetchLatest(fetchImpl, timeoutMs, signal);
    if (fetched) latest = fetched;
    if (!signal?.aborted) await writeCache(cachePath, { latest, checkedAt: now });
  }
  return { current, latest, outdated: Boolean(latest) && compareVersions(current, latest) === -1 };
}

export function formatUpdateNotice({ current, latest }) {
  return `AI Note MCP update available: ${current} → ${latest}. ` +
    `Older versions can stop working when the service changes. ` +
    `To update: npm install -g ${PACKAGE_NAME}@latest (or npx -y ${PACKAGE_NAME}@latest), then restart the MCP client.`;
}

/**
 * Start a background check and return a one-shot notice source for the server.
 * take(maxWaitMs) waits at most maxWaitMs for the check on its first use, then returns the notice
 * once if this install is behind, otherwise null. cancel() stops a pending lookup (on shutdown).
 */
export function startUpdateNotice({ env = process.env, log = (line) => process.stderr.write(`${line}\n`), ...options } = {}) {
  if (updateCheckDisabled(env)) return { take: async () => null, cancel: () => {}, ready: Promise.resolve(null) };
  const controller = new AbortController();
  let notice = null;
  let delivered = false;
  let settled = false;
  const ready = checkForUpdate({ ...options, signal: controller.signal }).then((result) => {
    if (result.outdated && !controller.signal.aborted) {
      notice = formatUpdateNotice(result);
      log(`[ainote-mcp] ${notice}`);
    }
    return result;
  }).catch(() => null).finally(() => { settled = true; });
  return {
    ready,
    cancel: () => controller.abort(),
    async take(maxWaitMs = 1000) {
      if (delivered) return null;
      if (!settled && maxWaitMs > 0) {
        let timer;
        await Promise.race([ready, new Promise((resolve) => { timer = setTimeout(resolve, maxWaitMs); timer.unref?.(); })]);
        clearTimeout(timer);
      }
      if (!notice || delivered) return null;
      delivered = true;
      return notice;
    }
  };
}
