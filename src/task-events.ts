import { useEffect, useRef } from 'react'

// Reuse the owner's authenticated notice stream, including reconnect snapshots.
export function useTaskEvents(refresh: () => void) {
  const latest = useRef(refresh)
  latest.current = refresh
  useEffect(() => {
    const reload = () => latest.current()
    window.addEventListener('egri-task-change', reload)
    return () => window.removeEventListener('egri-task-change', reload)
  }, [])
}
