import { MobileRuntimeProvider } from './state'
import { MobileShell } from './shell'
import { ErrorBoundary, ToastProvider } from './ui'

export function MobileRoot() {
  return (
    <ErrorBoundary>
      <ToastProvider>
        <MobileRuntimeProvider>
          <MobileShell />
        </MobileRuntimeProvider>
      </ToastProvider>
    </ErrorBoundary>
  )
}
