import { useEffect, useRef, useState } from 'react'
import { api, initials, timeAgo } from './api'
import './Header.css'

const POLL_MS = 60000
const KIND_ICONS = { 'auto-submit': '!', 'exam-live': '●', 'exam-open': '▶' }

// Close a popover on outside click or Escape.
function useDismiss(ref, open, close) {
  useEffect(() => {
    if (!open) return
    const onDown = event => { if (!ref.current?.contains(event.target)) close() }
    const onKey = event => { if (event.key === 'Escape') close() }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey) }
  }, [ref, open, close])
}

const seenKey = email => `quizly_seen_notifications_${email.toLowerCase()}`
const readSeen = email => { try { return new Set(JSON.parse(localStorage.getItem(seenKey(email)) || '[]')) } catch { return new Set() } }

export function NotificationsMenu({ user, onNavigate }) {
  const ref = useRef(null)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState([])
  const [seen, setSeen] = useState(() => readSeen(user.email))
  const [error, setError] = useState('')
  useEffect(() => {
    const load = () => api.get('/notifications', { params: { email: user.email } })
      .then(({ data }) => { setItems(data.items); setError('') })
      .catch(() => setError('Could not load notifications.'))
    load()
    const timer = window.setInterval(load, POLL_MS)
    return () => window.clearInterval(timer)
  }, [user.email])
  const close = () => setOpen(false)
  useDismiss(ref, open, close)
  const unseen = items.filter(item => !seen.has(item.id)).length
  const toggle = () => {
    if (!open && items.length) {
      // Opening the panel marks everything in it as seen (kept per person in this browser).
      const next = new Set([...seen, ...items.map(item => item.id)])
      setSeen(next)
      try { localStorage.setItem(seenKey(user.email), JSON.stringify([...next].slice(-300))) } catch { /* private mode: badge just resets */ }
    }
    setOpen(value => !value)
  }
  return <div className="header-menu" ref={ref}>
    <button type="button" className="icon-button notification-bell" aria-label={unseen ? `Notifications, ${unseen} new` : 'Notifications'} aria-expanded={open} onClick={toggle}>
      <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z" /></svg>
      {unseen > 0 && <b className="notification-count">{unseen > 9 ? '9+' : unseen}</b>}
    </button>
    {open && <section className="header-popover notifications-panel" aria-label="Notifications">
      <header><strong>Notifications</strong><small>{items.length ? `${items.length} item${items.length === 1 ? '' : 's'}` : ''}</small></header>
      {error && <p className="popover-empty">{error}</p>}
      {!error && !items.length && <p className="popover-empty">You’re all caught up.</p>}
      <ul>{items.map(item => <li key={item.id}>
        <button type="button" className={`notification-item ${item.kind}`} onClick={() => { onNavigate(item.section); close() }}>
          <span className="notification-icon" aria-hidden="true">{KIND_ICONS[item.kind] || '•'}</span>
          <span className="notification-copy"><strong>{item.title}</strong><small>{item.detail}</small></span>
          {item.time && <time dateTime={item.time}>{timeAgo(item.time)}</time>}
        </button>
      </li>)}</ul>
    </section>}
  </div>
}

export function ProfileMenu({ user, theme, setTheme, onLogout }) {
  const ref = useRef(null)
  const [open, setOpen] = useState(false)
  const close = () => setOpen(false)
  useDismiss(ref, open, close)
  const dark = theme === 'dark'
  return <div className="header-menu" ref={ref}>
    <button type="button" className="top-avatar" aria-label={`Profile menu for ${user.name}`} aria-expanded={open} onClick={() => setOpen(value => !value)}>{initials(user.name)}</button>
    {open && <section className="header-popover profile-panel" aria-label="Profile">
      <div className="profile-card">
        <span className="profile-card-avatar" aria-hidden="true">{initials(user.name)}</span>
        <div><strong>{user.name}</strong><small>{user.email}</small><span className="role-chip">{user.role}</span></div>
      </div>
      <button type="button" className="profile-row" role="switch" aria-checked={dark} onClick={() => setTheme(dark ? 'light' : 'dark')}>
        <span>Dark mode</span><span className={`switch ${dark ? 'on' : ''}`} aria-hidden="true"><i /></span>
      </button>
      <button type="button" className="profile-row sign-out" onClick={() => { close(); onLogout() }}>Sign out</button>
    </section>}
  </div>
}
