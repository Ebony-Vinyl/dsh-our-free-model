/**
 * The recommendation page's rendering, without a browser.
 *
 * The page has one job — send the reader to a repository to press Star — so the
 * checks below are about exactly that: every card exists, each one's star button
 * and second action point at that project's own repository, and the numbers are
 * real or absent. A missing number must leave the row out rather than print a
 * placeholder, because a page whose whole argument is "these figures are live"
 * loses that argument the moment one of them is invented.
 *
 * Run: node scripts/picks-ui-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { PICK_REPOS } from '../src/picks.js'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let record
let picksFixture
const react = {
  createElement: (type, props, ...children) => ({
    type, props: { ...props, ...children.length ? { children: children.length === 1 ? children[0] : children } : {} }, children,
  }),
  Fragment: 'fragment',
  useState: initial => {
    const value = typeof initial === 'function' ? initial() : initial
    return [picksFixture !== undefined && value?.status === 'loading'
      ? { status: 'ready', data: { repos: picksFixture }, error: '' } : value, () => {}]
  },
  useEffect: () => {},
  useMemo: factory => factory(),
  useCallback: fn => fn,
  useRef: () => ({ current: null }),
}
new Function('window', 'document', 'navigator', source)(
  { __ModuleLoader__: { load: value => { record = value } } },
  { createElement: () => ({ setAttribute() {}, style: {}, remove() {} }), head: { appendChild() {} }, body: { appendChild() {}, removeChild() {} } },
  { language: 'zh-CN' })
const { PicksPage, RecoCard, DICT } = record.factory(name => {
  if (name === 'react') return react
  if (name === 'react-dom') return { createPortal: (children, container) => ({ type: 'portal', children, container }) }
  throw new Error(`the browser half may only require react or react-dom; it asked for "${name}"`)
}).__test

let failures = 0
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`) } catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}

function flatten(value, out = []) {
  if (Array.isArray(value)) { for (const child of value) flatten(child, out); return out }
  if (value === null || value === undefined || typeof value === 'boolean') return out
  if (typeof value === 'object') {
    out.push(value)
    // The stub React does not execute function components, so the walk does it:
    // a page made of cards can only be checked as a tree once the cards are in it.
    flatten(typeof value.type === 'function' ? value.type(value.props) : value.children, out)
  } else out.push(value)
  return out
}
const nodes = tree => flatten(tree)
const text = tree => nodes(tree).filter(node => typeof node === 'string').join(' ')
const withClass = (tree, className) => nodes(tree).filter(node => typeof node === 'object' && String(node.props?.className ?? '').split(/\s+/).includes(className))

/** The page's `t` carries the locale as a property; `ago()` reads it from there. */
const zh = key => key
zh.locale = 'zh-CN'

const CARD = {
  t: zh, index: 0, mark: 'M0 0', name: 'EAC-Desktop', repo: 'Ebony-Vinyl/EAC-Desktop',
  badge: 'badge', tagline: 'tagline', body: 'body', chips: ['c1', 'c2', 'c3', 'c4'],
  repoUrl: 'https://github.com/Ebony-Vinyl/EAC-Desktop', extraUrl: 'https://github.com/Ebony-Vinyl/EAC-Desktop/releases', extraLabel: 'Download',
}
const STAT = { id: 'eac-desktop', repo: 'Ebony-Vinyl/EAC-Desktop', stars: 2034, forks: 74, pushedAt: Date.now() - 3 * 24 * 60 * 60_000, stale: false }

check('a card carries the project, its four chips and both actions', () => {
  const tree = RecoCard({ ...CARD, stat: STAT })
  assert.equal(withClass(tree, 'ofm_reconame')[0].children[0], 'EAC-Desktop')
  assert.equal(withClass(tree, 'ofm_recorepo')[0].children[0], 'Ebony-Vinyl/EAC-Desktop')
  assert.equal(withClass(tree, 'ofm_recochip').length, 4)
  assert.equal(text(tree).includes('tagline'), true)
})

check('the star button is the project repository, opened safely', () => {
  const tree = RecoCard({ ...CARD, stat: STAT })
  const stars = withClass(tree, 'ofm_recostar')
  assert.equal(stars.length, 1)
  assert.equal(stars[0].props.href, 'https://github.com/Ebony-Vinyl/EAC-Desktop')
  assert.equal(stars[0].props.target, '_blank')
  assert.equal(stars[0].props.rel, 'noreferrer noopener')
  const extra = withClass(tree, 'ofm_recogo')
  assert.equal(extra[0].props.href, 'https://github.com/Ebony-Vinyl/EAC-Desktop/releases')
  assert.equal(extra[0].props.target, '_blank')
})

check('live numbers render with separators and their labels', () => {
  const tree = RecoCard({ ...CARD, stat: STAT })
  const facts = withClass(tree, 'ofm_recofact')
  assert.equal(facts.length, 3, 'stars, forks, last push')
  assert.equal(text(facts[0]).includes('2,034'), true)
  assert.equal(text(facts[1]).includes('74'), true)
  assert.equal(text(facts[2]).includes('3 天前'), true)
})

check('no numbers at all leaves no placeholder behind', () => {
  const tree = RecoCard({ ...CARD, stat: null })
  assert.equal(withClass(tree, 'ofm_recofact').length, 0)
  assert.equal(text(tree).includes('—'), false, 'no em-dash stand-in for a missing figure')
  assert.equal(withClass(tree, 'ofm_recostar').length, 1, 'the ask survives without the numbers')
})

check('a stale count is shown, but marked as cached', () => {
  const tree = RecoCard({ ...CARD, stat: { ...STAT, stale: true } })
  const fact = withClass(tree, 'ofm_recofact')[0]
  assert.equal(text(fact).includes('2,034'), true)
  assert.equal(text(fact).includes('picks.stale'), true)
})

check('a repo whose numbers never arrived still renders its card', () => {
  const tree = RecoCard({ ...CARD, stat: { id: 'eac-desktop', repo: 'Ebony-Vinyl/EAC-Desktop', stale: true } })
  assert.equal(withClass(tree, 'ofm_recofact').length, 0)
  assert.equal(withClass(tree, 'ofm_recostar').length, 1)
})

check('cards and safe links follow the host roster with AJK last', () => {
  const tree = PicksPage({ t: zh })
  assert.deepEqual(withClass(tree, 'ofm_reconame').map(text), ['EAC-Desktop', 'EAC-Pack', 'EAC-design-world', 'AJK'])
  assert.deepEqual(withClass(tree, 'ofm_recorepo').map(text), PICK_REPOS.map(row => row.repo))
  assert.deepEqual(withClass(tree, 'ofm_recostar').map(node => node.props.href), PICK_REPOS.map(row => `https://github.com/${row.repo}`))
  const ajk = withClass(tree, 'ofm_recocard').at(-1)
  assert.equal(withClass(ajk, 'ofm_recochip').length, 4)
  assert.equal(withClass(ajk, 'ofm_recogo')[0].props.href, 'https://github.com/zixin947/ajk#安装')
  for (const link of nodes(ajk).filter(node => node.type === 'a')) {
    assert.equal(link.props.target, '_blank')
    assert.equal(link.props.rel, 'noreferrer noopener')
  }
  assert.ok(text(tree).includes('picks.foot'))
})

check('AJK displays its own readings and localized copy in every language', () => {
  picksFixture = [{ id: 'ajk', stars: 13, forks: 0, pushedAt: STAT.pushedAt }]
  for (const locale of ['zh', 'en', 'ru']) {
    const t = Object.assign(key => DICT[locale][key] ?? key, { locale })
    const card = withClass(PicksPage({ t }), 'ofm_recocard').at(-1)
    assert.ok(text(card).includes('Agent Junk Killer'))
    assert.ok(!text(card).includes('picks.'))
    const facts = withClass(card, 'ofm_recofact').map(text)
    assert.equal(facts.length, 3)
    assert.equal(facts[0], `13 ${t('picks.stars')}`)
    assert.equal(facts[1], `0 ${t('picks.forks')}`)
    assert.ok(facts[2].includes(t('picks.updated')))
  }
  picksFixture = undefined
})

check('translated totals count only projects with real star readings', () => {
  for (const locale of ['zh', 'en', 'ru']) {
    const t = Object.assign(key => DICT[locale][key] ?? key, { locale })
    for (const [repos, count, total] of [
      [[{ id: 'eac-desktop', stars: 2056 }, { id: 'eac-pack', stars: 57 }, { id: 'eac-design-world', stars: 10 }, { id: 'ajk', stars: 13 }], 4, 2136],
      [[{ id: 'eac-desktop', stars: 2056 }, { id: 'eac-pack', stars: 57 }, { id: 'eac-design-world' }], 2, 2113],
      [[{ id: 'eac-desktop', stars: 12 }, { id: 'eac-pack', stars: 0 }, { id: 'eac-design-world', stars: NaN }], 2, 12],
    ]) {
      picksFixture = repos
      const page = text(PicksPage({ t }))
      const expected = DICT[locale]['picks.totalStars'].replace('{c}', String(count)).replace('{n}', total.toLocaleString('en-US'))
      assert.ok(page.includes(expected), `${locale}: ${expected}`)
      assert.ok(!page.includes('{c}') && !page.includes('{n}'))
    }
    for (const repos of [[], [{ id: 'eac-desktop' }], [{ id: 'eac-desktop', stars: 0 }]]) {
      picksFixture = repos
      const page = text(PicksPage({ t }))
      assert.ok(!page.includes(t('picks.totalStars').split(/{[cn]}/)[1]))
      assert.equal(withClass(PicksPage({ t }), 'ofm_recocard').length, PICK_REPOS.length)
    }
    for (const key of ['picks.sub', 'picks.foot', 'picks.totalStars']) {
      assert.ok(!/同一作者|same author|одного автора|两个|两张|\bboth\b|\btwo\b/i.test(DICT[locale][key]))
    }
  }
  picksFixture = undefined
})

console.log(failures === 0 ? '\npicks-ui: four cards with working links' : `\n${failures} check(s) failed`)
process.exitCode = failures === 0 ? 0 : 1
