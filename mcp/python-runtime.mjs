import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { accessSync, constants as fsConstants, readdirSync, statSync } from "node:fs";
import path from "node:path";

function findExecutableOnPath(cmdName) {
  const pathEnv = process.env.PATH || "";
  const extensions =
    process.platform === "win32"
      ? [
          ".exe",
          ...(process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
            .split(";")
            .filter((ext) => ext.length > 0),
        ]
      : [""];
  for (const dir of pathEnv.split(path.delimiter)) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, "$1");
    if (!path.isAbsolute(trimmed)) continue;
    for (const ext of extensions) {
      const candidate = path.join(
        trimmed,
        ext && cmdName.toLowerCase().endsWith(ext.toLowerCase()) ? cmdName : cmdName + ext
      );
      try {
        if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
          accessSync(candidate, fsConstants.X_OK);
          return candidate;
        }
      } catch {
        // Try next candidate or PATH entry.
      }
    }
  }
  return null;
}

export function isReadableFile(filePath) {
  try {
    if (!statSync(filePath).isFile()) return false;
    accessSync(filePath, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

const PYTHON3_PROBE_CODE =
  "import sys; sys.stdout.write('%d.%d.%d' % tuple(sys.version_info[:3])); raise SystemExit(0 if (3, 10) <= sys.version_info < (4,) else 1)";
const PYTHON3_CANDIDATES = [
  { name: "python3", args: [] },
  { name: "python", args: [] },
  { name: "py", args: ["-3"] },
];

function clipDiagnostic(text, maxLength = 200) {
  const singleLine = String(text).replace(/\s+/g, " ").trim();
  return singleLine.length > maxLength ? `${singleLine.slice(0, maxLength)}…` : singleLine;
}

const executeFile = promisify(execFile);

async function tryPythonCandidate(executable, args, label, failures) {
  try {
    const run = await executeFile(executable, [...args, "-S", "-c", PYTHON3_PROBE_CODE], {
      encoding: "utf8", timeout: 3000, windowsHide: true,
    });
    const version = run.stdout.trim();
    if (/^3\.\d+\.\d+$/.test(version)) return { path: executable, args, label, version, failures };
    failures.push(`${label}: не вернул корректный номер версии Python 3`);
  } catch (error) {
    failures.push(`${label} (${executable}): ${clipDiagnostic(error.message)}`);
  }
  return null;
}

function listFallbackPythonExecutables(triedPaths) {
  const results = [];
  const push = (executable, label) => {
    if (!executable || !path.isAbsolute(executable)) return;
    const key = path.resolve(executable).toLowerCase();
    if (triedPaths.has(key)) return;
    triedPaths.add(key);
    results.push({ executable, args: [], label });
  };
  if (process.platform === "win32") {
    const candidates = [];
    const roots = [];
    if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, "Programs", "Python"));
    for (const pf of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
      if (pf) roots.push(pf);
    }
    for (const root of roots) {
      let entries = [];
      try {
        entries = readdirSync(root, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isDirectory() && /^Python3/i.test(entry.name)) {
          candidates.push(path.join(root, entry.name, "python.exe"));
        }
      }
    }
    candidates.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const exe of candidates) push(exe, "python (локальная установка, резервный вариант)");
  }
  return results;
}

export function* pythonCandidates(failures = []) {
  const triedPaths = new Set();
  const override = process.env.TOKENLESS_PYTHON?.trim();
  const candidates = override ? [{ name: override, args: [], label: "TOKENLESS_PYTHON" }, ...PYTHON3_CANDIDATES] : PYTHON3_CANDIDATES;
  for (const candidate of candidates) {
    const label = candidate.label ?? [candidate.name, ...candidate.args].join(" ");
    const executable = path.isAbsolute(candidate.name) ? candidate.name : findExecutableOnPath(candidate.name);
    if (!executable) {
      failures.push(`${label}: не найден в PATH`);
      continue;
    }
    // Skip Windows Store aliases which can open an installer or exit silently.
    if (!candidate.label && /[\\/]Microsoft[\\/]WindowsApps[\\/]python3?\.exe$/i.test(executable)) continue;
    const key = path.resolve(executable).toLowerCase();
    if (triedPaths.has(key)) continue;
    triedPaths.add(key);
    yield { executable, args: candidate.args, label };
  }
  for (const fallback of listFallbackPythonExecutables(triedPaths)) {
    if (isReadableFile(fallback.executable)) yield fallback;
  }
}

export async function locatePython() {
  const failures = [];
  for (const { executable, args, label } of pythonCandidates(failures)) {
    const hit = await tryPythonCandidate(executable, args, label, failures);
    if (hit) return hit;
  }
  return { path: null, label: null, version: null, failures };
}
