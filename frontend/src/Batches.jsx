import { useEffect, useState } from 'react'
import { api, batchLabel, errorMessage, timeAgo } from './api'
import './Batches.css'

const academicStartYear = () => { const today = new Date(); return today.getMonth() >= 6 ? today.getFullYear() : today.getFullYear() - 1 }

function PromoteDialog({ batch, user, limit, onClose, onPromoted }) {
  const [typed, setTyped] = useState('')
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const finalSemester = batch.current_semester >= limit
  const matches = typed.trim().toLowerCase() === user.email.toLowerCase()
  const one = batch.student_count === 1
  const students = `${batch.student_count} student${one ? '' : 's'}`
  const confirm = async event => {
    event.preventDefault()
    if (!matches) return
    setSaving(true); setError('')
    try {
      const { data } = await api.post(`/batches/${batch.joining_year}/promote`, { confirm_email: typed.trim(), from_semester: batch.current_semester })
      onPromoted(data)
    } catch (err) { setError(errorMessage(err, 'Could not update this batch.')); setSaving(false) }
  }
  return <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && onClose()}>
    <form className="modal batch-dialog" onSubmit={confirm} autoComplete="off">
      <button type="button" className="modal-close" onClick={onClose} aria-label="Close">×</button>
      <span className="modal-mark">{finalSemester ? '✓' : '↑'}</span>
      <h2>{finalSemester ? `Complete batch ${batch.label}?` : `Move batch ${batch.label} to Semester ${batch.current_semester + 1}?`}</h2>
      {finalSemester
        ? <p><strong>{students}</strong> {one ? 'finishes' : 'finish'} Semester {batch.current_semester}, the last semester. The batch’s semester is cleared, so {one ? 'this student is' : 'these students are'} no longer mapped to any subject. The batch is then removed from this list. This cannot be undone here.</p>
        : <p><strong>{students}</strong> {one ? 'moves' : 'move'} from Semester {batch.current_semester} to Semester {batch.current_semester + 1} and will see Semester {batch.current_semester + 1} subjects and exams from now on.</p>}
      <label>Type your email <code>{user.email}</code> to confirm<input autoFocus value={typed} onChange={event => setTyped(event.target.value)} placeholder={user.email} spellCheck={false} /></label>
      {error && <div className="inline-error">{error}</div>}
      <div className="modal-actions">
        <button type="button" className="cancel-button" onClick={onClose}>Cancel</button>
        <button className="primary-button" disabled={!matches || saving}>{saving ? 'Saving…' : finalSemester ? 'Complete batch' : `Move to Semester ${batch.current_semester + 1}`}</button>
      </div>
    </form>
  </div>
}

export function BatchSettings({ user, settings, announce }) {
  const limit = Number(settings.semesters_per_department)
  const [batches, setBatches] = useState([])
  const [error, setError] = useState('')
  const [promoting, setPromoting] = useState(null)
  const [form, setForm] = useState({ joining_year: '', current_semester: 1 })
  const [version, setVersion] = useState(0)
  useEffect(() => {
    api.get('/batches').then(({ data }) => setBatches(data)).catch(() => setError('Could not load batches.'))
  }, [version])
  // Batches that finished their final semester leave the list; their students and results stay in the database.
  const activeBatches = batches.filter(batch => batch.current_semester != null)
  const suggestedYear = batches.length ? Math.max(...batches.map(batch => batch.joining_year)) + 1 : academicStartYear()
  const add = async event => {
    event.preventDefault(); setError('')
    const joiningYear = Number(form.joining_year || suggestedYear)
    try {
      await api.post('/batches', { joining_year: joiningYear, current_semester: Number(form.current_semester) })
      setForm({ joining_year: '', current_semester: 1 }); setVersion(value => value + 1); announce(`Batch ${batchLabel(joiningYear)} added.`)
    } catch (err) { setError(errorMessage(err, 'Could not add the batch.')) }
  }
  const remove = async batch => {
    if (!window.confirm(`Delete batch ${batch.label}?`)) return
    try { await api.delete(`/batches/${batch.joining_year}`); setVersion(value => value + 1); announce(`Batch ${batch.label} deleted.`) }
    catch (err) { setError(errorMessage(err, 'Could not delete the batch.')) }
  }
  return <section className="panel settings-panel batch-settings">
    <div className="settings-title"><span className="settings-icon">B</span><div><h2>Batches and semesters</h2><p>Students are grouped by joining year. Moving a batch moves all of its students to the next semester at once, and their subjects follow.</p></div></div>
    <form className="department-form batch-form" onSubmit={add}>
      <label>Joining year<input type="number" min="2000" max="2100" value={form.joining_year} onChange={event => setForm({ ...form, joining_year: event.target.value })} placeholder={String(suggestedYear)} /></label>
      <label>Current semester<select value={form.current_semester} onChange={event => setForm({ ...form, current_semester: event.target.value })}>{Array.from({ length: limit }, (_, index) => index + 1).map(number => <option key={number} value={number}>Semester {number}</option>)}</select></label>
      <button className="primary-button">Add batch {batchLabel(Number(form.joining_year) || suggestedYear)}</button>
    </form>
    {error && <div className="inline-error">{error}</div>}
    <div className="batch-list">{activeBatches.map(batch => <article className="batch-row" key={batch.joining_year}>
        <div className="batch-name"><strong>{batch.label}</strong><small>Joined {batch.joining_year} · {batch.student_count} student{batch.student_count === 1 ? '' : 's'}</small></div>
        <div className="batch-progress">
          <span className="batch-semester">Semester {batch.current_semester} of {limit}</span>
          <span className="semester-meter" role="img" aria-label={`Semester ${batch.current_semester} of ${limit}`}>{Array.from({ length: limit }, (_, index) => <i key={index} className={index < batch.current_semester ? 'done' : ''} />)}</span>
          {batch.last_promoted_at && <small>Last moved {batch.last_from_semester} → {batch.last_to_semester ?? 'completed'} by {batch.last_promoted_by}, {timeAgo(batch.last_promoted_at)}</small>}
        </div>
        <div className="batch-actions">
          <button type="button" className="primary-button" onClick={() => setPromoting(batch)}>{batch.current_semester >= limit ? 'Complete batch' : `Move to Sem ${batch.current_semester + 1}`}</button>
          {!batch.student_count && <button type="button" className="person-remove" onClick={() => remove(batch)}>Delete</button>}
        </div>
      </article>)}{!activeBatches.length && !error && <p className="department-empty">{batches.length ? 'All batches have completed. Add the joining year of the next intake.' : 'No batches yet. Add the joining year of your first intake.'}</p>}</div>
    {promoting && <PromoteDialog batch={promoting} user={user} limit={limit} onClose={() => setPromoting(null)} onPromoted={updated => { setPromoting(null); setVersion(value => value + 1); announce(updated.current_semester ? `Batch ${updated.label} moved to Semester ${updated.current_semester}.` : `Batch ${updated.label} completed its final semester and was removed from the list.`) }} />}
  </section>
}
