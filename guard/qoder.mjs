import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import {
  constants, copyFileSync, cpSync, createReadStream, existsSync, lstatSync, mkdirSync,
  readFileSync, realpathSync, renameSync, writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { patchWorker } from './patch.mjs';

const editions = [
  { exe: 'Qoder.exe', sdk: 'qoder-agent-sdk' },
  { exe: 'Qoder CN.exe', sdk: 'qoder-cn-agent-sdk' },
];
const archive = path.join('resources', 'app.asar');
const runtimeFiles = new Set([
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll',
  'dxil.dll', 'ffmpeg.dll', 'icudtl.dat', 'libEGL.dll', 'libGLESv2.dll', 'LICENSE.electron.txt',
  'LICENSES.chromium.html', 'resources.pak', 'snapshot_blob.bin', 'v8_context_snapshot.bin',
  'vk_swiftshader_icd.json', 'vk_swiftshader.dll', 'vulkan-1.dll',
]);
const usage = 'node guard/qoder.mjs prepare|verify|launch <каталог установки> <каталог отдельной копии>\n' +
  'node guard/qoder.mjs run <каталог установки> [параметры Worker...]';

function checked(location) {
  const absolute = path.resolve(location);
  const real = realpathSync.native(absolute);
  if (path.relative(real, absolute) || lstatSync(absolute).isSymbolicLink()) {
    throw new Error('Отказ: символическая ссылка или junction ' + absolute);
  }
  return real;
}

function installation(location) {
  const root = checked(location);
  const found = editions.filter(({ exe }) => existsSync(path.join(root, exe)));
  if (found.length !== 1) throw new Error('Требуется один каталог установки Qoder или Qoder CN');
  const { exe, sdk } = found[0];
  const worker = path.join('resources', 'app.asar.unpacked', 'node_modules', '@qoder-ai', sdk,
    'dist', '_worker', 'qoder-worker-runtime.obf.mjs');
  const file = checked(path.join(root, worker));
  const patched = Buffer.from(patchWorker(readFileSync(file, 'utf8')));
  return { root, exe, worker, file, patched };
}

function copyPath(source, target) {
  const dest = path.resolve(target);
  const parent = checked(path.dirname(dest));
  const copy = path.join(parent, path.basename(dest));
  for (const [a, b] of [[source, copy], [copy, source]]) {
    const rel = path.relative(a, b);
    if (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep)) {
      throw new Error('Исходная установка и копия должны быть отдельными, не вложенными друг в друга каталогами');
    }
  }
  return copy;
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(checked(file))) hash.update(chunk);
  return hash.digest('hex');
}

async function verify({ root, exe, worker, patched }, dest, binary = exe) {
  if (!readFileSync(checked(path.join(dest, worker))).equals(patched)) {
    throw new Error('Worker копии не совпадает с защищённой версией');
  }
  for (const [source, copy] of [[archive, archive], [exe, binary]]) {
    if (await digest(path.join(root, source)) !== await digest(path.join(dest, copy))) {
      throw new Error('Файл копии не совпадает с установленной версией ' + source);
    }
  }
}

async function prepare(host, dest) {
  const { root, exe, worker, patched } = host;
  mkdirSync(dest); // Exclusive. Never merge or overwrite a previous copy.
  cpSync(root, dest, {
    recursive: true, force: false, errorOnExist: true,
    filter(file) {
      const rel = path.relative(root, file);
      if (!rel) return true;
      if (rel === exe || rel === worker) return false;
      const info = lstatSync(file);
      if (info.isSymbolicLink()) throw new Error('Отказ копировать символическую ссылку или junction ' + rel);
      if (/^(?:user data|logs?|cache|uninstall.*|.*\.log(?:\.\d+)?)$/i.test(path.basename(rel))) return false;
      if (path.dirname(rel) !== '.') return true;
      if (info.isDirectory()) return rel === 'locales' || rel === 'resources';
      return runtimeFiles.has(rel);
    },
  });
  writeFileSync(path.join(dest, worker), patched, { flag: 'wx' });
  // No executable entry point until both the copy and the patch pass validation.
  const pending = exe + '.pending';
  copyFileSync(checked(path.join(root, exe)), path.join(dest, pending), constants.COPYFILE_EXCL);
  await verify(host, dest, pending);
  renameSync(path.join(dest, pending), path.join(dest, exe));
}

async function launch(dest, exe) {
  if (process.platform !== 'win32') throw new Error('Поддерживается только Windows Desktop');
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const name = path.parse(exe).name;
  const probe = "$ErrorActionPreference='Stop'; if (Get-Process | Where-Object ProcessName -eq '" + name + "') { exit 10 }";
  const check = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-Command', probe], {
    windowsHide: true, timeout: 10000,
  });
  if (check.status === 10) throw new Error('Сначала полностью выйдите из запущенного ' + exe + ', чтобы запросы не перенаправлялись исходному процессу');
  if (check.status !== 0) throw new Error('Не удалось подтвердить состояние процесса Desktop; запуск остановлен');
  const child = spawn(path.join(dest, exe), [], { cwd: dest, detached: true, stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
  console.log('Создан процесс PID ' + child.pid);
}

async function run({ file, patched }, args) {
  const entry = pathToFileURL(file).href;
  process.argv = [process.execPath, file, ...args];
  let loaded = false;
  registerHooks({
    load(url, context, next) {
      if (url !== entry) {
        if (!loaded) throw new Error('Не удалось подтвердить точку входа Worker');
        return next(url, context);
      }
      loaded = true;
      return { format: 'module', source: patched, shortCircuit: true };
    },
  });
  await import(entry);
  if (!loaded) throw new Error('Worker закэширован; не удалось подтвердить действие защиты');
}

async function main([command, source, ...args]) {
  if (!source) throw new Error(usage);
  if (command === 'run') return run(installation(source), args);
  if (!['prepare', 'verify', 'launch'].includes(command) || args.length !== 1 || !args[0]) throw new Error(usage);
  const host = installation(source);
  const dest = copyPath(host.root, args[0]);
  if (command === 'prepare') await prepare(host, dest);
  else await verify(host, checked(dest));
  console.log('Проверка защитной копии пройдена ' + path.join(dest, host.exe));
  if (command === 'launch') await launch(dest, host.exe);
}

main(process.argv.slice(2)).catch(error => {
  console.error('[Tokenless] ' + error.message);
  process.exitCode = 1;
});
