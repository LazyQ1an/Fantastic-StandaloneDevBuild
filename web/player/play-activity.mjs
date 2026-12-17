// 每次真正开始播放到暂停或切换之间算一段。只在两端读时钟，不监听进度条。
// 账号凭据只在同源服务端处理。这里不持有用户或开发者令牌。
const REASONS = { pause: 3, skip: 2, complete: 7, stop: 5, exit: 17 };
const ms = (seconds) => Math.round(seconds * 1000);
const position = (value, duration) => Math.min(duration, Math.max(0, Math.round(value) || 0));

// 局域网 HTTP 下没有 randomUUID，仍可用 getRandomValues。
function eventId() {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (n, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + n.toString(16).padStart(2, '0')).join('');
}

function container(item) {
  const album = item.albumId || /\/album\/(?:[^/?#]+\/)?(\d+)(?:[/?#]|$)/i.exec(item.albumHref || '')?.[1];
  if (/^\d+$/.test(album)) return { 'container-type': 3, 'container-ids': { 'album-adam-id': String(album) } };
  if (item.playlistId) return { 'container-type': 2, 'container-ids': { 'playlist-global-id': item.playlistId } };
  if (item.stationId) return { 'container-type': 1, 'container-ids': { 'radio-station-id': item.stationId } };
  return {};
}

export function trackInfo(item, seconds, subscribed) {
  if (!item || item.source !== 'apple' || !/^[1-9]\d{0,18}$/.test(item.track)) return null;
  const actual = ms(item.duration);
  const duration = Math.round(item.durationMs) || actual;
  if (!Number.isSafeInteger(duration) || duration <= 0 || item.isPreview || item.variant?.isPreview) return null;
  // 只过滤试听。完整的短曲仍然有资格上报。
  if (actual > 0 && actual <= 31000 && (duration > actual + 1500 || !subscribed && !item.durationMs)) return null;
  return { songId: String(item.track), durationMs: duration, positionMs: ms(seconds), ...container(item) };
}

export class PlayReporter {
  constructor({ send, subscribed, now = () => performance.now(), onError = () => {} }) {
    this.send = send;
    this.subscribed = subscribed;
    this.now = now;
    this.onError = onError;
    this.session = null;
    this.queue = Promise.resolve();
    this.generation = 0;
  }

  enqueue(fields) {
    const generation = this.generation;
    const event = {
      type: 1, 'media-type': 0, 'source-type': 10,
      // UTC 下也保持与 JSON 往返后的值一致，避免生成 -0。
      'utc-offset-in-seconds': -new Date().getTimezoneOffset() * 60 || 0,
      'sb-enabled': this.subscribed(), 'private-enabled': false, offline: false, 'siri-initiated': false,
      'persistent-id': eventId(),
      'build-version': 'Fantastic ' + (globalThis.FANTASTIC_HOST?.version || 'dev'),
      'user-agent': globalThis.navigator?.userAgent || 'Fantastic',
      ...fields,
    };
    this.queue = this.queue.then(() => {
      if (generation === this.generation) return this.send(event);
    }).catch((error) => {
      try { this.onError(error); } catch {}
    });
  }

  start({ songId, durationMs, positionMs = 0, ...context }) {
    if (this.session || !songId || !Number.isSafeInteger(durationMs) || durationMs <= 0) return;
    const fields = {
      ids: { 'subscription-adam-id': songId }, ...context,
      'media-duration-in-milliseconds': durationMs,
      'start-position-in-milliseconds': position(positionMs, durationMs),
    };
    this.session = { fields, started: this.now() };
    this.enqueue({ ...fields, 'event-type': 1, 'milliseconds-since-play': 0 });
  }

  end(positionMs, reason) {
    if (!this.session || !Object.hasOwn(REASONS, reason)) return;
    const { fields, started } = this.session;
    this.session = null;
    this.enqueue({
      ...fields, 'event-type': 0, 'end-reason-type': REASONS[reason],
      'end-position-in-milliseconds': position(positionMs, fields['media-duration-in-milliseconds']),
      'milliseconds-since-play': Math.max(0, Math.round(this.now() - started)),
    });
  }

  reset() {
    this.generation++;
    this.session = null;
  }

  flush() { return this.queue; }
}

async function postActivity(event) {
  const response = await fetch('/station/play-activity', {
    method: 'POST', credentials: 'same-origin', redirect: 'error', keepalive: true,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event),
    signal: AbortSignal.timeout(15000),
  });
  if (response.status !== 204) throw new Error('HTTP ' + response.status);
}

/** 任何上报异常都留在这里。设置或账号变化时撤掉等待发送的旧事件。 */
export function connectActivity(player, { prefs, tokenTail, onTokenChange, post = postActivity }) {
  const settings = () => prefs.get('playback');
  const identity = () => {
    const mode = settings().activity;
    return mode === 'send' ? (tokenTail() ? 'send/' + tokenTail() : 'off') : mode;
  };
  let active = identity();
  const warn = (error) => console.warn('[Fantastic] Apple Music activity', error.message);
  const reporter = new PlayReporter({
    subscribed: () => settings().subscribed,
    send(event) {
      if (active !== identity()) return;
      if (active === 'local') console.info('[Fantastic] JSPLAY', event);
      else if (active.startsWith('send/')) return post(event);
    },
    onError: warn,
  });

  const activity = {
    playing(seconds) {
      try {
        if (active === 'off' || reporter.session || !player.current) return;
        const clock = player.transport();
        if (clock.paused) return;
        const info = trackInfo(player.current, seconds ?? clock.currentTime, settings().subscribed);
        if (info) reporter.start(info);
      } catch (error) { warn(error); }
    },
    finish(reason, seconds) {
      try {
        if (reporter.session) reporter.end(ms(seconds ?? player.transport().currentTime), reason);
      } catch (error) { warn(error); }
    },
    flush: () => reporter.flush(),
  };
  const update = () => {
    const next = identity();
    if (next === active) return;
    reporter.reset();
    active = next;
  };
  prefs.onChange((section) => { if (section === 'playback') update(); });
  onTokenChange(update);
  globalThis.addEventListener?.('storage', update);
  globalThis.addEventListener?.('pagehide', () => { activity.finish('exit'); void activity.flush(); });
  globalThis.addEventListener?.('pageshow', (event) => { if (event.persisted) activity.playing(); });
  return activity;
}
