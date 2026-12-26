// One migration for the shared statistics history. The installation directory
// is only used to discover the first 0.0.7 cutoff, never as a persistence key.
import { linkSync, lstatSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const modulePath = fileURLToPath(import.meta.url);
const normalize = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
const valid = (value, now) => Number.isSafeInteger(value) && value > 0 && value <= now;

export function installationPeriod(root, version, now = Date.now()) {
  const name = 'qoder-tokenless-win-ru';
  // Qoder 1.1.x: <profile>/plugins/cache/<source>/<plugin>/<version>.
  const cache = path.resolve(root, '../../..');
  const plugins = path.dirname(cache);
  if (path.basename(cache) === 'cache' && path.basename(plugins) === 'plugins' &&
      path.basename(path.dirname(root)) === name && path.basename(root) === version) {
    try {
      const registry = JSON.parse(readFileSync(path.join(plugins, 'installed_plugins_v2.json'), 'utf8').replace(/^\uFEFF/, ''));
      let latest = 0;
      if (registry?.version === 2) for (const [key, entries] of Object.entries(registry.plugins ?? {})) {
        if (key.split('@')[0] !== name || !Array.isArray(entries)) continue;
        for (const entry of entries) {
          if (entry?.version !== version || typeof entry.installPath !== 'string' || !path.isAbsolute(entry.installPath) ||
              normalize(entry.installPath) !== normalize(root) || typeof entry.installedAt !== 'string') continue;
          const ms = Date.parse(entry.installedAt);
          if (valid(ms, now)) latest = Math.max(latest, ms);
        }
      }
      if (latest) return { sinceMs: latest, source: 'qoder' };
    } catch { /* detached and temporarily unavailable registries use local file creation */ }
  }
  // A fresh manual extraction gets a new creation time even when the ZIP
  // preserves old mtimes. This file is new to this edition. Never use the
  // dashboard launch time: it would reset totals at every restart.
  const created = Math.floor(statSync(path.join(root, 'mcp', 'install-period.mjs')).birthtimeMs);
  if (!valid(created, now)) throw new Error('Не удалось определить начало статистики этой версии; распакуйте плагин в новый отдельный каталог.');
  return { sinceMs: created, source: 'file-created' };
}

export function currentInstallation(version) {
  return installationPeriod(path.resolve(path.dirname(modulePath), '..'), version);
}

const migration = '0.0.7';
const filename = 'statistics-origin.json';
function loadOrigin(file) {
  let info;
  try { info = lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const invalid = new Error('Файл начала статистики повреждён; восстановите statistics-origin.json из резервной копии — автоматического сброса не будет.');
  if (!info.isFile() || info.size > 1024) throw invalid;
  let data;
  try { data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw invalid; }
  if (data?.schema !== 1 || data.version !== migration || !valid(data.sinceMs, Date.now()) ||
      !['qoder', 'file-created'].includes(data.source)) throw invalid;
  return { sinceMs: data.sinceMs, source: data.source, version: migration };
}

export function statisticsOrigin(dir) {
  const file = path.join(dir, filename);
  const found = loadOrigin(file);
  if (found) return found;
  const manifest = new URL('../.qoder-plugin/plugin.json', import.meta.url);
  const version = JSON.parse(readFileSync(manifest, 'utf8').replace(/^\uFEFF/, '')).version;
  // Users who skip this edition must retain their existing history, too.
  if (version !== migration) return { sinceMs: 0, source: 'history' };
  const origin = { ...currentInstallation(version), version };
  mkdirSync(dir, { recursive: true });
  // Publish a complete file atomically and without replacing another process's
  // choice. Windows NTFS supports same-directory hard links. No lock timeout.
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify({ schema: 1, ...origin }) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    try { linkSync(tmp, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
  } finally {
    try { unlinkSync(tmp); } catch { /* a stale staging file cannot become the origin */ }
  }
  const winner = loadOrigin(file);
  if (!winner) throw new Error('Начало статистики не сохранено; проверьте каталог данных.');
  return winner;
}

// A hook may run before the dashboard is ever opened. Never let registration
// failures prevent a tool response; the statistics endpoint reports them.
export function registerHookOrigin() {
  const dir = process.env.TOKENLESS_DATA_DIR || path.join(os.userInfo().homedir || os.homedir(), '.tokenless');
  if (!path.isAbsolute(dir) || path.parse(dir).root === path.resolve(dir) || /^[/\\]{2}/.test(dir) ||
      dir.split(/[/\\]/).includes('..')) return;
  statisticsOrigin(dir);
}
