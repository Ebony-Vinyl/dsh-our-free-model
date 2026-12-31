// Shared by the standalone app and the DSH client fragment build.
export const COMMUNITY = Object.freeze({
  name: 'OFM技术交流[15群]',
  number: '1128351712',
  join: 'https://qm.qq.com/q/ljzhX4vqpy',
  discussions: 'https://github.com/Ebony-Vinyl/dsh-our-free-model/discussions',
})

// Render native SVG nodes in both hosts, without an HTML sink or a remote image.
/** @param {(url: string) => {size: number, modules: boolean[][]}} encode */
export function communityQr(encode) {
  const { size, modules } = encode(COMMUNITY.join)
  const margin = 4
  const paths = []
  for (const [y, row] of modules.entries()) {
    for (const [x, dark] of row.entries()) {
      if (dark) paths.push(`M${x + margin},${y + margin}h1v1h-1z`)
    }
  }
  return { size: size + 2 * margin, path: paths.join('') }
}
