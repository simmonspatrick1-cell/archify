import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { ChromeVisualBrowser, CHROME_STARTUP_TIMEOUT_MS } from '../archify/bin/visual-check.mjs';

function chromeChild() {
  const child = new EventEmitter();
  child.pid = 7321;
  child.exitCode = null;
  child.signalCode = null;
  child.stderr = new PassThrough();
  child.stdio = [null, null, child.stderr, new PassThrough(), new PassThrough()];
  child.kill = (signal) => {
    child.signalCode = signal;
    queueMicrotask(() => {
      child.emit('exit', null, signal);
      child.emit('close', null, signal);
    });
    return true;
  };
  return child;
}

function browserFor(child) {
  return new ChromeVisualBrowser('/fake/chrome', {
    env: {},
    getuid: () => 1001,
    spawnImpl: () => child,
  });
}

test('Chrome first-command timeout reports the running process, pipe progress and stderr', async (t) => {
  const setTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) =>
    setTimeout(callback, delay === CHROME_STARTUP_TIMEOUT_MS ? 5 : delay, ...args));
  const child = chromeChild();
  const browser = browserFor(child);
  child.stderr.write('Browser initialization is waiting for a service\n');
  try {
    await assert.rejects(browser.sessionPromise, (error) => {
      assert.match(error.message, new RegExp(`Target\\.getTargets: timed out after ${CHROME_STARTUP_TIMEOUT_MS}ms`));
      assert.match(error.message, /Chrome process: still running/);
      assert.match(error.message, /pid=7321/);
      assert.match(error.message, /Node v\d+.*libuv/);
      assert.match(error.message, /completedWrites=1/);
      assert.match(error.message, /receivedBytes=0/);
      assert.match(error.message, /Browser initialization is waiting for a service/);
      return true;
    });
  } finally {
    await browser.close();
  }
});

test('Chrome pipe EOF fails the pending first command without waiting for process close', async () => {
  const child = chromeChild();
  const browser = browserFor(child);
  try {
    const result = assert.rejects(browser.sessionPromise, /Chrome DevTools read pipe failed:.*ended/);
    child.stdio[4].end();
    await Promise.race([
      result,
      new Promise((_, reject) => {
        const timer = setTimeout(() => reject(new Error('pipe EOF did not reject the pending command')), 100);
        timer.unref();
      }),
    ]);
  } finally {
    await browser.close();
  }
});

test('Chrome close releases inherited process pipes after the main process exits', async () => {
  const child = chromeChild();
  const browser = browserFor(child);
  child.exitCode = 0;
  child.emit('exit', 0, null);
  const session = assert.rejects(browser.sessionPromise, /visual-check finished/);
  const first = browser.close();
  const second = browser.close();
  assert.strictEqual(second, first);
  await first;
  await session;
  assert.equal(child.stderr.destroyed, true);
  assert.equal(child.stdio[3].destroyed, true);
  assert.equal(child.stdio[4].destroyed, true);
});

test('macOS Codex seatbelt rejects Chrome before spawning, including --no-sandbox opt-in', () => {
  for (const optOut of [undefined, '1']) {
    let spawned = false;
    assert.throws(() => new ChromeVisualBrowser('/fake/chrome', {
      platform: 'darwin',
      env: { CODEX_SANDBOX: 'seatbelt', ARCHIFY_CHROME_NO_SANDBOX: optOut },
      spawnImpl: () => { spawned = true; throw new Error('unexpected Chrome spawn'); },
    }), (error) => {
      assert.equal(error.code, 'ERR_CHROME_SANDBOX_BLOCKED');
      assert.equal(error.archifyDiagnostics[0].code, 'viewer/chrome-sandbox-blocked');
      assert.deepEqual(error.archifyDiagnostics[0].evidence, { platform: 'darwin', sandbox: 'seatbelt' });
      return true;
    });
    assert.equal(spawned, false);
  }
});

test('Chrome launch guard preserves unsandboxed macOS and other platforms', () => {
  for (const [platform, env] of [['darwin', {}], ['darwin', { CODEX_SANDBOX: 'other' }], ['linux', { CODEX_SANDBOX: 'seatbelt' }]]) {
    let spawned = false;
    assert.throws(() => new ChromeVisualBrowser('/fake/chrome', {
      platform, env,
      spawnImpl: () => { spawned = true; throw new Error('spawn reached'); },
    }), /spawn reached/);
    assert.equal(spawned, true);
  }
});
