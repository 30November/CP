import { useEffect, useRef, useState } from 'react'
import { api, batchLabel, errorMessage, formatClock, initials, readSession, timeAgo } from './api'
import './Exams.css'

const EXAM_STATUSES = ['Draft', 'Upcoming', 'Live', 'Closed']
const LETTERS = ['A', 'B', 'C', 'D']
// A new random order of the four options each time a question is shown. Answers are still saved by the option's
// original letter, so the server grades them as before; only the screen order and labels change.
const shuffledLetters = () => {
  const order = [...LETTERS]
  for (let i = order.length - 1; i > 0; i -= 1) { const j = Math.floor(Math.random() * (i + 1)); [order[i], order[j]] = [order[j], order[i]] }
  return order
}
const SUBMIT_REASONS = { student: 'Submitted', time: 'Time ran out', violations: 'Auto-submitted after warnings' }
const VIOLATION_MESSAGES = {
  'tab-switch': 'You switched to another tab.',
  'window-blur': 'You left the exam window.',
  'exit-fullscreen': 'You left full screen.',
  extension: 'A browser extension changed the exam page.',
  'extended-display': 'A second screen was connected.',
  screenshot: 'A screenshot was attempted.',
}

export function ExamEditor({ exam, settings, onClose, onSaved }) {
  const [subjects, setSubjects] = useState([])
  const [form, setForm] = useState(() => ({
    name: exam?.name || '',
    subject_id: exam?.subject_id ? String(exam.subject_id) : '',
    date_label: exam?.date_label && exam.date_label !== 'Unscheduled' ? exam.date_label : '',
    duration_minutes: exam?.duration_minutes || settings.exam_duration_minutes,
    status: exam?.status || 'Draft',
  }))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  useEffect(() => { api.get('/subjects').then(({ data }) => setSubjects(data)).catch(() => setError('Could not load subjects.')) }, [])
  const save = async event => {
    event.preventDefault(); setSaving(true); setError('')
    const payload = { ...form, name: form.name.trim(), subject_id: form.subject_id ? Number(form.subject_id) : null, duration_minutes: Number(form.duration_minutes) }
    try {
      const { data } = exam ? await api.put(`/exams/${exam.id}`, payload) : await api.post('/exams', payload)
      onSaved(data, !exam)
    } catch (err) { setError(errorMessage(err, 'Could not save the exam. Check that the API is running.')); setSaving(false) }
  }
  return <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && onClose()}>
    <form className="modal exam-editor" onSubmit={save}>
      <button type="button" className="modal-close" onClick={onClose} aria-label="Close">×</button>
      <span className="modal-mark">{exam ? '✎' : '＋'}</span>
      <h2>{exam ? 'Edit exam' : 'Create a new exam'}</h2>
      <p>Students can only start an exam while it is <strong>Live</strong>.</p>
      <label>Exam name<input required autoFocus value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder="e.g. Data Structures Mid-term" /></label>
      <label>Subject<select value={form.subject_id} onChange={event => setForm({ ...form, subject_id: event.target.value })}>
        <option value="">Select subject</option>
        {subjects.map(subject => <option key={subject.id} value={subject.id}>{subject.code} - {subject.name} ({subject.question_count} questions)</option>)}
      </select></label>
      <div className="modal-fields">
        <label>Schedule<input value={form.date_label} onChange={event => setForm({ ...form, date_label: event.target.value })} placeholder="e.g. Nov 4, 10:00 AM" /></label>
        <label>Duration (minutes)<input required type="number" min="1" max="600" value={form.duration_minutes} onChange={event => setForm({ ...form, duration_minutes: event.target.value })} /></label>
      </div>
      <label>Status<select value={form.status} onChange={event => setForm({ ...form, status: event.target.value })}>{EXAM_STATUSES.map(status => <option key={status}>{status}</option>)}</select></label>
      {error && <div className="inline-error">{error}</div>}
      <div className="modal-actions">
        <button type="button" className="cancel-button" onClick={onClose}>Cancel</button>
        <button className="primary-button" disabled={saving || !form.name.trim()}>{saving ? 'Saving…' : exam ? 'Save exam' : 'Create exam'}</button>
      </div>
    </form>
  </div>
}

function ExamResults({ examId, canExport }) {
  const [results, setResults] = useState(null)
  const [error, setError] = useState('')
  const [downloading, setDownloading] = useState(false)
  useEffect(() => { api.get(`/exams/${examId}/results`).then(({ data }) => setResults(data)).catch(err => setError(errorMessage(err, 'Could not load results.'))) }, [examId])
  if (error) return <div className="inline-error">{error}</div>
  if (!results) return <p className="results-empty">Loading results…</p>
  const closed = results.exam.status === 'Closed'
  const download = async () => {
    setDownloading(true); setError('')
    try {
      const { data } = await api.get(`/exams/${examId}/results.csv`, { responseType: 'blob' })
      const name = results.exam.name.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase() || `exam-${examId}`
      const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(data), download: `${name}-results.csv` })
      document.body.appendChild(link); link.click(); link.remove()
      URL.revokeObjectURL(link.href)
    } catch { setError('Could not download the results.') }
    finally { setDownloading(false) }
  }
  const exportBar = canExport && <div className="results-export">
    {closed
      ? <><span>{results.attempts.length} student{results.attempts.length === 1 ? '' : 's'} took this exam · {results.absent_count ?? 0} absent.</span><button type="button" className="outline-button" onClick={download} disabled={downloading || !(results.attempts.length || results.absent_count)}>{downloading ? 'Preparing…' : 'Download Result'}</button></>
      : <span>Close the exam to download its results as a CSV file.</span>}
  </div>
  if (!results.attempts.length) return <>{exportBar}<p className="results-empty">No students have started this exam yet.</p></>
  return <>{exportBar}<div className="results-scroll">
    <table className="results-table">
      <thead><tr><th>Student</th><th>Set</th><th>Status</th><th>Score</th><th>Warnings</th><th>Finished</th></tr></thead>
      <tbody>{results.attempts.map(attempt => <tr key={attempt.id}>
        <td><strong>{attempt.student_name}</strong><small>{attempt.student_email}{attempt.batch_year ? ` · Batch ${batchLabel(attempt.batch_year)}` : ''}{attempt.current_semester ? ` · Sem ${attempt.current_semester}` : ''}{attempt.section ? ` · ${attempt.section}` : ''}</small></td>
        <td>Set {attempt.set_number}<small>{attempt.professor_name || 'Former professor'}</small></td>
        <td>{attempt.submitted_at ? SUBMIT_REASONS[attempt.submit_reason] || 'Submitted' : 'In progress'}</td>
        <td className="numeric">{attempt.submitted_at ? <>{attempt.score}/{attempt.total}<small>{attempt.percent}%</small></> : '—'}</td>
        <td className={`numeric ${attempt.violations ? 'has-warnings' : ''}`}>{attempt.violations}</td>
        <td>{attempt.submitted_at ? timeAgo(attempt.submitted_at) : `Started ${timeAgo(attempt.started_at)}`}</td>
      </tr>)}</tbody>
    </table>
  </div></>
}

export function ExamsPage({ role, user, settings, announce, onChanged }) {
  const [exams, setExams] = useState([])
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(null)
  const [openResults, setOpenResults] = useState(null)
  const [version, setVersion] = useState(0)
  const isAdmin = role === 'admin'
  useEffect(() => {
    api.get('/exams', { params: isAdmin ? {} : { professor_email: user.email } })
      .then(({ data }) => setExams(data))
      .catch(() => setError('Could not load exams. Check that the API is running.'))
  }, [isAdmin, user.email, version])
  const refresh = () => { setVersion(value => value + 1); onChanged() }
  const changeStatus = async (exam, status) => {
    setError('')
    try {
      await api.put(`/exams/${exam.id}`, { name: exam.name, subject_id: exam.subject_id, date_label: exam.date_label, duration_minutes: exam.duration_minutes, status })
      announce(`${exam.name} is now ${status}.`); refresh()
    } catch (err) { setError(errorMessage(err, 'Could not change the exam status.')) }
  }
  const remove = async exam => {
    if (!window.confirm(`Delete ${exam.name}? Student attempts and scores for this exam are deleted too.`)) return
    try { await api.delete(`/exams/${exam.id}`); announce('Exam deleted.'); refresh() }
    catch (err) { setError(errorMessage(err, 'Could not delete the exam.')) }
  }
  return <section className="workspace-page">
    <div className="page-heading">
      <div><div className="eyebrow">{isAdmin ? 'ADMINISTRATION' : 'PROFESSOR WORKSPACE · READ ONLY'}</div><h1>Exams</h1><p>{isAdmin ? 'Create exams, open them to students, and review scores.' : 'Exams for subjects where you contributed questions, and how students scored.'}</p></div>
      {isAdmin && <button className="primary-button" onClick={() => setEditing('new')}><span>＋</span> Create exam</button>}
    </div>
    {error && <div className="inline-error">{error}</div>}
    <section className="panel">
      <div className="people-heading"><div><h2>All exams</h2><p>Draft → Upcoming → Live (students can start) → Closed</p></div><span className="people-total">{exams.length}</span></div>
      {exams.length ? <div className="exam-admin-list">{exams.map(exam => <article className="exam-admin-row" key={exam.id}>
        <div className="exam-admin-summary">
          <span className={`exam-symbol ${exam.color}`}>{exam.initials}</span>
          <div className="exam-name"><strong>{exam.name}</strong><span>{exam.subject_id ? `${exam.subject_code} · ${exam.subject_name}` : 'No subject assigned'}</span></div>
          <div className="exam-admin-meta"><strong>{exam.date_label}</strong><small>{exam.duration_minutes} min</small></div>
          <div className="exam-admin-meta"><strong>{exam.submitted_count} submitted</strong><small>{exam.average_percent != null ? `Average ${exam.average_percent}%` : 'No scores yet'}</small></div>
          {isAdmin
            ? <label className="status-select"><span className="visually-hidden">Status for {exam.name}</span><select className={`status ${exam.status.toLowerCase()}`} value={exam.status} onChange={event => changeStatus(exam, event.target.value)}>{EXAM_STATUSES.map(status => <option key={status}>{status}</option>)}</select></label>
            : <span className={`status ${exam.status.toLowerCase()}`}><i />{exam.status}</span>}
          <div className="exam-admin-actions">
            <button className="person-remove" onClick={() => setOpenResults(current => current === exam.id ? null : exam.id)} aria-expanded={openResults === exam.id}>{openResults === exam.id ? 'Hide results' : 'Results'}</button>
            {isAdmin && <button className="person-remove" onClick={() => setEditing(exam)}>Edit</button>}
            {isAdmin && <button className="person-remove" onClick={() => remove(exam)}>Delete</button>}
          </div>
        </div>
        {openResults === exam.id && <ExamResults examId={exam.id} canExport={isAdmin} key={`${version}-${exam.status}`} />}
      </article>)}</div> : <div className="question-empty"><strong>No exams yet</strong><p>{isAdmin ? 'Create an exam for a subject, then set it to Live when students should start.' : 'Exams for subjects where you contributed questions will appear here.'}</p></div>}
    </section>
    {editing && <ExamEditor exam={editing === 'new' ? null : editing} settings={settings} onClose={() => setEditing(null)} onSaved={(saved, created) => { setEditing(null); announce(created ? 'Exam created.' : 'Exam saved.'); refresh() }} />}
  </section>
}

// Nodes the app itself puts outside #root: Vite's dev styles/scripts, the page's own meta/link tags.
const isOwnNode = node => {
  if (node.nodeType !== 1) return true
  const tag = node.tagName
  if (node.id === 'root' || ['HEAD', 'BODY', 'META', 'TITLE', 'NOSCRIPT'].includes(tag)) return true
  if (tag === 'SCRIPT') return !node.src || new URL(node.src, location.href).origin === location.origin
  if (tag === 'LINK') { const href = new URL(node.href || '', location.href); return href.origin === location.origin || href.hostname.endsWith('fonts.googleapis.com') || href.hostname.endsWith('fonts.gstatic.com') }
  if (tag === 'STYLE') return node.hasAttribute('data-vite-dev-id')
  return false
}
const OWN_ATTRIBUTES = { HTML: ['lang', 'dir', 'class', 'style'], BODY: ['class', 'style'] }

// What extensions typically leave behind: elements, styles or scripts injected beside the app, or marker attributes on <html>/<body>.
function foreignNodes() {
  const found = []
  for (const parent of [document.documentElement, document.head, document.body]) {
    for (const child of parent.children) if (!isOwnNode(child)) found.push(child.tagName.toLowerCase())
    for (const attribute of parent.attributes) if (!OWN_ATTRIBUTES[parent.tagName]?.includes(attribute.name) && parent !== document.head) found.push(`${parent.tagName.toLowerCase()}[${attribute.name}]`)
  }
  return found
}

function visibilityApiSpoofed() {
  if (typeof Document === 'undefined') return false
  if (Object.prototype.hasOwnProperty.call(document, 'visibilityState') || Object.prototype.hasOwnProperty.call(document, 'hidden')) return true
  return ['visibilityState', 'hidden'].some(property => {
    const getter = Object.getOwnPropertyDescriptor(Document.prototype, property)?.get
    return !getter || !Function.prototype.toString.call(getter).includes('[native code]')
  })
}

const paletteStatus = (id, saved, marked, visited) => {
  if (marked.includes(id)) return 'marked'
  if (saved[id]) return 'answered'
  return visited.includes(id) ? 'not-answered' : 'not-visited'
}
const STATUS_LABELS = { 'not-visited': 'Not visited', 'not-answered': 'Not answered', answered: 'Answered', marked: 'Marked for review' }

function ExamSession({ exam, user, onExit }) {
  const rootRef = useRef(null)
  const savedRef = useRef({})
  const finishedRef = useRef(false)
  const submittingRef = useRef(false)
  const lastViolationRef = useRef(0)
  const actionsRef = useRef({})
  const fullscreenRecoveryTimerRef = useRef(null)
  const [phase, setPhase] = useState('intro')
  const [session, setSession] = useState(null)
  const [saved, setSaved] = useState({})
  const [marked, setMarked] = useState([])
  const [visited, setVisited] = useState([])
  const [current, setCurrent] = useState(0)
  const [optionOrder, setOptionOrder] = useState(LETTERS)
  const [draft, setDraft] = useState('')
  const [deadlineAt, setDeadlineAt] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [violations, setViolations] = useState(0)
  const [warning, setWarning] = useState('')
  const [saveState, setSaveState] = useState('')
  const [confirming, setConfirming] = useState(false)
  const [fullscreen, setFullscreen] = useState(false)
  const [fullscreenRecovery, setFullscreenRecovery] = useState('')
  const [extensionFound, setExtensionFound] = useState(false)
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const violationLimit = session?.violation_limit || exam.violation_limit || 3
  const fullscreenSupported = typeof document !== 'undefined' && Boolean(document.documentElement.requestFullscreen)
  const questions = session?.questions || []
  const question = questions[current]
  const questionId = question ? String(question.id) : ''

  const finish = finalResult => {
    finishedRef.current = true
    setResult(finalResult); setPhase('done'); setConfirming(false)
    if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
  }
  const submit = async (reason = 'student') => {
    if (finishedRef.current || submittingRef.current) return
    submittingRef.current = true
    try { const { data } = await api.post(`/exams/${exam.id}/submit`, { email: user.email, answers: savedRef.current, reason }); finish(data.result) }
    catch (err) { submittingRef.current = false; setError(errorMessage(err, 'Could not submit. Check your connection and try again.')) }
  }
  useEffect(() => { actionsRef.current = { finish, submit } })

  const enterFullscreen = () => { rootRef.current?.requestFullscreen?.().then(() => setFullscreen(true)).catch(() => {}) }
  const start = async () => {
    setError('')
    if (window.screen?.isExtended) { setError('A second screen is connected. Disconnect extra monitors (or set the display to show only one screen), then start the exam.'); return }
    if (foreignNodes().length || visibilityApiSpoofed()) { setError('A browser extension is changing this page or spoofing visibility. Turn it off, reload, and start again.'); return }
    enterFullscreen() // must run inside the click for the browser to allow it
    try {
      const { data } = await api.post(`/exams/${exam.id}/start`, { email: user.email })
      if (data.submitted) { finish(data.result); return }
      savedRef.current = data.answers || {}
      const first = String(data.questions[0]?.id ?? '')
      setSession(data); setSaved(savedRef.current); setMarked(data.marked || []); setVisited([...new Set([...(data.visited || []), first])])
      setCurrent(0); setOptionOrder(shuffledLetters()); setDraft(savedRef.current[first] || ''); setViolations(data.violations)
      setDeadlineAt(Date.now() + data.remaining_seconds * 1000); setNow(Date.now()); setPhase('active')
    } catch (err) {
      setError(errorMessage(err, 'Could not start this exam.'))
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {})
    }
  }

  useEffect(() => {
    if (phase !== 'active') return
    const timer = window.setInterval(() => {
      setNow(Date.now())
      if (Date.now() >= deadlineAt) actionsRef.current.submit('time')
    }, 1000)
    return () => window.clearInterval(timer)
  }, [phase, deadlineAt])

  useEffect(() => {
    if (phase !== 'active') return
    const flag = kind => {
      if (finishedRef.current) return
      const at = Date.now()
      // One tab switch fires both blur and visibilitychange, so those count once. An extension is never folded into
      // them: clicking an extension's toolbar button blurs the page just before the extension changes it.
      if (kind !== 'extension') {
        if (at - lastViolationRef.current < 2000) return
        lastViolationRef.current = at
      }
      api.post(`/exams/${exam.id}/violation`, { email: user.email, kind }).then(({ data }) => {
        setViolations(data.violations)
        if (data.submitted) actionsRef.current.finish(data.result)
        else setWarning(`${VIOLATION_MESSAGES[kind]} Warning ${data.violations} of ${data.violation_limit}: at ${data.violation_limit} your exam is submitted automatically.`)
      }).catch(() => {})
    }
    // Extensions: checked on every page change, whenever the student comes back (after minimising, another tab or
    // window, full screen) and every 2 seconds. While extension changes are on the page the question stays hidden;
    // each new appearance is one warning. The changes stay until the page reloads, so the student turns the
    // extension off and reloads (the attempt resumes with its saved answers).
    let extensionPresent = false
    const checkExtensions = () => {
      const present = foreignNodes().length > 0 || visibilityApiSpoofed()
      if (present && !extensionPresent) flag('extension')
      extensionPresent = present
      setExtensionFound(present)
    }
    const onVisibility = () => { if (document.hidden) flag('tab-switch'); else checkExtensions() }
    const onBlur = () => flag('window-blur')
    const onFocus = () => checkExtensions()
    const onFullscreen = () => {
      const active = Boolean(document.fullscreenElement)
      setFullscreen(active)
      if (active) {
        window.clearTimeout(fullscreenRecoveryTimerRef.current)
        fullscreenRecoveryTimerRef.current = null
        setFullscreenRecovery('')
      } else if (!finishedRef.current) {
        flag('exit-fullscreen')
        setFullscreenRecovery('pending')
        window.clearTimeout(fullscreenRecoveryTimerRef.current)
        fullscreenRecoveryTimerRef.current = window.setTimeout(() => {
          fullscreenRecoveryTimerRef.current = null
          if (finishedRef.current || document.fullscreenElement) return
          const request = rootRef.current?.requestFullscreen?.()
          if (request) request.then(() => setFullscreen(true)).catch(() => setFullscreenRecovery('manual'))
          else setFullscreenRecovery('manual')
        }, 5000)
      }
      checkExtensions()
    }
    const block = event => { event.preventDefault(); setWarning(event.type === 'selectstart' ? 'Selecting text is disabled during the exam.' : 'Copy, paste and the right-click menu are disabled during the exam.') }
    const onKey = event => {
      const key = event.key.toLowerCase()
      const shortcut = (event.ctrlKey || event.metaKey) && (['c', 'v', 'x', 'a', 'p', 's', 'u'].includes(key) || (event.shiftKey && ['i', 'j', 'c'].includes(key)))
      if (shortcut || key === 'f12') { event.preventDefault(); setWarning('Keyboard shortcuts are disabled during the exam.') }
    }
    const onKeyUp = event => {
      if (event.key === 'PrintScreen') { navigator.clipboard?.writeText('').catch(() => {}); flag('screenshot') }
    }
    const onScreenChange = () => { if (window.screen?.isExtended) flag('extended-display') }
    const observer = new MutationObserver(checkExtensions)
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true })
    const extensionTimer = window.setInterval(checkExtensions, 2000)
    checkExtensions()
    // No "leave this page?" prompt when the page must reload: the session ended (signed in on another device) or an
    // extension has to be turned off.
    const onUnload = event => { if (!readSession() || extensionPresent) return; event.preventDefault(); event.returnValue = '' }
    const blocked = ['copy', 'cut', 'paste', 'contextmenu', 'dragstart', 'selectstart']
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('blur', onBlur)
    window.addEventListener('focus', onFocus)
    document.addEventListener('fullscreenchange', onFullscreen)
    document.addEventListener('keydown', onKey, true)
    document.addEventListener('keyup', onKeyUp, true)
    window.screen?.addEventListener?.('change', onScreenChange)
    window.addEventListener('beforeunload', onUnload)
    blocked.forEach(name => document.addEventListener(name, block, true))
    return () => {
      observer.disconnect()
      window.clearInterval(extensionTimer)
      window.clearTimeout(fullscreenRecoveryTimerRef.current)
      fullscreenRecoveryTimerRef.current = null
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('fullscreenchange', onFullscreen)
      document.removeEventListener('keydown', onKey, true)
      document.removeEventListener('keyup', onKeyUp, true)
      window.screen?.removeEventListener?.('change', onScreenChange)
      window.removeEventListener('beforeunload', onUnload)
      blocked.forEach(name => document.removeEventListener(name, block, true))
    }
  }, [phase, exam.id, user.email])

  const persist = (nextSaved, nextMarked, nextVisited, message) => {
    setSaveState('Saving…')
    api.put(`/exams/${exam.id}/answers`, { email: user.email, answers: nextSaved, marked: nextMarked, visited: nextVisited })
      .then(({ data }) => { if (data.submitted) actionsRef.current.finish(data.result); else setSaveState(message) })
      .catch(() => setSaveState('Not saved. Check your connection.'))
  }
  // Moving without Save & Next or Mark for Review discards the unsaved choice, as in most online exams.
  const goTo = (index, nextSaved = saved, nextMarked = marked, message = 'Saved') => {
    const target = String(questions[index].id)
    const nextVisited = visited.includes(target) ? visited : [...visited, target]
    setCurrent(index); setOptionOrder(shuffledLetters()); setDraft(nextSaved[target] || ''); setVisited(nextVisited); setConfirming(false)
    persist(nextSaved, nextMarked, nextVisited, message)
  }
  const saveCurrent = () => {
    const nextSaved = draft ? { ...saved, [questionId]: draft } : saved
    savedRef.current = nextSaved; setSaved(nextSaved)
    return nextSaved
  }
  const advance = (nextSaved, nextMarked, message) => {
    if (current < questions.length - 1) goTo(current + 1, nextSaved, nextMarked, message)
    else persist(nextSaved, nextMarked, visited, `${message}. This is the last question — review from the palette or submit.`)
  }
  const saveAndNext = () => advance(saveCurrent(), marked, draft ? 'Answer saved' : 'Skipped without an answer')
  const markForReview = () => {
    const nextSaved = saveCurrent()
    const nextMarked = marked.includes(questionId) ? marked : [...marked, questionId]
    setMarked(nextMarked)
    advance(nextSaved, nextMarked, 'Marked for review')
  }
  const unmark = () => {
    const nextMarked = marked.filter(id => id !== questionId)
    setMarked(nextMarked)
    persist(saved, nextMarked, visited, 'Review mark removed')
  }

  const remaining = Math.max(0, Math.ceil((deadlineAt - now) / 1000))
  const counts = questions.reduce((totals, item) => { const status = paletteStatus(String(item.id), saved, marked, visited); totals[status] = (totals[status] || 0) + 1; return totals }, {})
  const answeredCount = counts.answered || 0
  const guarded = (fullscreenSupported && !fullscreen) || extensionFound

  return <div className={`exam-session ${phase === 'active' ? 'locked' : ''} ${phase === 'active' && fullscreen ? 'is-fullscreen' : ''}`} ref={rootRef}>
    {phase === 'intro' && <section className="panel exam-intro">
      <div className="eyebrow">{exam.subject_code} · {exam.duration_minutes} MINUTES</div>
      <h1>{exam.name}</h1>
      <p>Read the rules before you begin.</p>
      <ul className="exam-rules">
        <li>The timer starts when you begin and keeps running even if you close this page. You can resume until time runs out; then your <strong>saved</strong> answers are submitted.</li>
        <li>Choose an option, then press <strong>Save &amp; Next</strong> or <strong>Mark for Review</strong> to save it. Moving to another question without saving discards the choice. Questions marked for review are <strong>not evaluated</strong>; unmark them to count the answer.</li>
        <li>The exam runs in full screen. Leaving full screen, minimising, switching tabs, windows, apps or desktops, taking a screenshot, or a browser extension changing the page each count as a warning. After {violationLimit} warnings your exam is submitted automatically.</li>
        <li>Turn off browser extensions and disconnect extra monitors before you start. The exam blocks start when it detects page changes or altered visibility APIs, but a website cannot verify every installed extension.</li>
        <li>Text selection, copy, paste, the right-click menu and browser shortcuts are disabled. Screen-reading or AI tools running outside the browser are not allowed.</li>
      </ul>
      {error && <div className="inline-error" role="alert">{error}</div>}
      <div className="exam-intro-actions">
        <button className="cancel-button" onClick={onExit}>Back to my exams</button>
        <button className="primary-button" onClick={start}>{exam.attempt?.state === 'in_progress' ? 'Resume exam' : 'Start exam'} <span>→</span></button>
      </div>
    </section>}

    {phase === 'active' && session && question && <div className="exam-layout">
      <aside className="palette" aria-label="Question palette">
        <div className="palette-stats">
          <span className={`exam-timer ${remaining <= 60 ? 'low' : ''}`} role="timer" aria-live={remaining <= 60 ? 'polite' : 'off'}><strong>{formatClock(remaining)}</strong><small>time left</small></span>
          <span className={violations ? 'has-warnings' : ''}><strong>{violations}/{violationLimit}</strong><small>warnings</small></span>
        </div>
        <h2 className="palette-title">Questions</h2>
        <div className="palette-grid">{questions.map((item, index) => {
          const status = paletteStatus(String(item.id), saved, marked, visited)
          return <button key={item.id} type="button" className={`palette-btn ${status} ${index === current ? 'current' : ''}`} onClick={() => !guarded && goTo(index)} aria-label={`Question ${index + 1}: ${STATUS_LABELS[status]}`} aria-current={index === current ? 'true' : undefined}>{index + 1}</button>
        })}</div>
        <ul className="palette-legend">{Object.keys(STATUS_LABELS).map(status => <li key={status}><span className={`palette-btn sample ${status}`} aria-hidden="true">{counts[status] || 0}</span>{STATUS_LABELS[status]}</li>)}</ul>
      </aside>
      <section className="question-pane" aria-hidden={guarded}>
        <div className="question-pane-head">
          <div className="question-pane-title"><strong>{session.name}</strong><small>{session.subject_code} · Set {session.set_number}</small></div>
          <span className="save-state" aria-live="polite">{saveState}</span>
        </div>
        {warning && <div className="exam-warning" role="alert"><span>{warning}</span><button onClick={() => setWarning('')} aria-label="Dismiss warning">×</button></div>}
        {error && <div className="inline-error">{error}</div>}
        {extensionFound
          ? <div className="fullscreen-guard extension-guard" role="alert"><strong>A browser extension is changing the exam page or spoofing visibility</strong><p>This includes Always Active Window. The exam is hidden and this counted as a warning. Turn the extension off, then reload this page. Your answers are saved and the timer keeps running.</p><button className="primary-button" onClick={() => window.location.reload()}>Reload the exam</button></div>
          : guarded
          ? <div className="fullscreen-guard"><strong>The exam is hidden outside full screen</strong><p>{fullscreenRecovery === 'pending' ? 'Leaving full screen counted as a warning. The system will try to restore full screen in 5 seconds.' : fullscreenRecovery === 'manual' ? 'The browser blocked automatic full-screen recovery. Click below to return to full screen; the exam will stay hidden until then.' : 'Leaving full screen counts as a warning. Return to full screen to continue.'}</p><button className="primary-button" onClick={enterFullscreen}>Return to full screen</button></div>
          : <>
            <fieldset className="exam-question">
              <legend><span className="question-number">Question {current + 1} of {questions.length}</span>{marked.includes(questionId) && <span className="review-badge">Marked for review</span>}</legend>
              <p className="question-prompt">{question.prompt}</p>
              <div className="exam-options">{optionOrder.map((letter, position) => <label key={letter} data-option={letter} className={`exam-option ${draft === letter ? 'selected' : ''}`}>
                <input type="radio" name={`question-${question.id}`} checked={draft === letter} onChange={() => setDraft(letter)} />
                <b>{LETTERS[position]}</b><span>{question[`option_${letter.toLowerCase()}`]}</span>
              </label>)}</div>
              {draft && draft !== saved[questionId] && <p className="unsaved-note">Not saved yet — press Save &amp; Next or Mark for Review.</p>}
            </fieldset>
            <div className="exam-footer">
              {confirming && <div className="exam-submit-row" role="alertdialog" aria-label="Confirm submission">
                <span>Answered {answeredCount} · Marked for review {counts.marked || 0} (not evaluated) · Not answered {questions.length - answeredCount - (counts.marked || 0)}. Submit your exam? You cannot change answers afterwards.</span>
                <button className="cancel-button" onClick={() => setConfirming(false)}>Keep working</button>
                <button className="primary-button" onClick={() => submit('student')}>Submit exam</button>
              </div>}
              <div className="exam-actions">
                <button type="button" className="exam-button save" onClick={saveAndNext}>Save &amp; Next</button>
                <button type="button" className="exam-button mark" onClick={markForReview}>Mark for Review</button>
                <button type="button" className="exam-button unmark" onClick={unmark} disabled={!marked.includes(questionId)}>Unmark for Review</button>
                <button type="button" className="exam-button submit" onClick={() => setConfirming(true)}>Submit</button>
              </div>
            </div>
          </>}
      </section>
    </div>}

    {phase === 'done' && result && <section className="panel exam-result">
      <div className="eyebrow">{SUBMIT_REASONS[result.submit_reason] || 'Submitted'}</div>
      <h1>{exam.name}</h1>
      <div className="result-score"><strong>{result.score}/{result.total}</strong><span>{result.percent}%</span></div>
      <p>{result.submit_reason === 'violations' ? `Your exam was submitted automatically after ${result.violations} warnings.` : result.submit_reason === 'time' ? 'Time ran out, so your saved answers were submitted.' : 'Your answers have been submitted.'}</p>
      <button className="primary-button" onClick={onExit}>Back to my exams</button>
    </section>}
  </div>
}

function studentAction(exam) {
  if (exam.attempt?.state === 'submitted') return null
  if (exam.attempt?.state === 'in_progress') return { label: `Resume · ${formatClock(exam.attempt.remaining_seconds)} left`, enabled: true }
  if (exam.status === 'Live') return { label: 'Start exam', enabled: true }
  if (exam.status === 'Upcoming') return { label: 'Not open yet', enabled: false }
  return { label: 'Closed', enabled: false }
}

export function StudentWorkspace({ user }) {
  const [exams, setExams] = useState([])
  const [profile, setProfile] = useState(null)
  const [error, setError] = useState('')
  const [active, setActive] = useState(null)
  const [version, setVersion] = useState(0)
  useEffect(() => {
    api.get('/student-exams', { params: { email: user.email } })
      .then(({ data }) => { setExams(data.exams); setProfile(data.student); setError('') })
      .catch(err => setError(errorMessage(err, 'Could not load exams. Check that the API is running.')))
  }, [user.email, version])
  if (active) return <ExamSession exam={active} user={user} onExit={() => { setActive(null); setVersion(value => value + 1) }} />
  return <section className="workspace-page">
    <div className="page-heading"><div><div className="eyebrow">STUDENT WORKSPACE | {(profile || user).department || 'COLLEGE'}</div><h1>Welcome, {user.name.split(' ')[0]}</h1><p>Exams for your department and current semester appear here when they are published.</p></div></div>
    <div className="student-summary"><span className="student-summary-icon">{initials(user.name)}</span><div><strong>{(profile || user).department || 'Department not set'}</strong><small>{profile?.batch_year ? `Batch ${profile.batch_label} | ${profile.current_semester ? `Semester ${profile.current_semester}` : 'All semesters completed'} | Section ${profile.section || 'N/A'}` : 'Student profile'}</small></div></div>
    <section className="panel student-exams">
      <div className="people-heading"><div><h2>My exams</h2><p>{profile && !profile.current_semester ? 'Your batch has completed all semesters.' : 'You can start an exam while it is Live.'}</p></div><span className="people-total">{exams.length}</span></div>
      {error && <div className="inline-error">{error}</div>}
      {exams.length ? exams.map(exam => {
        const action = studentAction(exam)
        const result = exam.attempt?.result
        return <article className="student-exam-row" key={exam.id}>
          <span className={`exam-symbol ${exam.color}`}>{exam.initials}</span>
          <div className="exam-name"><strong>{exam.name}</strong><span>{exam.subject_code} · {exam.subject_name}</span></div>
          <div className="student-exam-time"><strong>{exam.date_label}</strong><small>{exam.duration_minutes} minutes</small></div>
          <span className={`status ${exam.status.toLowerCase()}`}><i />{exam.status}</span>
          {result
            ? <span className="exam-score"><strong>{result.score}/{result.total}</strong><small>{result.percent}% · {SUBMIT_REASONS[result.submit_reason] || 'Submitted'}</small></span>
            : <button className="primary-button" disabled={!action.enabled} onClick={() => setActive(exam)}>{action.label}</button>}
        </article>
      }) : !error && <div className="question-empty"><strong>No exams for you right now</strong><p>Published exams for your department and current semester will appear here.</p></div>}
    </section>
  </section>
}
