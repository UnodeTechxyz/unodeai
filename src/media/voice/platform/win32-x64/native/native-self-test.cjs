const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const [mode, file, scenario] = process.argv.slice(2);
const addon = require(path.resolve(file));
const exportsExpected = ['cancel', 'renewLease', 'start', 'stop'];
if (mode === 'require-only') {
  assert.deepEqual(Object.keys(addon).sort(), exportsExpected);
  // Deliberately never invoke any production addon function.
} else {
  // Refuse to call start unless the compile-time-only marker exists.
  assert.deepEqual(Object.keys(addon).sort(), [...exportsExpected, 'testBackend', 'signalParentExit'].sort());
  if (mode === 'parent-death-launcher') {
    const child = spawn(process.execPath, [__filename, 'fake', file, 'parent-death'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    child.once('message', () => { console.log(child.pid); process.exit(0); });
    setTimeout(() => process.exit(1), 3000).unref();
  } else if (mode === 'suite') {
    addon.testBackend();
    console.log('exact-format: PASS');
    for (const name of ['samples', 'bytes', 'time', 'lease', 'lease-stalled', 'stop', 'first-packet-discontinuity', 'later-discontinuity', 'cancel', 'invalid', 'parent']) {
      const result = spawnSync(process.execPath, [__filename, 'fake', file, name], {
        timeout: 8000, encoding: 'utf8', windowsHide: true,
      });
      assert.equal(result.status, 0, name + ': ' + result.stderr + String(result.error ?? ''));
      console.log(name + ': PASS');
    }
    const signaled = spawnSync(process.execPath, [__filename, 'fake', file, 'parent-signal'], {
      timeout: 8000, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(signaled.status, 14, 'signaled synthetic parent handle must terminate child');
    console.log('parent-signal: PASS');
    const result = spawnSync(process.execPath, [__filename, 'parent-death-launcher', file], {
      timeout: 5000, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0);
    const pid = Number(result.stdout.trim());
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    const start = Date.now();
    let gone = false;
    while (Date.now() - start < 1200) {
      try { process.kill(pid, 0); }
      catch (error) { if (error.code !== 'ESRCH') throw error; gone = true; break; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    // Even on mutant survival, the fake child has a short independent time limit.
    if (!gone) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    assert.ok(gone, 'parent-death must stop the fake child before its recording cap');
    console.log('parent-death: PASS');
  } else {
    assert.equal(mode, 'fake');
    const options = { maxSamples: 10000, maxBytes: 20000, maxMs: 10000, parentPid: process.ppid };
    if (scenario === 'invalid') {
      for (const maxSamples of [0, -1, Infinity, NaN, 1.5, '2', 2 ** 32]) {
        assert.throws(() => addon.start({ ...options, maxSamples }, () => {}));
      }
    } else if (scenario === 'parent') {
      assert.throws(() => addon.start({ ...options, parentPid: process.pid }, () => {}));
    } else {
      if (scenario === 'samples') options.maxSamples = 5;
      if (scenario === 'bytes') options.maxBytes = 7;
      if (scenario === 'time') options.maxMs = 250;
      if (scenario === 'parent-death' || scenario === 'parent-signal') options.maxMs = 2500;
      if (scenario === 'parent-signal') options.testParentSignal = 1;
      if (scenario === 'later-discontinuity') options.testLaterDiscontinuity = 1;
      const events = [];
      const samples = [];
      const began = Date.now();
      const timeout = setTimeout(() => { throw new Error('No native terminal'); }, 6500);
      addon.start(options, (event, pcm) => {
        events.push(event);
        if (event === 'ready') {
          assert.throws(() => addon.start(options, () => {}));
          if (scenario === 'parent-death') process.send('ready');
          if (scenario === 'parent-signal') addon.signalParentExit();
          if (scenario === 'lease-stalled') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3400);
          if (scenario === 'stop' || scenario === 'first-packet-discontinuity') setTimeout(() => { addon.stop(); addon.stop(); }, 150);
          if (scenario === 'cancel') setTimeout(() => { addon.cancel(); addon.cancel(); }, 150);
        } else if (event === 'pcm') {
          assert.ok(Buffer.isBuffer(pcm) && pcm.length > 0 && pcm.length % 2 === 0);
          for (let i = 0; i < pcm.length; i += 2) samples.push(pcm.readInt16LE(i));
          pcm.fill(0);
        } else {
          clearTimeout(timeout);
          assert.equal(events[0], 'ready');
          assert.ok(events.slice(1, -1).every(e => e === 'pcm'));
          assert.equal(event, { 'parent-death': 'cap', 'parent-signal': 'cap', samples: 'cap', bytes: 'cap', time: 'cap', lease: 'cancelled', 'lease-stalled': 'cancelled', stop: 'stop', 'first-packet-discontinuity': 'stop', 'later-discontinuity': 'device-lost', cancel: 'cancelled' }[scenario]);
          if (scenario === 'first-packet-discontinuity') assert.deepEqual(samples.slice(0, 4), [1, 2, 3, 4]);
          if (scenario === 'later-discontinuity') assert.deepEqual(samples, [1, 2, 3, 4]);
          if (scenario === 'samples') assert.deepEqual(samples, [1, 2, 3, 4, 0]);
          if (scenario === 'bytes') assert.deepEqual(samples, [1, 2, 3]);
          if (scenario === 'time') assert.ok(Date.now() - began < 1200);
          if (scenario === 'lease' || scenario === 'lease-stalled') assert.ok(Date.now() - began >= 2800 && Date.now() - began < 5000);
          samples.fill(0);
        }
      });
      if (scenario !== 'lease' && scenario !== 'lease-stalled') {
        const lease = setInterval(() => addon.renewLease(), 1000);
        lease.unref();
      }
    }
  }
}
