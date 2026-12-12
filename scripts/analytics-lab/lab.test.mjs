import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expect } from 'playwright/test';
import { openPreview, origin } from './preview.mjs';

const fixture = `<!doctype html><html lang="ko"><head><meta charset="utf-8">
<title>가상 홈</title></head><body>
<main><h1>CanaryHeading</h1><button id="cta">CanaryClick</button>
<div data-private>CanaryBlocked</div><input id="sample" value="CanaryInitial"></main>
</body></html>`;

async function launch(t, html) {
    const traffic = [], unexpected = [];
    const { browser, page } = await openPreview({
        headless: true, fixture: html, onPayload: data => traffic.push(data), onBlocked: path => unexpected.push(path),
    });
    t.after(async () => {
        const errors = await page.pageErrors();
        await browser.close();
        assert.deepEqual(unexpected, []);
        assert.deepEqual(errors, []);
    });
    const start = async () => {
        await page.check('#synthetic');
        await page.click('#start', { timeout: 3000 });
        await expect(page.locator('#lab-status')).toHaveText('수집 중');
        await page.waitForFunction(() => window.posthog?.sessionRecordingStarted(), null, { timeout: 5000 });
    };
    const events = () => traffic.flatMap(t => JSON.parse(t.body));
    return { page, start, traffic, events };
}

test('real PostHog SDK masks synthetic inputs and refuses URLs outside the clean home', async t => {
    const { page, start, traffic, events } = await launch(t, fixture);
    for (const path of ['/write/', '/admin/', '/complete/', '/?secret=CanaryUrl', '/#CanaryUrl']) {
        await page.goto(origin + path);
        await page.check('#synthetic');
        await expect(page.locator('#start')).toBeDisabled();
        assert.equal(await page.evaluate(() => !!window.posthog), false);
    }
    await page.goto(origin);
    await expect(page.locator('#start')).toBeDisabled();
    await page.click('#cta');
    assert.equal(await page.evaluate(() => !!window.posthog), false);
    assert.equal(traffic.length, 0);
    await start();
    await page.fill('#sample', 'CanaryTyped');
    await page.click('#cta');
    await expect.poll(() => events().some(e => e.event === '$snapshot'), { timeout: 12000 }).toBe(true);
    assert.ok(events().some(e => e.event === '$autocapture' && e.properties.$event_type === 'click'));
    const frames = events().filter(e => e.event === '$snapshot').flatMap(e => e.properties.$snapshot_data);
    assert.ok(frames.some(e => e.type === 2 && e.data.node), 'inspect an uncompressed full snapshot');
    assert.ok(frames.some(e => e.type === 3 && e.data.source === 5 && /^\*+$/.test(e.data.text)), 'inspect a masked input change');
    assert.deepEqual(JSON.stringify(traffic).match(/.{0,12}(?:Canary|https?:|127\.0\.0\.1|\$current_url).{0,20}/gi), null);
    await page.click('#stop');
    assert.equal(await page.evaluate(() => window.posthog.sessionRecordingStarted()), false);
    const sent = traffic.length;
    await page.click('#cta');
    await page.fill('#sample', 'CanaryAfter');
    await page.waitForTimeout(3400);
    await page.goto(origin + '/write/');
    assert.equal(traffic.length, sent);
});

test('interactive built home shows intercepted counts, stops, restarts and blocks navigation', async t => {
    const { page, start, traffic, events } = await launch(t);
    const menu = async () => {
        await page.locator('#home-menu-toggle').click();
        await expect(page.locator('#home-menu-panel')).toBeVisible();
        await page.locator('#home-menu-close').click();
    };
    const count = name => events().filter(e => e.event === name).length;
    await expect(page.locator('#start')).toBeDisabled();
    await expect(page.locator('#lab-status')).toHaveText('꺼짐');
    await menu();
    assert.equal(await page.evaluate(() => !!window.posthog), false);
    assert.equal(traffic.length, 0);
    await start();
    await menu();
    await expect.poll(() => count('$snapshot'), { timeout: 12000 }).toBeGreaterThan(0);
    assert.ok(count('$autocapture') > 0);
    await expect(page.locator('#clicks')).toHaveText(String(count('$autocapture')));
    await expect(page.locator('#snapshots')).toHaveText(String(count('$snapshot')));
    assert.ok(events().some(e => e.event === '$snapshot' && JSON.stringify(e).includes('home-menu-panel')));
    assert.deepEqual(JSON.stringify(events()).match(/.{0,12}(?:Canary|https?:|127\.0\.0\.1|\$current_url|지금 떠오른|가상 데이터만).{0,20}/gi), null);
    await page.click('#stop');
    await expect(page.locator('#lab-status')).toHaveText('중지됨');
    await expect(page.locator('#synthetic')).not.toBeChecked();
    assert.equal(await page.evaluate(() => window.posthog.sessionRecordingStarted()), false);
    const stopped = traffic.length;
    await menu();
    assert.equal(traffic.length, stopped);
    const previous = count('$autocapture');
    const previousSnapshots = count('$snapshot');
    await start();
    await menu();
    await expect.poll(() => count('$autocapture')).toBeGreaterThan(previous);
    await expect.poll(() => count('$snapshot'), { timeout: 12000 }).toBeGreaterThan(previousSnapshots);
    await expect(page.locator('#snapshots')).toHaveText(String(count('$snapshot')));
    const last = traffic.length;
    await page.locator('#hero-cta-button').click();
    await page.waitForURL(origin + '/write/');
    await expect(page.locator('a[href="/"]')).toHaveText('가상 홈으로 돌아가기');
    assert.equal(await page.evaluate(() => !!window.posthog), false);
    assert.equal(traffic.length, last);
    await page.click('a[href="/"]');
    await expect(page.locator('#start')).toBeDisabled();
    await expect(page.locator('#clicks')).toHaveText('0');
    await start();
    await page.uncheck('#synthetic');
    await expect(page.locator('#lab-status')).toHaveText('중지됨');
    assert.equal(await page.evaluate(() => window.posthog.sessionRecordingStarted()), false);
    await start();
    await page.evaluate(() => { location.hash = 'CanaryUrl'; });
    await expect(page.locator('#lab-status')).toHaveText('중지됨');
    assert.equal(await page.evaluate(() => window.posthog.sessionRecordingStarted()), false);
    for (const path of ['/admin/', '/inquiries/', '/?secret=CanaryUrl']) {
        await page.goto(origin + path);
        assert.equal(await page.evaluate(() => !!window.posthog || !!document.querySelector('#start')), false);
    }
    assert.equal(traffic.length, last);
});
