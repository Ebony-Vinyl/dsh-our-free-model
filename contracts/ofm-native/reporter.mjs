import { tap } from 'node:test/reporters'
import path from 'node:path'

// node --test treats an empty file as one passing test. Count registered tests
// separately so an empty file can never satisfy a required check.
export default async function* reporter(source) {
  let assertions = 0
  async function* observe() {
    for await (const event of source) {
      if (['test:pass', 'test:fail'].includes(event.type)) {
        const name = event.data.name
        if (name !== process.env.OFM_TEST_SCRIPT_ABSOLUTE && name !== path.basename(process.env.OFM_TEST_SCRIPT_ABSOLUTE ?? '') && event.data.details?.type !== 'suite') assertions++
      }
      yield event
    }
  }
  yield* tap(observe())
  yield `# ofmAssertions ${assertions}\n`
}
