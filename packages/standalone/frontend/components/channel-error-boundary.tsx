import { Component, createElement, type ReactNode } from 'react'
import { t } from '../i18n.mjs'

export class ChannelErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean; generation: number }> {
  state = { failed: false, generation: 0 }

  static getDerivedStateFromError() { return { failed: true } }

  render() {
    if (this.state.failed) return createElement('div', { className: 'channel-error', role: 'alert' },
      createElement('span', null, t('ui.channelFailed')),
      createElement('button', { type: 'button', className: 'text-button', onClick: () => this.setState(state => ({ failed: false, generation: state.generation + 1 })) }, t('action.retry')))
    return createElement('div', { key: this.state.generation }, this.props.children)
  }
}
