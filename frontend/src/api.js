import axios from 'axios'

export const api = axios.create({ baseURL: import.meta.env.VITE_API_URL || `http://${window.location.hostname || '127.0.0.1'}:8000/api` })

// The sign-in session ({ token, user }) lives in this browser; the token goes with every API request.
const SESSION_KEY = 'quizly_session'
export const readSession = () => { try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null') } catch { return null } }
export const saveSession = session => { try { localStorage.setItem(SESSION_KEY, JSON.stringify(session)) } catch { /* private mode */ } }
export const clearSession = () => { try { localStorage.removeItem(SESSION_KEY); localStorage.removeItem('quizly_demo_profile') } catch { /* private mode */ } }

api.interceptors.request.use(config => {
  const token = readSession()?.token
  if (token) config.headers.Authorization = `Bearer ${token}`
  return config
})
// An expired or revoked session sends the person back to the sign-in screen, which shows the reason (for example
// "signed in on another device").
const SIGNOUT_REASON_KEY = 'quizly_signout_reason'
export const takeSignOutReason = () => { try { const reason = sessionStorage.getItem(SIGNOUT_REASON_KEY); sessionStorage.removeItem(SIGNOUT_REASON_KEY); return reason || '' } catch { return '' } }
api.interceptors.response.use(response => response, error => {
  const url = String(error.config?.url || '')
  if (error.response?.status === 401 && readSession() && (!url.startsWith('/auth/') || url === '/auth/me')) {
    const reason = error.response.data?.detail
    try { if (typeof reason === 'string') sessionStorage.setItem(SIGNOUT_REASON_KEY, reason) } catch { /* private mode */ }
    clearSession(); window.location.reload()
  }
  return Promise.reject(error)
})

// Google's sign-in library, loaded only on the sign-in screen (the page reloads after sign-in, so it never
// stays loaded during an exam, where foreign scripts count as a browser extension).
let googleLibrary = null
export const loadGoogleLibrary = () => {
  googleLibrary ||= new Promise((resolve, reject) => {
    if (window.google?.accounts?.id) { resolve(window.google); return }
    const script = Object.assign(document.createElement('script'), { src: 'https://accounts.google.com/gsi/client', async: true })
    script.onload = () => resolve(window.google)
    script.onerror = () => { googleLibrary = null; script.remove(); reject(new Error('Google sign-in could not load')) }
    document.head.appendChild(script)
  })
  return googleLibrary
}

export const errorMessage = (err, fallback) => { const detail = err.response?.data?.detail; return (typeof detail === 'string' ? detail : detail?.message) || fallback }

export const SECTIONS = ['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X']

export const ALL_DEPARTMENTS = 'All departments'

export const semesterText = number => Number(number) === 0 ? 'All semesters' : `Semester ${number}`

export const batchLabel = joiningYear => `${joiningYear}-${String((joiningYear + 1) % 100).padStart(2, '0')}`

export const initials = name => name.split(/\s+/).filter(Boolean).map(word => word[0]).slice(0, 2).join('').toUpperCase()

export const formatClock = totalSeconds => {
  const seconds = Math.max(0, totalSeconds)
  const hours = Math.floor(seconds / 3600)
  const minutes = String(Math.floor((seconds % 3600) / 60)).padStart(2, '0')
  const rest = String(seconds % 60).padStart(2, '0')
  return hours ? `${hours}:${minutes}:${rest}` : `${minutes}:${rest}`
}

export const timeAgo = iso => {
  if (!iso) return ''
  const seconds = Math.round((Date.now() - new Date(iso).getTime()) / 1000)
  if (seconds < 60) return 'just now'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} hr ago`
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}
