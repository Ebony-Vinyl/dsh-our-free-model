import { createRoot } from 'react-dom/client'
import { MobileRoot } from './mobile/index'
import './mobile/styles.css'

createRoot(document.getElementById('root')!).render(<MobileRoot />)

if ('serviceWorker' in navigator && location.pathname.startsWith('/mobile')) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/mobile-sw.js', { scope: '/' }).catch(() => {})
  }, { once: true })
}
