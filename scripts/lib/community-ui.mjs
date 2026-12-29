import assert from 'node:assert/strict'
import path from 'node:path'
import { COMMUNITY, communityQr } from '../../src/community.js'
import { buildQrMatrix } from '../../vendor/channel-pack/src/raccoon-qr.ts'

export async function snapshot(target, name) {
  if (process.env.OFM_UI_SCREENSHOTS) {
    await target.screenshot({ path: path.join(process.env.OFM_UI_SCREENSHOTS, name + '.png'), animations: 'disabled' })
  }
}

export async function verifyCommunity(page, selector, locale, name) {
  const panel = page.locator(selector)
  await panel.waitFor()
  assert.ok((await panel.innerText()).includes(COMMUNITY.name))
  assert.equal(await panel.locator('code').textContent(), COMMUNITY.number)
  const links = await panel.locator('a').evaluateAll(list => list.map(a => [a.href, a.target, a.rel]))
  const urls = locale === 'zh' ? [COMMUNITY.join] : [COMMUNITY.join, COMMUNITY.discussions]
  assert.deepEqual(links, urls.map(url => [url, '_blank', 'noopener noreferrer']))
  if (locale !== 'zh') assert.ok((await panel.innerText()).includes('QQ Group (Chinese)'))
  const qr = panel.locator('figure svg')
  assert.equal(await qr.isVisible(), page.viewportSize().width > 560)
  if (await qr.isVisible()) {
    assert.equal(await qr.locator('path').getAttribute('d'), communityQr(buildQrMatrix).path)
    assert.equal(await qr.locator('rect').getAttribute('fill'), '#fff')
    await snapshot(qr, name + '-qr')
  }
  await snapshot(page, name)
  assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await panel.locator('button').last().click()
  await panel.locator('[role=status]:not(:empty)').waitFor()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), COMMUNITY.number)
}
