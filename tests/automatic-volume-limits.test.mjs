import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AudioSessionProvider } from '../src/services/audio-session-provider.ts';

const app = (id, volume, extra = {}) => ({
  id, displayName: 'Discord', processName: 'Discord.exe', volume,
  muted: true, active: false, ...extra,
});

function setup() {
  const provider = new AudioSessionProvider();
  let sessions = [];
  let ok = true;
  const requests = [];
  provider.setVolumeLimits([{ matcher: 'discord', min: 10, max: 20 }]);
  provider.runHelper = async request => {
    if (request.command === 'list') {
      return { endpoint: app('output', 80, { isOutputVolume: true, displayName: 'Output Volume', processName: 'System' }), sessions };
    }
    requests.push(request);
    return { ok };
  };
  return {
    provider, requests,
    setSessions(value) { sessions = value; },
    setOk(value) { ok = value; },
    async read() {
      provider.setPriorityMatchers([]);
      return provider.listSessions();
    },
  };
}

test('caps initial, newly started, and externally reset sessions without knob input', async () => {
  const fixture = setup();
  fixture.setSessions([app('first', 100)]);
  let sessions = await fixture.read();
  assert.equal(sessions.find(s => s.id === 'first').volume, 20);
  assert.equal(sessions.find(s => s.id === 'first').muted, true);
  fixture.setSessions([app('first', 20), app('restarted', 100)]);
  await fixture.read();
  fixture.setSessions([app('first', 90), app('restarted', 20)]);
  await fixture.read();
  assert.deepEqual(fixture.requests, ['first', 'restarted', 'first'].map(id => ({ command: 'limit-volume', id, max: 20 })));
});

test('leaves below-limit, unmatched, and output sessions alone and applies changed rules', async () => {
  const fixture = setup();
  fixture.setSessions([app('low', 0), app('equal', 20), app('other', 100, { displayName: 'Other', processName: 'other.exe' })]);
  const sessions = await fixture.read();
  assert.deepEqual(fixture.requests, []);
  assert.equal(sessions.find(s => s.id === 'low').volume, 0);
  fixture.provider.setVolumeLimits([{ matcher: 'discord', min: 0, max: 5 }]);
  await fixture.read();
  assert.deepEqual(fixture.requests, [{ command: 'limit-volume', id: 'equal', max: 5 }]);
});

test('uses Discord role labels and observes real volume before optimistic state', async () => {
  const fixture = setup();
  fixture.provider.setVolumeLimits([{ matcher: 'Discord App', min: 0, max: 20 }]);
  fixture.setSessions([
    app('app', 100, { processCommandLine: '--utility-sub-type=audio.mojom.AudioService' }),
    app('voice', 100, { processCommandLine: '--type=renderer' }),
  ]);
  fixture.provider.setOptimisticSessionState(app('app', 10));
  const sessions = await fixture.read();
  assert.deepEqual(fixture.requests, [{ command: 'limit-volume', id: 'app', max: 20 }]);
  assert.equal(sessions.find(s => s.id === 'voice').volume, 100);
});

test('keeps the Discord App cap when Windows reports a lone replacement session', async () => {
  const fixture = setup();
  fixture.provider.setVolumeLimits([{ matcher: 'Discord App', min: 0, max: 20 }]);
  fixture.setSessions([app('restarted', 100, { processCommandLine: '--utility-sub-type=audio.mojom.AudioService' })]);
  const sessions = await fixture.read();
  assert.equal(sessions.find(s => s.id === 'restarted').displayName, 'Discord App');
  assert.deepEqual(fixture.requests, [{ command: 'limit-volume', id: 'restarted', max: 20 }]);
});

test('polls for resets with the mixer off-screen and the session hidden', async t => {
  let tick;
  const timer = { unref: () => timer };
  t.mock.method(globalThis, 'setInterval', callback => {
    tick = callback;
    return timer;
  });
  const clear = t.mock.method(globalThis, 'clearInterval', () => {});
  const fixture = setup();
  fixture.provider.setBlacklistMatchers(['discord']);
  t.after(() => fixture.provider.setBlacklistMatchers(undefined));
  fixture.setSessions([app('background', 100)]);
  tick();
  const firstRefresh = fixture.provider.inFlightSessions;
  tick();
  assert.equal(fixture.provider.inFlightSessions, firstRefresh);
  assert.equal((await firstRefresh).some(session => session.id === 'background'), false);
  fixture.setSessions([app('background', 90)]);
  tick();
  await fixture.provider.inFlightSessions;
  assert.deepEqual(fixture.requests, [
    { command: 'limit-volume', id: 'background', max: 20 },
    { command: 'limit-volume', id: 'background', max: 20 },
  ]);
  fixture.provider.setVolumeLimits([]);
  assert.deepEqual(clear.mock.calls.at(-1).arguments, [timer]);
});

test('retries a failed cap on the next refresh without claiming success', async () => {
  const fixture = setup();
  fixture.setSessions([app('app', 100)]);
  fixture.setOk(false);
  assert.equal((await fixture.read()).find(s => s.id === 'app').volume, 100);
  fixture.setOk(true);
  assert.equal((await fixture.read()).find(s => s.id === 'app').volume, 20);
  assert.equal(fixture.requests.length, 2);
});
