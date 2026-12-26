import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { makeTokenCounter } from '../mcp/tokens.mjs';
import { createContextGuard } from './window.mjs';

// Worker symbol names are local to these exact SDK builds. A new SDK must be
// checked against its actual AgentLoop and auto-compact policy before use.
const builds = new Map([
  ['7a90194824ad7c47af57260faece5f10f598494437629c0cafc5af3e0d803ddd', {
    project: 'TJi', count: 'VR', threshold: 'UgA', cap: 'BMi', bootstrap: 'TLd',
    result: 'u', view: 'M', request: 'U', anchor: 'V', reactive: 'QJi', wireTools: 'Uea',
  }],
  ['c58e9304bfb4883468edf51e76384ecc65296671b2657e70d05a3ae7036e59a4', {
    project: 'Cvi', count: 'GU', threshold: 'ChA', cap: 'hIi', bootstrap: 'XPd',
    result: 'E', view: 'U', request: 'y', anchor: 'q', reactive: 'PMi', wireTools: 'GXs',
  }],
]);

function replaceOnce(source, needle, replacement) {
  const at = source.indexOf(needle);
  if (at < 0 || source.indexOf(needle, at + needle.length) !== -1) {
    throw new Error('Точка входа Qoder Worker отсутствует или дублируется; загрузка защитной копии остановлена.');
  }
  return source.slice(0, at) + replacement + source.slice(at + needle.length);
}

export function patchWorker(source) {
  const hash = createHash('sha256').update(source).digest('hex');
  const build = builds.get(hash);
  if (!build) throw new Error('Неподдерживаемая SHA256 Qoder Worker ' + hash);
  const { project, count, threshold, cap, bootstrap, result, view, request, reactive } = build;

  // Every iteration and late-attachment re-projection shares this call site.
  // The native projection is still used for each candidate, including forks.
  source = replaceOnce(source, project + '({state:e.runtime,pendingTurnMessages:',
    '__tokenless.fit({state:e.runtime,pendingTurnMessages:');
  source = replaceOnce(source, 'projectionOptions:w,latestUsage:A}),',
    'projectionOptions:w,latestUsage:A},I.resolution),');
  const anchor = 'completeRequestTokenAnchor:';
  source = replaceOnce(source, anchor + build.anchor,
    anchor + '__tokenless.track(' + build.anchor + ',' + view + ')');
  // Even status 5 (skipped) can return newHistory after native tool staging
  // replays a cached placeholder. Keep the original conversation in both cases.
  const newHistory = 'if(' + result + '.newHistory){';
  source = replaceOnce(source, newHistory + (result === 'u' ? 'if(!await HJi(A))' : 'e.sessionContextReason='),
    'if(!' + view + '.tokenlessWindow&&' + result + '.info?.compressionStatus!==5&&' + result + '.newHistory){' +
    (result === 'u' ? 'if(!await HJi(A))' : 'e.sessionContextReason='));
  // Recheck the exact policy operand after native staging. This catches a
  // changed live cap or larger staged count, before events / PreCompact.
  const comparison = 's=Math.min(n,o??n);try{e.onAutoCompactThresholdResolved';
  source = replaceOnce(source, comparison,
    's=Math.min(n,o??n);if(r)__tokenless.check(i,__tokenless.allowance(s));' +
    'try{e.onAutoCompactThresholdResolved');
  const dispatch = 'e.parentTurn&&(e.parentTurn.taskRouting';
  source = replaceOnce(source, dispatch,
    '__tokenless.beforeSend(' + request + ',c);' + dispatch);
  // An upstream prompt-too-long response can reflect an undisclosed limit.
  // Do not turn it into a second, forced summarisation request.
  const recovery = 'async function ' + reactive + '(A){';
  source = replaceOnce(source, recovery,
    recovery + '__tokenless.stop("Вышестоящая сторона отклонила длину запроса — автоматические повторы сжатия остановлены");');
  const boot = bootstrap + '();export{';
  // The desktop worker can outlive the plugin directory. Keep the counter
  // local to this copy and check its vocabulary before creating an executable.
  const raw = readFileSync(new URL('../mcp/o200k.bin', import.meta.url));
  if (makeTokenCounter(() => raw, createHash).counterName() !== 'o200k-v1') {
    throw new Error('Не удалась проверка офлайн-словаря Tokenless');
  }
  const init = [
    'import {createHash as __tokenlessHash} from "node:crypto";',
    'const __tokenlessCounter=(' + makeTokenCounter.toString() + ')(',
    '  () => Buffer.from("' + raw.toString('base64') + '","base64"), __tokenlessHash);',
    'const __tokenless=(' + createContextGuard.toString() + ')({',
    '  project:' + project + ',count:' + count + ',threshold:' + threshold + ',cap:' + cap + ',',
    '  counter:__tokenlessCounter,wireTools:' + build.wireTools + '});', '',
  ].join('\n');
  return replaceOnce(source, boot, init + boot);
}
