import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

const configPath = new URL('../../../config.json', import.meta.url);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readCodexLimits(executable) {
  const server = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    cwd: new URL('..', import.meta.url),
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const lines = createInterface({ input: server.stdout });
  const send = (message) => server.stdin.write(`${JSON.stringify(message)}\n`);
  let timeout;

  return new Promise((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error('request-timeout')), 10_000);
    server.once('error', () => reject(new Error('server-unavailable')));
    server.stdin.on('error', () => reject(new Error('connection-failed')));
    lines.once('close', () => reject(new Error('connection-closed')));
    lines.on('line', (line) => {
      let response;
      try {
        response = JSON.parse(line);
      } catch {
        reject(new Error('invalid-server-response'));
        return;
      }
      if (response?.id === 1) {
        if (!isObject(response.result)) {
          reject(new Error('initialization-failed'));
          return;
        }
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else if (response?.id === 2) {
        if (isObject(response.result)) resolve(response.result);
        else reject(new Error('quota-request-failed'));
      }
    });
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'orchestrator', version: '0.1.0' },
    } });
  }).finally(() => {
    clearTimeout(timeout);
    lines.close();
    server.kill();
  });
}

function evaluateWindows(result, thresholds) {
  const buckets = result.rateLimitsByLimitId;
  const bucket = buckets == null ? result.rateLimits : buckets.codex;
  const quotaWindows = isObject(bucket) && (bucket.limitId == null || bucket.limitId === 'codex')
    ? [bucket.primary, bucket.secondary] : [];
  const windows = thresholds.map(([minutes, threshold]) => {
    const windowDurationMins = Number(minutes);
    const matches = quotaWindows.filter((window) => window?.windowDurationMins === windowDurationMins);
    const { usedPercent, resetsAt } = matches.length === 1 ? matches[0] : {};
    const known = Number.isFinite(usedPercent) && usedPercent >= 0 && usedPercent <= 100;
    const status = known ? (usedPercent >= threshold ? 'threshold-reached' : 'below-threshold') : 'unknown';
    return { windowDurationMins, threshold, usedPercent: known ? usedPercent : null,
      resetsAt: Number.isSafeInteger(resetsAt) && resetsAt > 0 ? resetsAt : null, status };
  });
  for (const status of ['threshold-reached', 'unknown']) {
    if (windows.some((window) => window.status === status)) return { status, windows };
  }
  return { status: 'below-threshold', windows };
}

async function check(executable) {
  let config;
  try {
    config = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    return { status: 'unknown', reason: 'config-unavailable' };
  }
  if (!isObject(config)) return { status: 'unknown', reason: 'config-unavailable' };
  const settings = config.subscriptionLimits;
  if (settings === undefined || (isObject(settings) && [undefined, false].includes(settings.enabled))) {
    return { status: 'disabled' };
  }
  if (settings?.enabled !== true) return { status: 'invalid-config', field: 'subscriptionLimits.enabled' };

  const limits = settings.maxUsedPercentByWindowMinutes;
  const thresholds = isObject(limits) ? Object.entries(limits) : [];
  if (!thresholds.length || thresholds.some(([minutes, percent]) =>
    !/^[1-9]\d*$/.test(minutes) || !Number.isSafeInteger(Number(minutes)) ||
    !Number.isFinite(percent) || percent < 0 || percent > 100)) {
    return { status: 'invalid-config', field: 'subscriptionLimits.maxUsedPercentByWindowMinutes' };
  }
  if (!executable || !isAbsolute(executable)) return { status: 'unknown', reason: 'unconfirmed-source' };

  try {
    return evaluateWindows(await readCodexLimits(executable), thresholds);
  } catch (error) {
    return { status: 'unknown', reason: error.message };
  }
}

console.log(JSON.stringify(await check(process.argv[2])));
