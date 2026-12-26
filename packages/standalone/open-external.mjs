import { openExternal as launch } from '../../src/open-external.js'

export function openExternal(value, options) {
  return launch(value, { ...options, desktopShell: true })
}
