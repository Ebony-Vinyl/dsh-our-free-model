import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkClientBuild } from './build-client.mjs'
import { COMMUNITY, communityQr } from '../src/community.js'
import { buildQrMatrix } from '../vendor/channel-pack/src/raccoon-qr.ts'
import { DICT as desktop } from '../packages/standalone/frontend/i18n.mjs'

// Read a pristine, single-block byte-mode symbol (versions 1–3, ECC M) from
// the SVG path. Use the standard format table, independent of the encoder.
function readInvitation({ size, path }) {
  const n = size - 8
  assert.ok([21, 25, 29].includes(n))
  const grid = Array.from({ length: n }, () => Array(n).fill(0))
  for (const [, col, row] of path.matchAll(/M(\d+),(\d+)h1v1h-1z/g)) {
    const x = Number(col) - 4, y = Number(row) - 4
    assert.ok(x >= 0 && y >= 0 && x < n && y < n, 'the four-module quiet zone stays white')
    grid[y][x] = 1
  }
  const format = [...grid[8].slice(0, 6), grid[8][7], grid[8][8], grid[7][8],
    ...grid.slice(0, 6).reverse().map(row => row[8])].join('')
  const mask = [0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0].indexOf(parseInt(format, 2))
  assert.notEqual(mask, -1)
  let bits = ''
  for (let right = n - 1, up = true; right > 0; right -= 2, up = !up) {
    if (right === 6) right--
    for (let i = 0; i < n; i++) {
      const y = up ? n - 1 - i : i
      for (const x of [right, right - 1]) {
        if (x === 6 || y === 6 || (x < 9 && y < 9) || (x < 9 && y >= n - 8) || (y < 9 && x >= n - 8)) continue
        if (n > 21 && Math.abs(x - n + 7) <= 2 && Math.abs(y - n + 7) <= 2) continue
        const product = x * y, sum = x + y, p = product % 2 + product % 3
        const invert = [sum % 2, y % 2, x % 3, sum % 3, (Math.floor(y / 2) + Math.floor(x / 3)) % 2,
          p, p % 2, (sum % 2 + product % 3) % 2][mask] === 0
        bits += grid[y][x] ^ Number(invert)
      }
    }
  }
  assert.equal(bits.slice(0, 4), '0100')
  const bytes = parseInt(bits.slice(4, 12), 2)
  return Buffer.from(Array.from({ length: bytes }, (_, i) => parseInt(bits.slice(12 + 8 * i, 20 + 8 * i), 2))).toString()
}

test('shared group and local SVG encode the invitation decoded from the uploaded QR', () => {
  assert.ok(Object.isFrozen(COMMUNITY))
  assert.equal(COMMUNITY.name, 'OFM技术交流[7群]')
  assert.equal(COMMUNITY.number, '1109211487')
  assert.equal(COMMUNITY.join, 'https://qm.qq.com/q/xq4ffviuSQ')
  assert.match(COMMUNITY.number, /^\d+$/)
  assert.match(COMMUNITY.name, /^OFM技术交流\[\d+群\]$/)
  assert.match(COMMUNITY.join, /^https:\/\/qm\.qq\.com\/q\/[a-zA-Z0-9_-]+$/)
  assert.equal(COMMUNITY.discussions, 'https://github.com/Ebony-Vinyl/dsh-our-free-model/discussions')
  assert.equal(readInvitation(communityQr(buildQrMatrix)), COMMUNITY.join)
})

test('the built DSH shell uses the same QR, translated About tab, footer and feedback entry', () => {
  const React = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useMemo: fn => fn(), useRef: current => ({ current }), useEffect() {}, useCallback: fn => fn,
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
  }
  let plugin
  const window = {
    localStorage: { getItem: key => key === 'ofm.tab' ? 'community' : null },
    __ModuleLoader__: { load: record => { plugin = record.factory(() => React).__test } },
  }
  new Function('window', checkClientBuild().bytes.toString())(window)
  function nodes(tree) {
    if (Array.isArray(tree)) return tree.flatMap(nodes)
    return tree?.children ? [tree, ...tree.children.flatMap(nodes)] : []
  }
  for (const locale of ['zh', 'en', 'ru']) {
    const t = Object.assign(key => plugin.DICT[locale][key], { locale })
    for (const key of Object.keys(plugin.DICT.zh).filter(key => key.startsWith('community.'))) {
      assert.ok(t(key), `${locale}: ${key}`)
      if (locale !== 'ru') assert.equal(t(key), desktop[locale][key])
    }
    const data = { settings: {}, catalog: [] }
    const shell = nodes(plugin.Shell({ t, data, summary: { data }, counts: {}, stats: {}, ctx: {}, eacLogin: {} }))
    assert.deepEqual(shell.filter(node => node.props?.className === 'ofm_tab').map(node => node.props.id),
      ['ofm-tab-picks', 'ofm-tab-feedback', 'ofm-tab-community'])
    const footer = shell.find(node => node.type === 'footer')
    assert.equal(footer.children[1].children[0], t('nav.tab.community'))
    const page = shell.find(node => node.type?.name === 'CommunityPage')
    const group = nodes(page.type(page.props))
    const svg = group.find(node => node.type === 'svg')
    assert.equal(readInvitation({ size: svg.children[0].props.width, path: svg.children[1].props.d }), COMMUNITY.join)
    assert.equal(group.find(node => node.type === 'code').children[0], COMMUNITY.number)
    assert.deepEqual(group.filter(node => node.type === 'a').map(node => node.props.href),
      locale === 'zh' ? [COMMUNITY.join] : [COMMUNITY.join, COMMUNITY.discussions])
    const card = nodes(plugin.FeedbackPage({ t })).find(node => node.props?.className === 'ofm_community_card')
    assert.equal(card.children[0].children[0], t('community.chat'))
  }
})
