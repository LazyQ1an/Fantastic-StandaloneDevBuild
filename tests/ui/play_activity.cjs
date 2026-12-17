// 只在离线测试页驱动媒体事件。同源接口由 fixture 接收，禁止任何外部请求。
const assert = require('node:assert/strict');
const { chromium } = require(process.argv[2] || 'playwright');
const { serveWeb } = require('../support/web.cjs');

(async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 850 } });
    const events = [], logs = [], errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (line) => { if (line.text().includes('JSPLAY')) logs.push(line.text()); });
    await page.route('**/*', (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.host !== 'am.test') return route.abort();
      if (url.pathname === '/assets/host.js') return route.fulfill({
        contentType: 'text/javascript', body: 'window.FANTASTIC_HOST={serverWrapper:true,playActivity:true};',
      });
      if (url.pathname === '/station/play-activity') {
        events.push(request.postDataJSON());
        return route.fulfill({ status: events.length === 1 ? 503 : 204 });
      }
      if (url.pathname.startsWith('/amp/')) return route.fulfill({ json: { data: [] } });
      if (url.pathname === '/status') return route.fulfill({ json: { code: 0, regions: ['cn'] } });
      return serveWeb(route, url);
    });
    await page.addInitScript(() => {
      localStorage.setItem('am-hook:lang', 'zh-Hans');
      localStorage.setItem('am-hook:station-token', 'sample');
    });
    await page.goto('http://am.test/settings#play-activity');
    const group = page.locator('#play-activity');
    await group.waitFor();
    assert.equal(await group.getByRole('radio', { name: '关闭', exact: true }).getAttribute('aria-checked'), 'true');
    await page.evaluate(() => {
      const p = window.AmApp.player;
      p.current = { source: 'apple', mode: 'mse', track: '1234', duration: 120, albumId: '1230' };
      for (const [name, value] of Object.entries({ paused: false, currentTime: 0, ended: false, readyState: 4 })) {
        Object.defineProperty(p.audio, name, { value, writable: true });
      }
      p.audio.pause = () => { p.audio.paused = true; p.audio.dispatchEvent(new Event('pause')); };
      p.audio.play = async () => { p.audio.paused = false; p.audio.dispatchEvent(new Event('playing')); };
      p.audio.dispatchEvent(new Event('playing'));
      p.pause();
      return p.activity.flush();
    });
    assert.equal(logs.length + events.length, 0);
    await group.getByRole('radio', { name: '本地调试' }).click();
    await page.evaluate(async () => {
      const p = window.AmApp.player;
      await p.audio.play();
      p.pause();
      await p.activity.flush();
    });
    assert.equal(logs.length, 2);
    assert.equal(events.length, 0);
    await group.getByRole('radio', { name: '发送给 Apple' }).click();
    await page.evaluate(async () => {
      const p = window.AmApp.player;
      await p.audio.play();
      for (const type of ['timeupdate', 'waiting', 'playing', 'playing']) p.audio.dispatchEvent(new Event(type));
      p.audio.currentTime = 18.25;
      p.toggle();
      p.toggle();
      p.audio.currentTime = 120;
      p.audio.ended = true;
      p.audio.pause();
      p.audio.dispatchEvent(new Event('ended'));
      await p.activity.flush();
    });
    assert.deepEqual(events.map((e) => e['end-reason-type'] ?? 'start'), ['start', 3, 'start', 7]);
    assert.equal(events[2]['start-position-in-milliseconds'], 18250);
    assert.equal(events[0]['container-ids']['album-adam-id'], '1230');
    assert.deepEqual(errors, []);
    console.log('play activity UI ok');
  } finally { await browser.close(); }
})().catch((error) => { console.error(error); process.exitCode = 1; });
