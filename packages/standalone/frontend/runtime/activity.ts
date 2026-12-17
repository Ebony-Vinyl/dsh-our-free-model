import { createContext, useEffect, useState } from 'react'

export const PageActivity = createContext(true)

export function useDocumentActive() {
  const [active, setActive] = useState(() => !document.hidden && navigator.onLine !== false)
  useEffect(() => {
    const update = () => setActive(!document.hidden && navigator.onLine !== false)
    document.addEventListener('visibilitychange', update)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])
  return active
}
