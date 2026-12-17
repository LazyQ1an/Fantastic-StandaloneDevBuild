import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { connectActivity, PlayReporter, trackInfo } from '../../web/player/play-activity.mjs';
import { handle } from '../../serverless/core.mjs';

const { AmPlayer, MseEngine, Mixer } = createRequire(import.meta.url)('../../web/player/player.js');
const track = { source: 'apple', track: '123', duration: 120, albumHref: '/https://music.apple.com/cn/album/name/456?i=123' };
const info = trackInfo(track, 0, true);

test('Apple tracks use catalog duration, album, playlist and station identifiers and ignore previews', () => {
  assert.equal(info.durationMs, 120000);
  assert.equal(info['container-ids']['album-adam-id'], '456');
  const entry = { ...track, albumHref: '', playlistId: 'pl.test', durationMs: 120123 };
  assert.equal(trackInfo(entry, 5.5, true).positionMs, 5500);
  assert.equal(trackInfo(entry, 0, true).durationMs, 120123);
  assert.deepEqual(trackInfo(entry, 0, true)['container-ids'], { 'playlist-global-id': 'pl.test' });
  assert.equal(trackInfo({ ...entry, playlistId: null, stationId: 'ra.123' }, 0, true)['container-type'], 1);
  for (const patch of [{ source: 'qq' }, { source: 'ncm' }, { track: 'bad' }, { isPreview: true },
    { duration: 30, durationMs: 250000 }, { duration: 30 }, { duration: NaN }]) {
    assert.equal(trackInfo({ ...track, ...patch }, 0, false), null);
  }
  assert.ok(trackInfo({ ...track, duration: 20, durationMs: 20000 }, 0, false));
});

test('one start/end per segment, positions and subscription use the current values', async () => {
  const events = [];
  let now = 0, subscribed = true;
  const r = new PlayReporter({ send: (event) => events.push(event), now: () => now, subscribed: () => subscribed });
  for (const reason of ['pause', 'skip', 'complete', 'stop', 'exit']) {
    r.start({ ...info, positionMs: now });
    r.start(info);
    now += 1250;
    subscribed = false;
    r.end(reason === 'complete' ? 120500 : now, reason);
    r.end(now, 'stop');
  }
  await r.flush();
  assert.deepEqual(events.map((e) => e['event-type']), [1, 0, 1, 0, 1, 0, 1, 0, 1, 0]);
  assert.deepEqual(events.filter((e) => !e['event-type']).map((e) => e['end-reason-type']), [3, 2, 7, 5, 17]);
  assert.equal(events[0]['sb-enabled'], true);
  assert.equal(events[1]['sb-enabled'], false);
  assert.equal(events[2]['start-position-in-milliseconds'], 1250);
  assert.equal(events[5]['end-position-in-milliseconds'], 120000);
  assert.equal(events[5]['milliseconds-since-play'], 1250);
  assert.equal(new Set(events.map((e) => e['persistent-id'])).size, 10);
});

test('dispatch is asynchronous and serial, a failed request cannot break the queue', async () => {
  const events = [], failures = [];
  let rejectStart;
  const gate = new Promise((_, reject) => { rejectStart = reject; });
  const r = new PlayReporter({
    subscribed: () => true,
    send: async (e) => {
      events.push(e['event-type']);
      if (e['event-type']) await gate;
    },
    onError: (e) => { failures.push(e.message); throw new Error('broken logger'); },
  });
  r.start(info);
  r.end(1500, 'pause');
  assert.deepEqual(events, []);
  await Promise.resolve();
  assert.deepEqual(events, [1]);
  rejectStart(new Error('offline'));
  await r.flush();
  assert.deepEqual(events, [1, 0]);
  assert.deepEqual(failures, ['offline']);
});

function fixture() {
  const requests = [];
  const settings = { activity: 'off', subscribed: true };
  let account = 'first', onAccount, onSettings;
  const clock = { currentTime: 0, paused: false, pause() { this.paused = true; } };
  const player = Object.assign(Object.create(AmPlayer.prototype), {
    current: track, transport: () => clock, repeat: 'off', mixer: { skip: () => false },
  });
  player.activity = connectActivity(player, {
    prefs: { get: () => settings, onChange: (fn) => { onSettings = fn; } },
    tokenTail: () => account, onTokenChange: (fn) => { onAccount = fn; },
    post: async (event) => { requests.push(event); },
  });
  return { player, clock, requests, mode(value) { settings.activity = value; onSettings('playback'); },
    account(value) { account = value; onAccount(); } };
}

test('no transmission while disabled, paused, signed out or switching accounts', async () => {
  const { player, mode, account, clock, requests } = fixture();
  const a = player.activity;
  a.playing();
  mode('send');
  a.playing();
  account('second');
  a.finish('stop');
  account('');
  a.playing();
  account('third');
  clock.paused = true;
  a.playing();
  await a.flush();
  assert.equal(requests.length, 0);
  clock.paused = false;
  a.playing();
  mode('off');
  await a.flush();
  assert.equal(requests.length, 0);
});

test('actual AmPlayer pause, resume, previous, no-op next and natural end use transport time', async () => {
  const { player, mode, clock, requests } = fixture();
  mode('send');
  player.activity.playing();
  clock.currentTime = 6.25;
  player.toggle();
  player.pause();
  clock.paused = false;
  player.activity.playing();
  player.next();
  clock.currentTime = 9;
  player.previous();
  clock.currentTime = 120;
  player.ended();
  await player.activity.flush();
  assert.deepEqual(requests.map((e) => e['end-reason-type'] ?? 'start'), ['start', 3, 'start', 2, 'start', 7]);
  assert.deepEqual(requests.map((e) => e['end-position-in-milliseconds'] ?? e['start-position-in-milliseconds']), [0, 6250, 6250, 9000, 0, 120000]);
});

test('PCM updates and seeking do not split a segment, but pause and source changes do', async () => {
  const { player, mode, clock, requests } = fixture();
  mode('send');
  player.pcm = clock;
  player.root = {};
  for (const key of ['renderProgress', 'renderToggle', 'renderMode', 'emit', 'teardown', 'updateMediaSession',
    'closeQualityPanel', 'setLoading', 'showError', 'renderQueue', 'layout']) player[key] = () => {};
  player.updatePcm();
  clock.currentTime = 9;
  player.updatePcm();
  clock.seeking = clock.paused = true;
  player.updatePcm();
  clock.currentTime = 12;
  clock.seeking = clock.paused = false;
  player.updatePcm();
  player.pause();
  player.updatePcm();
  clock.paused = false;
  player.updatePcm();
  clock.currentTime = 15;
  player.switchSource('qq', false);
  await player.activity.flush();
  assert.deepEqual(requests.map((e) => e['end-reason-type'] ?? 'start'), ['start', 3, 'start', 5]);
  assert.equal(requests[2]['start-position-in-milliseconds'], 12000);
  assert.equal(requests[3]['end-position-in-milliseconds'], 15000);
});

test('AutoMix emits one boundary when the prepared voice actually starts', async () => {
  const { player, mode, clock, requests } = fixture();
  mode('send');
  player.activity.playing();
  player.detachVoice = () => null;
  player.adoptVoice = (_, item) => {
    player.current = item;
    clock.currentTime = 0;
    player.activity.playing();
  };
  const mixer = Object.assign(Object.create(Mixer.prototype), { player, run() {} });
  const voice = { setGain() {}, setRate() {}, async play() {} };
  for (const manual of [false, true]) {
    clock.currentTime = manual ? 20 : 119;
    mixer.pending = { state: 'ready', voice, item: { ...track, track: manual ? '789' : '456' } };
    await mixer.begin(mixer.pending, { x0: clock.currentTime, x1: clock.currentTime, rate: 1 }, manual);
  }
  await player.activity.flush();
  assert.deepEqual(requests.map((e) => e['end-reason-type'] ?? 'start'), ['start', 7, 'start', 2, 'start']);
  assert.deepEqual(requests.map((e) => e.ids['subscription-adam-id']), ['123', '123', '456', '456', '789']);
});

test('gapless skip captures the old position before the MediaSource clock changes', async () => {
  const { player, mode, clock, requests } = fixture();
  mode('send');
  player.activity.playing();
  clock.currentTime = 31;
  const item = { ...track, track: '456' };
  const mse = Object.assign(Object.create(MseEngine.prototype), {
    base: 120, audio: { currentTime: 151 }, next: { base: 240, item, playlist: { duration: 100 } },
    onTrackChange: (next, at) => player.advance(next, at),
  });
  player.mse = mse;
  for (const key of ['applyVolume', 'showError', 'renderTrackText', 'renderArtwork', 'renderMode', 'updateMediaSession',
    'renderToggle', 'renderProgress', 'emit', 'prepareNext', 'extendQueue']) player[key] = () => {};
  assert.equal(mse.skipToNext(), true);
  player.advance({ ...track, track: '789' });
  await player.activity.flush();
  assert.deepEqual(requests.map((e) => e['end-reason-type'] ?? 'start'), ['start', 2, 'start', 7, 'start']);
  assert.equal(requests[1]['end-position-in-milliseconds'], 31000);
  assert.equal(requests[3]['end-position-in-milliseconds'], 100000);
  assert.equal(requests[4].ids['subscription-adam-id'], '789');
});

test('same-origin activity relay uses fresh authorized credentials, one JSPLAY per POST and no redirects', async (t) => {
  const env = { FANTASTIC_MUSICKIT_TOKEN: 'test-app-a' };
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    return new Response('private upstream detail', { status: calls.length === 1 ? 200 : 403 });
  });
  const events = [];
  const reporter = new PlayReporter({ subscribed: () => true, send: (event) => events.push(event) });
  reporter.start(info);
  reporter.end(4000, 'pause');
  await reporter.flush();
  const post = (event, headers = {}) => handle(new Request('https://app.test/station/play-activity', {
    method: 'POST', headers: { 'content-type': 'application/json', cookie: 'am-mut=test-user-a', ...headers },
    body: JSON.stringify(event),
  }), env);
  assert.equal((await post(events[0], { cookie: '' })).status, 401);
  assert.equal((await post(events[0], { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await post(events)).status, 400);
  assert.equal((await post({ ...events[1], 'end-reason-type': 6 })).status, 400);
  assert.equal((await post({ ...events[1], 'end-position-in-milliseconds': 999999 })).status, 400);
  assert.equal((await post({ ...events[0], 'source-type': 8 })).status, 400);
  assert.equal((await post(events[0])).status, 204);
  env.FANTASTIC_MUSICKIT_TOKEN = 'test-app-b';
  const rejection = await post(events[1], { cookie: 'am-mut=test-user-b' });
  assert.equal(rejection.status, 403);
  assert.doesNotMatch(await rejection.text(), /private upstream detail|test-user|test-app/);
  assert.equal(rejection.headers.get('cache-control'), 'no-store');
  const host = await handle(new Request('https://app.test/assets/host.js'), env);
  const script = await host.text();
  assert.match(script, /"playActivity":true/);
  assert.doesNotMatch(script, /test-app/);
  delete env.FANTASTIC_MUSICKIT_TOKEN;
  assert.equal((await post(events[0])).status, 503);
  assert.equal(calls.length, 2);
  for (const [index, { url, init }] of calls.entries()) {
    assert.equal(url, 'https://universal-activity-service.itunes.apple.com/play');
    assert.equal(init.redirect, 'error');
    assert.equal(init.headers['media-user-token'], index ? 'test-user-b' : 'test-user-a');
    assert.equal(init.headers.authorization, index ? 'Bearer test-app-b' : 'Bearer test-app-a');
    assert.deepEqual(JSON.parse(init.body), { client_id: 'JSCLIENT', event_type: 'JSPLAY', data: [events[index]] });
  }
});
