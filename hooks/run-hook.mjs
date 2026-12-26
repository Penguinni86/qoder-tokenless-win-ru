// Direct arguments keep Windows paths out of the shell and avoid the WSL bash alias.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { pythonCandidates } from '../mcp/python-runtime.mjs';
import { registerHookOrigin } from '../mcp/install-period.mjs';

const script = process.argv[2];
const allowed = ['rewrite_hook.py', 'compress_response_hook.py', 'context_hook.py'];
if (allowed.includes(script)) {
  try { registerHookOrigin(); }
  catch { process.stderr.write('Tokenless: не удалось сохранить начало статистики; проверьте каталог данных.\n'); }
}
const entry = fileURLToPath(new URL('./shared/launch_hook.py', import.meta.url));

// The new all-tool registration must not pay Python startup for a no-op.
// Only short-circuit the disabled, non-shell case. Leave decisions and all
// command rewriting to the Python hook, including on ambiguous input.
function inactiveTool(input) {
  try {
    const event = JSON.parse(input.toString('utf8'));
    if (event?.hook_event_name !== 'PreToolUse' || !event.tool_name || event.tool_name === 'Bash') return false;
    const dir = process.env.TOKENLESS_DATA_DIR || path.join(os.userInfo().homedir || os.homedir(), '.tokenless');
    if (!path.isAbsolute(dir) || path.parse(dir).root === path.resolve(dir) || /^[/\\]{2}/.test(dir) ||
        dir.split(/[/\\]/).includes('..')) return false;
    const config = JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''));
    return config?.context?.autoClearContext !== true;
  } catch (error) {
    return error.code === 'ENOENT'; // default is off
  }
}

async function runCandidate({ executable, args }, remaining, input) {
  const post = script === 'compress_response_hook.py';
  const child = spawn(executable, [...args, '-S', '-B', '-X', 'utf8', entry, script], {
    env: {
      ...process.env,
      QODER_PLUGIN_ROOT: fileURLToPath(new URL('../', import.meta.url)),
      QODER_NODE_RUNTIME: process.execPath,
      TOKENLESS_CCR_PIPE: post ? '1' : '',
    },
    windowsHide: true,
    timeout: remaining,
    stdio: 'pipe',
  });
  let ready = false;
  const startup = setTimeout(() => child.kill(), Math.min(post ? 5000 : 4000, remaining));
  const closed = once(child, 'close').catch(() => [-1]);
  child.stdin.on('error', () => {});
  child.stderr.on('data', chunk => {
    if (ready) process.stderr.write(chunk);
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let output;
  try {
    for await (const line of lines) {
      if (!ready) {
        if (line !== 'tokenless-ready') continue;
        clearTimeout(startup);
        ready = true;
        // Send the event exactly once, after the interpreter has loaded the hook.
        if (post) child.stdin.write(readFileSync(0, 'utf8').replace(/[\r\n]/g, ' ') + '\n');
        else child.stdin.end(input ?? readFileSync(0));
        continue;
      }
      if (post && line.startsWith('ccr:')) {
        let projected = null;
        try {
          const { project } = await import('../mcp/ccr.mjs');
          projected = project(JSON.parse(line.slice(4)));
        } catch {
          // An unavailable kernel falls back to the ordinary extractive fold.
        }
        child.stdin.end(JSON.stringify(projected) + '\n');
      } else {
        output = line;
      }
    }
  } finally {
    clearTimeout(startup);
  }
  const [code] = await closed;
  if (!ready) return null;
  return code === 0 && output || '{}';
}

async function run() {
  if (!allowed.includes(script)) return '{}';
  const input = script === 'rewrite_hook.py' ? readFileSync(0) : null;
  if (input && inactiveTool(input)) return '{}';
  // Bound the whole search, not only each interpreter. Never resend an event
  // after tokenless-ready, even on a timeout or an invalid reply.
  const deadline = performance.now() + (script === 'compress_response_hook.py' ? 12500 : 8000);
  for (const candidate of pythonCandidates()) {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) break;
    const result = await runCandidate(candidate, remaining, input);
    if (result !== null) return result;
  }
  return '{}';
}

console.log(await run().catch(() => '{}'));
