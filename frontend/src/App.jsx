import { useEffect, useRef, useState } from 'react'
import { ALL_DEPARTMENTS, api, batchLabel, clearSession, errorMessage, initials, loadGoogleLibrary, readSession, saveSession, SECTIONS, semesterText, takeSignOutReason, timeAgo } from './api'
import { StudentImport } from './StudentImport'
import { NotificationsMenu, ProfileMenu } from './HeaderMenus'
import { BatchSettings } from './Batches'
import { ExamEditor, ExamsPage, StudentWorkspace } from './Exams'
import './App.css'

const emptyDashboard = { stats: [], exams: [], activity: [], performance: [] }
const icons = { Overview: '▦', Exams: '▤', Questions: '◉', Students: '♙', Professors: '♧', Departments: '⌘', Subjects: '⌗', Rooms: '▣' }
const adminMenu = ['Overview', 'Exams', 'Questions', 'Students', 'Professors', 'Departments', 'Subjects', 'Rooms', 'System config']
const professorMenu = ['Overview', 'Exams', 'Question bank', 'View']
const studentMenu = ['Overview', 'My exams']
const questionCsvTemplate = 'Question,Ans,Other 1,Other 2,Other 3\r\n'

// How long Google's sign-out pop-up stays open before Quizly closes it (enough for Google to clear its cookies).
const GOOGLE_SIGNOUT_MS = 3000

// Signing in stores the session and reloads, so the workspace starts from a clean page (no Google script left behind).
const startSession = session => { saveSession(session); window.location.reload() }

// How often a signed-in page checks that its session is still the account's current one (one sign-in per account).
const SESSION_CHECK_MS = 30000

function GoogleSignIn({ clientId }) {
  const buttonRef = useRef(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  // Set when this account is already signed in elsewhere: the Google credential waits here until the person
  // chooses to sign out the other device.
  const [pending, setPending] = useState(null)
  const signIn = (credential, replaceSession = false) => {
    setBusy(true); setError('')
    api.post('/auth/google', { credential, replace_session: replaceSession })
      .then(({ data }) => startSession(data))
      .catch(err => {
        setBusy(false)
        const detail = err.response?.data?.detail
        if (err.response?.status === 409 && detail?.code === 'session_active') setPending({ credential, ...detail })
        else { setPending(null); setError(errorMessage(err, 'Google sign-in failed. Please try again.')) }
      })
  }
  const signInRef = useRef(signIn)
  useEffect(() => { signInRef.current = signIn })
  useEffect(() => {
    let cancelled = false
    loadGoogleLibrary().then(google => {
      if (cancelled || !buttonRef.current) return
      // Never sign anyone in automatically: on a shared computer each person picks their own account.
      google.accounts.id.initialize({
        client_id: clientId,
        auto_select: false,
        callback: ({ credential }) => signInRef.current(credential),
      })
      google.accounts.id.disableAutoSelect()
      google.accounts.id.renderButton(buttonRef.current, { theme: 'outline', size: 'large', text: 'signin_with', shape: 'rectangular', width: 300 })
    }).catch(() => { if (!cancelled) setError('Google sign-in could not load. Check the internet connection and reload.') })
    return () => { cancelled = true }
  }, [clientId])
  return <div className="google-signin">
    <div ref={buttonRef} className="google-button" aria-busy={busy} hidden={Boolean(pending)} />
    {pending && <div className="session-conflict" role="alertdialog" aria-label="Already signed in elsewhere">
      <strong>Already signed in somewhere else</strong>
      <p>{pending.message} Signed in {timeAgo(pending.since)}. Only one sign-in per account is allowed.</p>
      <div className="session-conflict-actions">
        <button type="button" className="cancel-button" onClick={() => setPending(null)} disabled={busy}>Cancel</button>
        <button type="button" className="primary-button" onClick={() => signIn(pending.credential, true)} disabled={busy}>Sign out the other device and continue</button>
      </div>
    </div>}
    {busy && <small className="demo-login-note">Signing you in…</small>}
    {error && <div className="inline-error" role="alert">{error}</div>}
  </div>
}

function SignIn() {
  const [config, setConfig] = useState(null)
  const [reason] = useState(takeSignOutReason)
  useEffect(() => {
    api.get('/auth/config').then(({ data }) => setConfig(data)).catch(() => setConfig({ google_ready: false, unreachable: true }))
  }, [])
  return <main className="login-screen"><div className="login-brand"><span className="brand-mark"><span /></span><span>quizly<span className="brand-dot">.</span><small>ASSESSMENT PORTAL</small></span></div>
    <div className="login-card">
      <div className="login-eyebrow">NORTHBRIDGE INSTITUTE</div>
      <h1>Welcome back</h1>
      <p>Sign in with your Google account. Your email must be added to Quizly by the admin first.</p>
      {reason && <div className="signin-note signout-reason" role="status">{reason}</div>}
      {!config ? <small className="demo-login-note">Loading…</small>
        : config.google_ready ? <GoogleSignIn clientId={config.google_client_id} />
        : <div className="signin-note">{config.unreachable ? 'The server is not reachable. Start the backend API, then reload.' : 'Google sign-in is not set up yet. Put the Google client ID in backend/settings.env (GOOGLE_CLIENT_ID=…), then reload this page.'}</div>}
      <small className="demo-login-note">On a shared computer, always sign out when you finish: it also signs this browser out of Google for the next person.</small>
    </div>
    <div className="login-footer">Quizly · College assessment portal</div></main>
}

function ProfessorAdmin() {
  const [professors, setProfessors] = useState([])
  const [formOpen, setFormOpen] = useState(false)
  const [form, setForm] = useState({ name: '', email: '' })
  const [error, setError] = useState('')
  const load = () => api.get('/people', { params: { role: 'professor' } }).then(({ data }) => setProfessors(data)).catch(() => setError('Could not load professors.'))
  useEffect(() => { load() }, [])
  const add = async event => {
    event.preventDefault(); setError('')
    try { await api.post('/people', { ...form, role: 'professor', department: '', section: '' }); setForm({ name: '', email: '' }); setFormOpen(false); load() }
    catch (err) { setError(err.response?.data?.detail || 'Could not add this professor.') }
  }
  const remove = async professor => {
    setError('')
    let work
    try { work = (await api.get(`/professors/${professor.id}/work`)).data }
    catch (err) { setError(err.response?.data?.detail || 'Could not check this professor’s work.'); return }
    if (work.blockers.length) { setError(`${professor.name} can’t be deleted yet: ${work.blockers.join('; ')}.`); return }
    const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`
    const summary = [
      `Delete ${professor.name}? This permanently removes:`,
      `• ${plural(work.questions, 'question')} in ${plural(work.sets, 'set')}`,
      `• their question contributions to ${plural(work.subjects, 'subject')}`,
      work.past_attempts ? `Past results of ${plural(work.past_attempts, 'student attempt')} on their sets are kept.` : '',
    ].filter(Boolean).join('\n')
    if (!window.confirm(summary)) return
    try { await api.delete(`/people/${professor.id}`); setProfessors(items => items.filter(item => item.id !== professor.id)) }
    catch (err) { setError(err.response?.data?.detail || 'Could not delete this professor.') }
  }
  return <section className="workspace-page"><div className="page-heading"><div><div className="eyebrow">ADMINISTRATION</div><h1>Professors</h1><p>Professors can contribute questions to any subject.</p></div><button className="primary-button" onClick={() => setFormOpen(open => !open)}>Add professor</button></div>{error && <div className="inline-error">{error}</div>}{formOpen && <form className="user-form panel professor-form" onSubmit={add}><label>Full name<input required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder="Full name" /></label><label>Email<input required type="email" value={form.email} onChange={event => setForm({ ...form, email: event.target.value })} placeholder="Google account email" /></label><button className="primary-button">Save professor</button></form>}<section className="panel people-panel"><div className="people-heading"><div><h2>Professor directory</h2><p>{professors.length} profiles</p></div><span className="people-total">{professors.length}</span></div>{professors.length ? <div className="people-list">{professors.map(professor => <article className="person-row" key={professor.id}><span className="person-avatar prof-avatar">{professor.name.split(/\s+/).map(word => word[0]).slice(0, 2).join('').toUpperCase()}</span><div className="person-main"><strong>{professor.name}</strong><small>{professor.email}</small></div><span className="person-department">Can contribute to any subject</span><button className="person-remove" onClick={() => remove(professor)}>Delete professor</button></article>)}</div> : <div className="question-empty"><strong>No professors found</strong><p>Add a professor; they can contribute to any subject in the catalog.</p></div>}</section></section>
}

function StudentEditor({ student, departments, batches, onClose, onSaved }) {
  const [form, setForm] = useState({ name: student.name, email: student.email, department_id: String(student.department_id || ''), batch_year: String(student.batch_year || ''), section: student.section || '' })
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  // A student may stay in a completed batch, but cannot be moved into one.
  const batchOptions = batches.filter(batch => batch.current_semester != null || batch.joining_year === student.batch_year)
  const department = departments.find(item => String(item.id) === form.department_id)
  const batch = batches.find(item => String(item.joining_year) === form.batch_year)
  const departmentChanged = form.department_id !== String(student.department_id || '')
  const batchChanged = form.batch_year !== String(student.batch_year || '')
  const save = async event => {
    event.preventDefault(); setSaving(true); setError('')
    try {
      const { data } = await api.put(`/people/${student.id}`, { name: form.name, email: form.email, role: 'student', department_id: Number(form.department_id), batch_year: Number(form.batch_year), section: form.section })
      onSaved(data)
    } catch (err) { setError(err.response?.data?.detail || 'Could not save this student.'); setSaving(false) }
  }
  return <div className="modal-backdrop" onMouseDown={event => event.target === event.currentTarget && onClose()}>
    <form className="modal student-editor" onSubmit={save}>
      <button type="button" className="modal-close" onClick={onClose} aria-label="Close">×</button>
      <span className="modal-mark">✎</span>
      <h2>Edit student</h2>
      <p>{student.name} · {student.email}</p>
      <div className="modal-fields">
        <label>Full name<input required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} /></label>
        <label>Email<input required type="email" value={form.email} onChange={event => setForm({ ...form, email: event.target.value })} /></label>
      </div>
      <label>Department<select required value={form.department_id} onChange={event => setForm({ ...form, department_id: event.target.value })}><option value="">Select department</option>{departments.map(item => <option key={item.id} value={item.id}>{item.name} ({item.code})</option>)}</select></label>
      <div className="modal-fields">
        <label>Batch<select required value={form.batch_year} onChange={event => setForm({ ...form, batch_year: event.target.value })}><option value="">Select batch</option>{batchOptions.map(item => <option key={item.joining_year} value={item.joining_year}>{item.label} · {item.current_semester ? `Semester ${item.current_semester}` : 'Completed'}</option>)}</select></label>
        <label>Section<select value={form.section} onChange={event => setForm({ ...form, section: event.target.value })}>{(SECTIONS.includes(form.section) ? SECTIONS : [form.section, ...SECTIONS]).map(item => <option key={item} value={item}>{item || 'Select section'}</option>)}</select></label>
      </div>
      {(departmentChanged || batchChanged) && department && batch && <p className="student-editor-note">From now on {form.name.split(' ')[0] || 'this student'} gets <strong>{department.name}</strong> subjects for <strong>{batch.current_semester ? `Semester ${batch.current_semester}` : 'no semester (batch completed)'}</strong>. Results of exams already taken are kept.</p>}
      {error && <div className="inline-error">{error}</div>}
      <div className="modal-actions">
        <button type="button" className="cancel-button" onClick={onClose}>Cancel</button>
        <button className="primary-button" disabled={saving}>{saving ? 'Saving…' : 'Save changes'}</button>
      </div>
    </form>
  </div>
}

const STUDENT_PAGE_LIMIT = 500

function StudentAdmin({ announce }) {
  const [students, setStudents] = useState([])
  const [loading, setLoading] = useState(false)
  const [departments, setDepartments] = useState([])
  const [batches, setBatches] = useState([])
  const [batchFilter, setBatchFilter] = useState('')
  const [departmentFilter, setDepartmentFilter] = useState('')
  const [semesterFilter, setSemesterFilter] = useState('')
  const [sectionFilter, setSectionFilter] = useState('')
  const [search, setSearch] = useState('')
  const [version, setVersion] = useState(0)
  const [editing, setEditing] = useState(null)
  const [formOpen, setFormOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const blank = { name: '', email: '', department_id: '', batch_year: '', section: 'I' }
  const [form, setForm] = useState(blank)
  const [error, setError] = useState('')
  // Only the dropdown options load with the page; students are fetched once a filter or search is chosen.
  const loadOptions = () => Promise.all([api.get('/departments'), api.get('/batches')])
    .then(([departmentsResult, batchesResult]) => { setDepartments(departmentsResult.data); setBatches(batchesResult.data) })
    .catch(() => setError('Could not load departments or batches.'))
  useEffect(() => { loadOptions() }, [])
  const query = search.trim()
  const filtersOn = Boolean(query || departmentFilter || batchFilter || semesterFilter || sectionFilter)
  useEffect(() => {
    if (!filtersOn) return
    // Wait until typing pauses so a search does not send one request per keystroke.
    const timer = window.setTimeout(() => {
      setLoading(true)
      api.get('/people', { params: { role: 'student', department_id: departmentFilter || undefined, batch_year: batchFilter || undefined, semester: semesterFilter || undefined, section: sectionFilter || undefined, q: query || undefined, limit: STUDENT_PAGE_LIMIT + 1 } })
        .then(({ data }) => { setStudents(data); setError('') })
        .catch(() => setError('Could not load students.'))
        .finally(() => setLoading(false))
    }, query ? 350 : 0)
    return () => window.clearTimeout(timer)
  }, [filtersOn, query, departmentFilter, batchFilter, semesterFilter, sectionFilter, version])
  const refresh = () => setVersion(value => value + 1)
  const add = async event => {
    event.preventDefault(); setError('')
    try {
      await api.post('/people', { name: form.name, email: form.email, role: 'student', department_id: Number(form.department_id), batch_year: Number(form.batch_year), section: form.section })
      setForm(blank); setFormOpen(false); announce(`${form.name} added.`); loadOptions(); refresh()
    } catch (err) { setError(err.response?.data?.detail || 'Could not add this student.') }
  }
  const remove = async student => {
    if (!window.confirm(`Remove ${student.name} from this workspace?`)) return
    try { await api.delete(`/people/${student.id}`); setStudents(items => items.filter(item => item.id !== student.id)); loadOptions() }
    catch (err) { setError(err.response?.data?.detail || 'Could not remove this student.') }
  }
  const saved = updated => { setEditing(null); announce(`${updated.name} updated.`); refresh() }
  const clearFilters = () => { setSearch(''); setDepartmentFilter(''); setBatchFilter(''); setSemesterFilter(''); setSectionFilter('') }
  const openBatches = batches.filter(batch => batch.current_semester != null)
  const semesterOptions = [...new Set(batches.map(batch => batch.current_semester).filter(Boolean))].sort((a, b) => a - b)
  const totalStudents = batches.reduce((total, batch) => total + batch.student_count, 0)
  const shown = filtersOn ? students.slice(0, STUDENT_PAGE_LIMIT) : []
  const more = filtersOn && students.length > STUDENT_PAGE_LIMIT
  const summary = !filtersOn ? `${totalStudents} students · choose a filter or search to list them` : loading ? 'Loading…' : more ? `Showing the first ${STUDENT_PAGE_LIMIT} matches — add a filter to narrow the list` : `${shown.length} student${shown.length === 1 ? '' : 's'} found`
  return <section className="workspace-page"><div className="page-heading"><div><div className="eyebrow">ADMINISTRATION</div><h1>Students</h1><p>Manage students by department, batch (joining year), and section. A batch’s semester decides which subjects its students get.</p></div><div className="heading-actions"><button className="outline-button" onClick={() => { setImportOpen(open => !open); setFormOpen(false) }}>Bulk import</button><button className="primary-button" onClick={() => { setFormOpen(open => !open); setImportOpen(false) }}>Add student</button></div></div>{error && <div className="inline-error">{error}</div>}
    {importOpen && <StudentImport departments={departments} batches={batches} onClose={() => setImportOpen(false)} onImported={added => { setImportOpen(false); announce(`${added} student${added === 1 ? '' : 's'} imported.`); loadOptions(); refresh() }} />}
    {formOpen && <form className="user-form panel" onSubmit={add}><label>Full name<input required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder="Full name" /></label><label>Email<input required type="email" value={form.email} onChange={event => setForm({ ...form, email: event.target.value })} placeholder="Google account email" /></label><label>Department<select required value={form.department_id} onChange={event => setForm({ ...form, department_id: event.target.value })}><option value="">Select department</option>{departments.map(department => <option key={department.id} value={department.id}>{department.name} ({department.code})</option>)}</select></label><label>Batch<select required value={form.batch_year} onChange={event => setForm({ ...form, batch_year: event.target.value })}><option value="">Select batch</option>{openBatches.map(batch => <option key={batch.joining_year} value={batch.joining_year}>{batch.label} · Semester {batch.current_semester}</option>)}</select></label><label>Section<select value={form.section} onChange={event => setForm({ ...form, section: event.target.value })}>{SECTIONS.map(item => <option key={item} value={item}>{item}</option>)}</select></label><button className="primary-button" disabled={!departments.length || !openBatches.length}>Save student</button></form>}
    <section className="panel people-panel"><div className="people-heading"><div><h2>Students directory</h2><p aria-live="polite">{summary}</p></div></div>
      <div className="student-toolbar"><label className="student-search"><span className="visually-hidden">Search students</span><span aria-hidden="true">⌕</span><input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search name, email, department, section, or batch" /></label><label className="batch-filter"><span className="visually-hidden">Filter by department</span><select value={departmentFilter} onChange={event => setDepartmentFilter(event.target.value)}><option value="">All departments</option>{departments.map(department => <option key={department.id} value={department.id}>{department.name} ({department.code})</option>)}</select></label><label className="batch-filter"><span className="visually-hidden">Filter by batch</span><select value={batchFilter} onChange={event => setBatchFilter(event.target.value)}><option value="">All batches</option>{batches.map(batch => <option key={batch.joining_year} value={batch.joining_year}>{batch.label} · {batch.current_semester ? `Sem ${batch.current_semester}` : 'Completed'}</option>)}</select></label><label className="batch-filter"><span className="visually-hidden">Filter by semester</span><select value={semesterFilter} onChange={event => setSemesterFilter(event.target.value)}><option value="">All semesters</option>{semesterOptions.map(number => <option key={number} value={number}>Semester {number}</option>)}<option value="completed">Completed</option></select></label><label className="batch-filter"><span className="visually-hidden">Filter by section</span><select value={sectionFilter} onChange={event => setSectionFilter(event.target.value)}><option value="">All sections</option>{SECTIONS.map(item => <option key={item} value={item}>Section {item}</option>)}</select></label>{filtersOn && <button type="button" className="person-remove clear-filters" onClick={clearFilters}>Clear filters</button>}</div>
      {!filtersOn ? <div className="question-empty"><strong>Choose a filter to see students</strong><p>Pick a department, batch, semester or section, or search by name or email. Students load only for the filters you choose.</p></div>
        : shown.length ? <div className={`people-list ${loading ? 'is-loading' : ''}`}>{shown.map(student => <article className="person-row" key={student.id}><span className="person-avatar">{initials(student.name)}</span><div className="person-main"><strong>{student.name}</strong><small>{student.email}</small></div><span className="person-department">{student.department || 'No department'}</span><span className="person-cohort">{student.batch_year ? `Batch ${batchLabel(student.batch_year)} · ${student.current_semester ? `Sem ${student.current_semester}` : 'Completed'}` : 'No batch'} · Section {student.section || '—'}</span><div className="person-actions"><button className="person-remove" onClick={() => setEditing(student)} aria-label={`Edit ${student.name}`}>Edit</button><button className="person-remove" onClick={() => remove(student)} aria-label={`Remove ${student.name}`}>Remove</button></div></article>)}</div>
        : !loading && <div className="question-empty"><strong>No students found</strong><p>No students match this search and these filters.</p></div>}
    </section>
    {editing && <StudentEditor student={editing} departments={departments} batches={batches} onClose={() => setEditing(null)} onSaved={saved} />}
  </section>
}

function SubjectAdmin() {
  const blank = { name: '', code: '', department: '', semester_number: 1 }
  const [subjects, setSubjects] = useState([])
  const [departments, setDepartments] = useState([])
  const [systemSettings, setSystemSettings] = useState({ semesters_per_department: 8 })
  const [form, setForm] = useState(blank)
  const [editing, setEditing] = useState(null)
  const [open, setOpen] = useState(false)
  const [error, setError] = useState('')
  const load = () => Promise.all([api.get('/subjects'), api.get('/settings'), api.get('/departments')])
    .then(([subjectResponse, settingsResponse, departmentResponse]) => { setSubjects(subjectResponse.data); setSystemSettings(settingsResponse.data); setDepartments(departmentResponse.data) })
    .catch(() => setError('Could not load subjects. Check that the API is running.'))
  useEffect(() => { load() }, [])
  const save = async event => {
    event.preventDefault(); setError('')
    try { if (editing) await api.put(`/subjects/${editing}`, form); else await api.post('/subjects', form); await load(); setEditing(null); setForm(blank); setOpen(false) }
    catch (err) { setError(err.response?.data?.detail || 'Could not save subject.') }
  }
  const edit = subject => { setEditing(subject.id); setForm({ name: subject.name, code: subject.code, department: subject.department, semester_number: subject.semester_number }); setOpen(true) }
  return <section className="workspace-page"><div className="page-heading"><div><div className="eyebrow">ADMINISTRATION</div><h1>Subject catalog</h1><p>Create coded subjects; professors can contribute without being assigned.</p></div><button className="primary-button" onClick={() => { setEditing(null); setForm(blank); setOpen(value => !value) }}>＋ Add subject</button></div>{error && <div className="inline-error">{error}</div>}
    {open && <form className="panel subject-admin-form" onSubmit={save}><div className="subject-admin-fields"><label>Subject name<input required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder="Data Structures" /></label><label>Subject code<input required value={form.code} onChange={event => setForm({ ...form, code: event.target.value.toUpperCase() })} placeholder="CS301" /></label><label>Department<select required value={form.department} onChange={event => setForm({ ...form, department: event.target.value })}><option value="">Select department</option><option value={ALL_DEPARTMENTS}>All departments</option>{departments.map(department => <option key={department.id} value={department.name}>{department.name} ({department.code})</option>)}</select></label><label>Semester<select value={form.semester_number} onChange={event => setForm({ ...form, semester_number: Number(event.target.value) })}>{Array.from({ length: systemSettings.semesters_per_department }, (_, index) => index + 1).map(number => <option key={number} value={number}>Semester {number}</option>)}<option value={0}>All semesters</option></select></label></div><div className="subject-admin-actions"><button type="button" className="cancel-button" onClick={() => { setOpen(false); setEditing(null); setForm(blank) }}>Cancel</button><button className="primary-button">{editing ? 'Save subject' : 'Create subject'}</button></div></form>}
    <section className="panel people-panel"><div className="people-heading"><div><h2>Subjects</h2><p>{subjects.length} subjects · all professors can contribute</p></div><span className="people-total">{subjects.length}</span></div>{subjects.length ? <div className="people-list">{subjects.map(subject => <article className="person-row subject-row" key={subject.id}><span className="subject-code-badge">{subject.code}</span><div className="person-main"><strong>{subject.name}</strong><small>{subject.department} · {semesterText(subject.semester_number)}</small></div><span className="person-cohort">{subject.question_count || 0} questions</span><button className="person-remove" onClick={() => edit(subject)}>Edit</button></article>)}</div> : <div className="question-empty"><strong>No subjects yet</strong><p>Create a coded subject; professors can contribute to it without an assignment.</p><button className="primary-button" onClick={() => setOpen(true)}>＋ Add subject</button></div>}</section>
  </section>
}

function AdminQuestionReview() {
  const [departments, setDepartments] = useState([])
  const [subjects, setSubjects] = useState([])
  const [questions, setQuestions] = useState([])
  const [department, setDepartment] = useState('')
  const [semester, setSemester] = useState('')
  const [subjectId, setSubjectId] = useState('')
  const [professorEmail, setProfessorEmail] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    const load = async () => {
      try {
        const [departmentResult, subjectResult] = await Promise.all([api.get('/departments'), api.get('/subjects')])
        setDepartments(departmentResult.data); setSubjects(subjectResult.data)
        const questionResults = await Promise.all(subjectResult.data.map(subject => api.get(`/subjects/${subject.id}/questions`, { params: { view_all: true } })))
        setQuestions(questionResults.flatMap((result, index) => {
          const subject = subjectResult.data[index]
          return result.data.map(question => ({ ...question, subject_id: subject.id, subject_name: subject.name, subject_code: subject.code, department: subject.department, semester_number: subject.semester_number }))
        }))
      } catch { setError('Could not load the question review. Check that the API is running.') }
    }
    load()
  }, [])
  const inDepartment = value => !department || value === department || value === ALL_DEPARTMENTS
  const inSemester = value => !semester || String(value) === semester || Number(value) === 0
  const departmentSubjects = subjects.filter(subject => inDepartment(subject.department))
  const semesters = [...new Set(departmentSubjects.map(subject => String(subject.semester_number)))].sort((a, b) => Number(a) - Number(b))
  const semesterSubjects = departmentSubjects.filter(subject => inSemester(subject.semester_number))
  const selectedSubject = subjects.find(subject => String(subject.id) === subjectId)
  const subjectQuestions = questions.filter(question => (!subjectId || String(question.subject_id) === subjectId) && inDepartment(question.department) && inSemester(question.semester_number) && (!professorEmail || question.professor_email === professorEmail))
  const authors = [...new Map(questions.filter(question => question.professor_email).map(question => [question.professor_email, { email: question.professor_email, name: question.professor_name }])).values()].sort((a, b) => a.name.localeCompare(b.name))
  return <section className="workspace-page"><div className="page-heading"><div><div className="eyebrow">ADMINISTRATION</div><h1>Question review</h1><p>Browse questions by department, semester, subject, and professor. Correct answers are marked.</p></div></div><div className="admin-review-filters"><label>Department<select value={department} onChange={event => { setDepartment(event.target.value); setSemester(''); setSubjectId('') }}><option value="">All departments</option>{departments.map(item => <option key={item.id} value={item.name}>{item.name}</option>)}</select></label><label>Semester<select value={semester} onChange={event => { setSemester(event.target.value); setSubjectId('') }}><option value="">All semesters</option>{semesters.map(item => <option key={item} value={item}>{semesterText(Number(item))}</option>)}</select></label><label>Subject<select value={subjectId} onChange={event => setSubjectId(event.target.value)}><option value="">All subjects</option>{semesterSubjects.map(item => <option key={item.id} value={item.id}>{item.code} - {item.name}</option>)}</select></label><label>Professor<select value={professorEmail} onChange={event => setProfessorEmail(event.target.value)}><option value="">All professors</option>{authors.map(author => <option key={author.email} value={author.email}>{author.name} ({author.email})</option>)}</select></label></div>{error && <div className="inline-error">{error}</div>}{selectedSubject && <div className="review-subject-summary"><span className="subject-code-badge">{selectedSubject.code}</span><div><strong>{selectedSubject.name}</strong><small>{selectedSubject.department} - {semesterText(selectedSubject.semester_number)}</small></div></div>}<section className="panel admin-question-list"><div className="people-heading"><div><h2>Questions</h2><p>{subjectQuestions.length} questions match these filters</p></div><span className="people-total">{subjectQuestions.length}</span></div>{subjectQuestions.length ? subjectQuestions.map((question, index) => <article className="admin-review-question" key={question.id}><div className="admin-review-question-head"><strong>Q{index + 1}. {question.prompt}</strong><span>{question.professor_name || 'Former professor'} - {question.subject_code || selectedSubject?.code}</span></div><div className="review-answer-grid">{['A', 'B', 'C', 'D'].map(letter => <span className={question.correct_option === letter ? 'answer-correct' : ''} key={letter}><b>{letter}</b>{question[`option_${letter.toLowerCase()}`]}{question.correct_option === letter && <i>Correct answer</i>}</span>)}</div><small className="admin-review-context">{question.department} - {semesterText(question.semester_number)} - {question.subject_name} - Set {question.set_number}</small></article>) : <div className="question-empty"><strong>No questions match these filters</strong><p>Choose another department, semester, subject, or professor.</p></div>}</section></section>
}

function ProfessorReview({ settings }) {
  const [subjects, setSubjects] = useState([])
  const [subjectId, setSubjectId] = useState('')
  const [search, setSearch] = useState('')
  const [questions, setQuestions] = useState([])
  const [error, setError] = useState('')
  useEffect(() => {
    api.get('/subjects')
      .then(({ data }) => { setSubjects(data); if (data.length) setSubjectId(String(data[0].id)) })
      .catch(() => setError('Could not load subjects. Check that the API is running.'))
  }, [])
  useEffect(() => {
    if (!subjectId) return
    api.get(`/subjects/${subjectId}/questions`, { params: { view_all: true } }).then(({ data }) => setQuestions(data)).catch(err => setError(err.response?.data?.detail || 'Could not load the subject question sets.'))
  }, [subjectId])
  const filtered = subjects.filter(subject => `${subject.code} ${subject.name} ${subject.department}`.toLowerCase().includes(search.toLowerCase()))
  const subject = subjects.find(item => String(item.id) === String(subjectId))
  const contributors = [...new Map(questions.filter(question => question.professor_email).map(question => [
    question.professor_email.toLowerCase(),
    { email: question.professor_email, name: question.professor_name || question.professor_email },
  ])).values()].sort((first, second) => first.name.localeCompare(second.name))
  return <section className="workspace-page">
    <div className="page-heading"><div><div className="eyebrow">PROFESSOR WORKSPACE · READ ONLY</div><h1>View subject sets</h1><p>Review contributors’ separate sets for any subject, including answers and authors.</p></div></div>
    <div className="question-controls"><label>Search by subject code or name<input className="subject-code-search" value={search} onChange={event => setSearch(event.target.value)} placeholder="e.g. CS301 or Data Structures" /></label><label>Subject<select value={subjectId} onChange={event => setSubjectId(event.target.value)}><option value="">Select subject</option>{filtered.map(item => <option key={item.id} value={item.id}>{item.code} · {item.name}</option>)}</select></label></div>
    {error && <div className="inline-error">{error}</div>}
    {subject ? <>
      <div className="review-subject-summary"><span className="subject-code-badge">{subject.code}</span><div><strong>{subject.name}</strong><small>{subject.department} · {semesterText(subject.semester_number)} · {contributors.length} contributors · {questions.length} questions across all sets</small></div></div>
      {contributors.length ? <div className="review-professor-list">{contributors.map(contributor => {
        const contributorQuestions = questions.filter(question => question.professor_email?.toLowerCase() === contributor.email.toLowerCase())
        const setNumbers = [...new Set(contributorQuestions.map(question => question.set_number))].sort((first, second) => first - second)
        return <section className="panel review-professor" key={contributor.email}>
          <div className="review-professor-head"><span className="person-avatar prof-avatar">{contributor.name.split(/\s+/).map(word => word[0]).slice(0, 2).join('').toUpperCase()}</span><div><strong>{contributor.name}</strong><small>{contributor.email} · contributor</small></div><span className="review-slots">{setNumbers.length} sets</span></div>
          <div className="review-set-list">{setNumbers.map(setNo => {
            const setQuestions = contributorQuestions.filter(question => question.set_number === setNo)
            return <article className="review-set" key={setNo}>
              <div className="review-set-heading"><strong>Set {setNo}</strong><span>{setQuestions.length} / {settings.max_questions_per_set} questions</span></div>
              {setQuestions.map((question, index) => <div className="review-question" key={question.id}><strong className="review-prompt">Q{index + 1}. {question.prompt}</strong><div className="review-answer-grid">{['A', 'B', 'C', 'D'].map(letter => <span className={question.correct_option === letter ? 'answer-correct' : ''} key={letter}><b>{letter}</b>{question[`option_${letter.toLowerCase()}`]}{question.correct_option === letter && <i>Correct answer</i>}</span>)}</div><small className="question-author">Added by {question.professor_name || contributor.name}</small></div>)}
            </article>
          })}</div>
        </section>
      })}</div> : <section className="panel question-empty"><strong>No contributions yet</strong><p>Contributors’ questions will appear here, grouped by professor and set.</p></section>}
    </> : <section className="panel question-empty"><strong>{subjects.length ? 'No subject matches that search' : 'No subjects available'}</strong><p>{subjects.length ? 'Try another subject code or name.' : 'Ask an administrator to create a coded subject.'}</p></section>}
  </section>
}

function ProfessorWorkspace({ settings, announce, user }) {
  const [subjects, setSubjects] = useState([])
  const [subjectId, setSubjectId] = useState('')
  const [setNumber, setSetNumber] = useState(1)
  const [loadedQuestions, setQuestions] = useState([])
  const [loadedSetCounts, setSetCounts] = useState({})
  const questions = subjectId ? loadedQuestions : []
  const setCounts = subjectId ? loadedSetCounts : {}
  const [subjectSearch, setSubjectSearch] = useState('')
  const [editing, setEditing] = useState(null)
  const [questionModal, setQuestionModal] = useState(false)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const [importing, setImporting] = useState(false)
  const csvInput = useRef(null)
  const emptyQuestion = { prompt: '', option_a: '', option_b: '', option_c: '', option_d: '', correct_option: 'A' }
  const [draft, setDraft] = useState(emptyQuestion)
  const selectedSubject = subjects.find(subject => String(subject.id) === String(subjectId))

  useEffect(() => {
    api.get('/subjects')
      .then(({ data }) => { setSubjects(data); if (data.length) setSubjectId(current => current || String(data[0].id)) })
      .catch(() => setError('Connect to the API to load and save subjects.'))
  }, [])
  useEffect(() => {
    if (!subjectId) return
    api.get(`/subjects/${subjectId}/questions`, { params: { set_number: setNumber, professor_email: user.email } }).then(({ data }) => setQuestions(data)).catch(() => setError('Could not load questions. Check that the API is running.'))
  }, [subjectId, setNumber, user.email])
  useEffect(() => {
    if (!subjectId) return
    api.get(`/subjects/${subjectId}/questions`, { params: { professor_email: user.email } }).then(({ data }) => setSetCounts(data.reduce((counts, question) => ({ ...counts, [question.set_number]: (counts[question.set_number] || 0) + 1 }), {}))).catch(() => {})
  }, [subjectId, user.email, loadedQuestions])
  const saveQuestion = async (event) => {
    event.preventDefault(); if (!subjectId) return
    setSaving(true); setError('')
    const payload = { ...draft, set_number: setNumber, professor_email: user.email }
    try {
      if (editing) await api.put(`/questions/${editing.id}`, payload)
      else await api.post(`/subjects/${subjectId}/questions`, payload)
      const { data } = await api.get(`/subjects/${subjectId}/questions`, { params: { set_number: setNumber, professor_email: user.email } }); setQuestions(data)
      setSubjects(items => items.map(item => item.id === Number(subjectId) ? { ...item, question_count: Number(item.question_count || 0) + (editing ? 0 : 1) } : item))
      setEditing(null); setDraft(emptyQuestion); setQuestionModal(false); announce(editing ? 'Question updated.' : 'Question added.')
    } catch (err) { setError(err.response?.data?.detail || 'Could not save the question.') }
    finally { setSaving(false) }
  }
  const importCsv = async event => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (!file.name.toLowerCase().endsWith('.csv')) { setError('Choose a CSV file.'); return }
    if (!subjectId) return
    setImporting(true); setError('')
    try {
      const { data } = await api.post(`/subjects/${subjectId}/questions/import`, {
        professor_email: user.email,
        set_number: setNumber,
        csv_text: await file.text(),
      })
      const { data: updatedQuestions } = await api.get(`/subjects/${subjectId}/questions`, { params: { set_number: setNumber, professor_email: user.email } })
      setQuestions(updatedQuestions)
      setSubjects(items => items.map(item => item.id === Number(subjectId) ? { ...item, question_count: Number(item.question_count || 0) + data.imported } : item))
      const importedText = `${data.imported} question${data.imported === 1 ? '' : 's'} imported`
      const skippedText = `${data.skipped} row${data.skipped === 1 ? '' : 's'} skipped because the set is full`
      announce(data.skipped ? `${importedText}; ${skippedText}.` : `${importedText}.`)
    } catch (err) { setError(errorMessage(err, 'Could not import this CSV.')) }
    finally { setImporting(false) }
  }
  const copyAiPrompt = async () => {
    if (!selectedSubject) return
    const prompt = `Create multiple-choice questions of ${settings.max_questions_per_set} for the subject "${selectedSubject.name}" using only the complete subject content pasted below.\n\nReturn only valid CSV file, with no Markdown fences or extra commentary. Use this exact header row:\nQuestion,Ans,Other 1,Other 2,Other 3\n\nFor each question, put the question text in Question, its correct answer text in Ans, and three plausible incorrect answers in Other 1, Other 2, and Other 3. Include exactly one correct answer per row. Quote CSV fields when needed, and do not add explanations or numbering.\n\nComplete subject content:\n[PASTE THE FULL SUBJECT CONTENT HERE]`
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(prompt)
      else {
        const textarea = document.createElement('textarea')
        textarea.value = prompt
        textarea.setAttribute('readonly', '')
        textarea.style.position = 'fixed'
        textarea.style.opacity = '0'
        document.body.appendChild(textarea)
        let copied
        try { textarea.select(); copied = document.execCommand('copy') }
        finally { textarea.remove() }
        if (!copied) throw new Error('Clipboard copy was rejected')
      }
      announce('AI prompt copied. Paste the full subject content where indicated.')
    } catch { setError('Could not copy the AI prompt. Check clipboard permissions and try again.') }
  }
  const editQuestion = question => { setEditing(question); setQuestionModal(true); setDraft({ prompt: question.prompt, option_a: question.option_a, option_b: question.option_b, option_c: question.option_c, option_d: question.option_d, correct_option: question.correct_option }) }
  const removeQuestion = async question => {
    if (!window.confirm(atLimit ? `Delete this question? Set ${setNumber} will be incomplete and won’t be given in exams until it has ${settings.max_questions_per_set} questions again.` : 'Delete this question?')) return
    try { await api.delete(`/questions/${question.id}`, { params: { professor_email: user.email } }); setQuestions(items => items.filter(item => item.id !== question.id)); setSubjects(items => items.map(item => item.id === Number(subjectId) ? { ...item, question_count: Math.max(0, Number(item.question_count || 0) - 1) } : item)); announce('Question deleted.') }
    catch { setError('Could not delete this question.') }
  }
  const atLimit = questions.length >= settings.max_questions_per_set

  const filteredSubjects = subjects.filter(subject => `${subject.code} ${subject.name} ${subject.department}`.toLowerCase().includes(subjectSearch.toLowerCase()))
  const setNumbers = [...new Set([1, setNumber, ...Object.keys(setCounts).map(Number)])].sort((a, b) => a - b)
  const addSet = () => setSetNumber(Math.max(0, ...setNumbers) + 1)
  // A professor finishes one set before starting the next; unfinished sets are never given in exams.
  const perSet = settings.max_questions_per_set
  const countOf = number => number === setNumber ? questions.length : setCounts[number] || 0
  const unfinishedSet = setNumbers.find(number => countOf(number) < perSet)
  const remaining = perSet - questions.length
  return <section className="workspace-page"><div className="page-heading"><div><div className="eyebrow">PROFESSOR WORKSPACE</div><h1>Question bank</h1><p>Search by subject code and manage your own question sets.</p></div><button className="primary-button" disabled={!subjectId || atLimit} onClick={() => { setEditing(null); setDraft(emptyQuestion); setQuestionModal(true) }}>＋ Add question</button></div>
    <div className="question-controls"><label>Find subject by code<input className="subject-code-search" value={subjectSearch} onChange={event => setSubjectSearch(event.target.value)} placeholder="Search code, e.g. CS301" /></label><label>Subject<select value={subjectId} onChange={event => { setSubjectId(event.target.value); setSetNumber(1) }}><option value="">Select subject</option>{filteredSubjects.map(subject => <option key={subject.id} value={subject.id}>{subject.code} · {subject.name}</option>)}</select></label><div className="bulk-question-tools"><label className={`outline-button bulk-question-upload ${!subjectId || atLimit || importing ? 'disabled' : ''}`}><input ref={csvInput} type="file" accept=".csv,text/csv" onChange={importCsv} disabled={!subjectId || atLimit || importing} />{importing ? 'Uploading…' : 'Upload bulk questions'}</label><a className="outline-button" href={`data:text/csv;charset=utf-8,${encodeURIComponent(questionCsvTemplate)}`} download="quizly-question-template.csv">Download CSV format</a><button type="button" className="outline-button" disabled={!selectedSubject} onClick={copyAiPrompt}>Copy AI prompt</button></div></div>
    {subjectId && <p className="bulk-question-hint">CSV columns: Question, Ans (correct answer), Other 1, Other 2, Other 3. The selected subject and set are used for import.</p>}
    {error && <div className="inline-error">{error}</div>}
    <section className="panel question-panel"><div className="question-panel-head"><div><h2>{selectedSubject ? `${selectedSubject.code} - ${selectedSubject.name}` : 'Choose a subject'}</h2><p>{selectedSubject?.department || 'Choose a subject to view your sets'}</p></div><span className="question-limit">{questions.length} / {settings.max_questions_per_set} questions</span></div><p className="set-guidance">Your sets are separate from other professors contributing to this subject. Each set needs exactly {perSet} questions before it can be given in an exam; finish a set before starting the next one.</p>
      <div className="set-tabs">{setNumbers.map(number => { const complete = countOf(number) >= perSet; return <button className={`${setNumber === number ? 'active' : ''} ${complete ? 'set-complete' : 'set-incomplete'}`} key={number} onClick={() => setSetNumber(number)} title={complete ? 'Complete' : `${countOf(number)} of ${perSet} questions`}>Set {number}<small>{complete ? '✓' : `${countOf(number)}/${perSet}`}</small></button> })}{selectedSubject && <button className="add-set-button" onClick={addSet} disabled={unfinishedSet !== undefined} title={unfinishedSet !== undefined ? `Finish Set ${unfinishedSet} first` : undefined}>+ Add set</button>}</div>
      {selectedSubject && unfinishedSet !== undefined && unfinishedSet !== setNumber && <p className="set-guidance">Finish Set {unfinishedSet} ({countOf(unfinishedSet)} of {perSet} questions) before adding another set.</p>}
      {atLimit
        ? <div className="limit-note set-done">Set {setNumber} is complete with {perSet} questions and can be given in exams.</div>
        : selectedSubject && questions.length > 0 && <div className="limit-note">Set {setNumber} is incomplete: add {remaining} more question{remaining === 1 ? '' : 's'}. Students never get an incomplete set.</div>}
      <div className="question-list">{questions.map((question, index) => <article className="question-card" key={question.id}><div className="question-card-head"><span className="question-number">Q{index + 1}</span><strong>{question.prompt}</strong><div><button onClick={() => editQuestion(question)}>Edit</button><button onClick={() => removeQuestion(question)}>Delete</button></div></div><div className="option-grid">{['A', 'B', 'C', 'D'].map(letter => <span className={question.correct_option === letter ? 'correct' : ''} key={letter}><b>{letter}</b>{question[`option_${letter.toLowerCase()}`]}{question.correct_option === letter && <i>Correct</i>}</span>)}</div></article>)}
      {!questions.length && <div className="question-empty"><span>◉</span><strong>{selectedSubject ? `No questions in Set ${setNumber} yet` : 'Choose a subject to start contributing'}</strong><p>{selectedSubject ? 'Add a question to start building this set.' : 'Search for any subject above. Your own sets stay separate from other contributors.'}</p>{selectedSubject && <button className="primary-button" disabled={atLimit} onClick={() => { setEditing(null); setDraft(emptyQuestion); setQuestionModal(true) }}>＋ Add the first question</button>}</div>}
    </div></section>
    {questionModal && <div className="modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) { setQuestionModal(false); setEditing(null); setDraft(emptyQuestion) } }}><form className="modal question-modal" onSubmit={saveQuestion}><button type="button" className="modal-close" onClick={() => { setQuestionModal(false); setEditing(null); setDraft(emptyQuestion) }}>×</button><span className="modal-mark">◉</span><h2>{editing ? 'Edit question' : 'Add a question'}</h2><p>{selectedSubject?.name} · Set {setNumber}</p><label>Question<input required autoFocus value={draft.prompt} onChange={event => setDraft({ ...draft, prompt: event.target.value })} placeholder="Write the question" /></label><div className="option-form">{['a', 'b', 'c', 'd'].map(letter => <label key={letter}>Option {letter.toUpperCase()}<input required value={draft[`option_${letter}`]} onChange={event => setDraft({ ...draft, [`option_${letter}`]: event.target.value })} /></label>)}</div><label>Correct answer<select value={draft.correct_option} onChange={event => setDraft({ ...draft, correct_option: event.target.value })}>{['A', 'B', 'C', 'D'].map(letter => <option key={letter} value={letter}>Option {letter}</option>)}</select></label><div className="modal-actions"><button type="button" className="cancel-button" onClick={() => { setQuestionModal(false); setEditing(null); setDraft(emptyQuestion) }}>Cancel</button><button className="primary-button" disabled={saving}>{saving ? 'Saving…' : editing ? 'Save changes' : 'Add question'}</button></div></form></div>}
  </section>
}

function DepartmentSettings({ announce }) {
  const [departments, setDepartments] = useState([])
  const [form, setForm] = useState({ name: '', code: '' })
  const [error, setError] = useState('')
  const load = () => api.get('/departments').then(({ data }) => setDepartments(data)).catch(() => setError('Could not load departments.'))
  useEffect(() => { load() }, [])
  const add = async event => {
    event.preventDefault(); setError('')
    try { await api.post('/departments', { name: form.name.trim(), code: form.code.trim().toUpperCase() }); setForm({ name: '', code: '' }); load(); announce('Department added.') }
    catch (err) { setError(err.response?.data?.detail || 'Could not add the department.') }
  }
  const remove = async department => {
    if (!window.confirm(`Delete ${department.name}?`)) return
    try { await api.delete(`/departments/${department.id}`); setDepartments(items => items.filter(item => item.id !== department.id)); announce('Department deleted.') }
    catch (err) { setError(err.response?.data?.detail || 'Could not delete the department.') }
  }
  return <section className="panel settings-panel department-settings"><div className="settings-title"><span className="settings-icon">D</span><div><h2>Departments</h2><p>Add or remove the departments used by your college.</p></div></div><form className="department-form" onSubmit={add}><label>Department name<input required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder="e.g. Mechanical Engineering" /></label><label>Code<input required value={form.code} onChange={event => setForm({ ...form, code: event.target.value.toUpperCase() })} placeholder="e.g. ME" /></label><button className="primary-button">Add department</button></form>{error && <div className="inline-error">{error}</div>}<div className="department-list">{departments.map(department => <div className="department-row" key={department.id}><div><strong>{department.name}</strong><small>{department.code}</small></div><button className="person-remove" type="button" onClick={() => remove(department)}>Delete</button></div>)}{!departments.length && !error && <p className="department-empty">No departments have been added.</p>}</div></section>
}

function AdminSettings({ settings, setSettings, announce, user }) {
  const [form, setForm] = useState(settings)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const save = async event => {
    event.preventDefault(); setSaving(true); setError('')
    try { const { data } = await api.put('/settings', { max_questions_per_set: Number(form.max_questions_per_set), exam_duration_minutes: Number(form.exam_duration_minutes), semesters_per_department: Number(form.semesters_per_department) }); setSettings(data); announce('System configuration saved.') }
    catch (err) { setError(err.response?.data?.detail || 'Could not save settings. Check that the API is running.') }
    finally { setSaving(false) }
  }
  return <section className="workspace-page"><div className="page-heading"><div><div className="eyebrow">ADMINISTRATION</div><h1>System config</h1><p>Set the exam defaults, question rules, and each batch’s current semester.</p></div></div><form className="system-config-form" onSubmit={save}><section className="panel settings-panel"><div className="settings-title"><span className="settings-icon">E</span><div><h2>Exam defaults</h2><p>Administrators can still change the duration for an individual exam.</p></div></div><label className="setting-row"><span><strong>Default exam duration</strong><small>Used as the starting duration when an admin creates an exam.</small></span><div className="duration-input"><input type="number" min="5" max="600" value={form.exam_duration_minutes} onChange={event => setForm({ ...form, exam_duration_minutes: event.target.value })} /><span>minutes</span></div></label></section><section className="panel settings-panel"><div className="settings-title"><span className="settings-icon">Q</span><div><h2>Professor question sets</h2><p>Professors manage separate sets for every subject they contribute to.</p></div></div><label className="setting-row"><span><strong>Questions in each set</strong><small>A set is complete, and can be given in exams, only when it has exactly this many questions. Can’t be changed while an exam is live.</small></span><input type="number" min="1" max="500" value={form.max_questions_per_set} onChange={event => setForm({ ...form, max_questions_per_set: event.target.value })} /></label><div className="settings-summary">Professors can create as many sets as needed, with <strong>{form.max_questions_per_set || 0} questions</strong> in each set. Raising this number makes existing sets incomplete until professors add the extra questions.</div></section><section className="panel settings-panel"><div className="settings-title"><span className="settings-icon">A</span><div><h2>Academic structure</h2><p>Configure how many semesters subjects can use in each department.</p></div></div><label className="setting-row"><span><strong>Semesters per department</strong><small>Increasing this later makes additional semester slots available.</small></span><input type="number" min="1" max="20" value={form.semesters_per_department} onChange={event => setForm({ ...form, semesters_per_department: event.target.value })} /></label><div className="settings-summary">Subject catalog supports semesters 1 through {form.semesters_per_department || 0}.</div></section>{error && <div className="inline-error">{error}</div>}<div className="settings-actions"><button className="primary-button" disabled={saving}>{saving ? 'Saving...' : 'Save system config'}</button></div></form><BatchSettings user={user} settings={settings} announce={announce} /></section>
}

function DepartmentsPage({ announce }) {
  return <section className="workspace-page"><div className="page-heading"><div><div className="eyebrow">ADMINISTRATION</div><h1>Departments</h1><p>Add or remove the departments used for students and subjects.</p></div></div><DepartmentSettings announce={announce} /></section>
}

function RoomsAdmin({ announce }) {
  const [rooms, setRooms] = useState([])
  const [form, setForm] = useState({ name: '', seats: 30 })
  const [error, setError] = useState('')
  const load = () => api.get('/rooms').then(({ data }) => setRooms(data)).catch(() => setError('Could not load rooms. Check that the API is running.'))
  useEffect(() => { load() }, [])
  const add = async event => {
    event.preventDefault(); setError('')
    try { await api.post('/rooms', { name: form.name.trim(), seats: Number(form.seats) }); setForm({ name: '', seats: 30 }); load(); announce('Room added.') }
    catch (err) { setError(err.response?.data?.detail || 'Could not add the room.') }
  }
  const remove = async room => {
    if (!window.confirm(`Delete ${room.name}?`)) return
    try { await api.delete(`/rooms/${room.id}`); setRooms(items => items.filter(item => item.id !== room.id)); announce('Room deleted.') }
    catch (err) { setError(err.response?.data?.detail || 'Could not delete the room.') }
  }
  const totalSeats = rooms.reduce((total, room) => total + room.seats, 0)
  return <section className="workspace-page"><div className="page-heading"><div><div className="eyebrow">ADMINISTRATION</div><h1>Rooms</h1><p>List exam rooms and their seating so exams can be scheduled by capacity.</p></div></div><section className="panel settings-panel department-settings"><div className="settings-title"><span className="settings-icon">R</span><div><h2>Exam rooms</h2><p>{rooms.length} rooms · {totalSeats} seats in total</p></div></div><form className="department-form" onSubmit={add}><label>Room name<input required value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder="e.g. Exam Hall C" /></label><label>Seats<input required type="number" min="1" value={form.seats} onChange={event => setForm({ ...form, seats: event.target.value })} /></label><button className="primary-button">Add room</button></form>{error && <div className="inline-error">{error}</div>}<div className="department-list">{rooms.map(room => <div className="department-row" key={room.id}><div><strong>{room.name}</strong><small>{room.seats} seats</small></div><button className="person-remove" type="button" onClick={() => remove(room)}>Delete</button></div>)}{!rooms.length && !error && <p className="department-empty">No rooms have been added.</p>}</div></section></section>
}

function App() {
  const [data, setData] = useState(emptyDashboard)
  const [dashboardError, setDashboardError] = useState('')
  const [dashboardVersion, setDashboardVersion] = useState(0)
  const [section, setSection] = useState('Overview')
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState('')
  const [modal, setModal] = useState(false)
  const [notice, setNotice] = useState('')
  const [theme, setTheme] = useState(() => localStorage.getItem('quizly_theme') || 'light')
  const [user] = useState(() => readSession()?.user || null)
  const [settings, setSettings] = useState({ max_questions_per_set: 25, exam_duration_minutes: 60, semesters_per_department: 8 })
  const role = user?.role
  useEffect(() => { localStorage.setItem('quizly_theme', theme) }, [theme])
  useEffect(() => {
    if (!role || role === 'student') return
    api.get('/dashboard').then(({ data: result }) => { setData(result); setDashboardError('') }).catch(() => setDashboardError('Could not load live data. Check that the API is running.'))
  }, [role, section, dashboardVersion])
  useEffect(() => {
    if (!role) return
    api.get('/settings').then(({ data: result }) => setSettings(result)).catch(() => {})
  }, [role])
  // If the same account signs in on another device, this one is signed out within SESSION_CHECK_MS (the 401 handler
  // in api.js returns it to the sign-in page with the reason).
  useEffect(() => {
    if (!role) return
    const check = () => { if (!document.hidden) api.get('/auth/me').catch(() => {}) }
    const timer = window.setInterval(check, SESSION_CHECK_MS)
    window.addEventListener('focus', check)
    return () => { window.clearInterval(timer); window.removeEventListener('focus', check) }
  }, [role])
  const exams = data.exams.filter(exam => (!statusFilter || exam.status === statusFilter) && `${exam.name} ${exam.code}`.toLowerCase().includes(query.toLowerCase())).slice(0, 6)
  const hasScores = data.performance.some(day => day.submissions)
  const noticeTimer = useRef(0)
  // Each toast restarts the timer, so an earlier toast's timer cannot hide a newer message.
  const announce = (message) => { window.clearTimeout(noticeTimer.current); setNotice(message); noticeTimer.current = window.setTimeout(() => setNotice(''), 3000) }
  const refreshDashboard = () => setDashboardVersion(value => value + 1)
  const today = new Date()
  const greeting = today.getHours() < 12 ? 'Good morning' : today.getHours() < 17 ? 'Good afternoon' : 'Good evening'
  // Sign out of Quizly, then out of Google too, so the next person on a shared computer can't reuse this account.
  // Google's sign-out runs in a small pop-up that Quizly closes again, so this tab goes straight back to sign-in.
  // The pop-up is opened right in the click (browsers block pop-ups opened later). If it is blocked anyway, the
  // whole tab goes through Google's sign-out instead; Google then shows a link back to Quizly.
  const logout = () => {
    const popup = window.open('https://accounts.google.com/Logout', 'quizly-google-signout', 'width=480,height=560')
    api.post('/auth/logout').catch(() => {}).finally(() => {
      clearSession()
      if (!popup) {
        window.location.href = `https://www.google.com/accounts/Logout?continue=${encodeURIComponent(`https://appengine.google.com/_ah/logout?continue=${window.location.origin}/`)}`
        return
      }
      window.setTimeout(() => { try { popup.close() } catch { /* already closed */ } window.location.reload() }, GOOGLE_SIGNOUT_MS)
    })
  }

  if (!user) return <SignIn />

  return <div className="app-shell" data-theme={theme}>
    <aside className="sidebar">
      <a className="brand" href="#overview"><span className="brand-mark"><span /></span><span>quizly<span className="brand-dot">.</span><small>ASSESSMENT PORTAL</small></span></a>
      <div className="nav-label">MENU</div>
      <nav>{(role === 'admin' ? adminMenu : role === 'professor' ? professorMenu : studentMenu).map(label => <button key={label} className={`nav-item ${section === label ? 'selected' : ''}`} onClick={() => setSection(label)}><span className="nav-icon">{icons[label] || (label === 'Question bank' ? '◉' : label === 'My exams' ? '▤' : '⚙')}</span>{label}{label === 'Exams' && role === 'admin' && <span className="nav-count">{data.exams.length}</span>}</button>)}</nav>
      <div className="sidebar-bottom"><button className="profile" onClick={logout} title="Sign out"><span className="profile-avatar">{initials(user.name)}</span><span><strong>{user.name}</strong><small>{role} · Sign out</small></span><b>↗</b></button></div>
    </aside>

    <main className="main-area">
      <header className="topbar"><div className="breadcrumbs">Workspace <span>/</span> <strong>{section}</strong></div><div className="top-actions"><button className="header-help" type="button" onClick={() => announce('Help center is coming soon.')} aria-label="Open help center" title="Help center">? <span>Help</span></button><button className="icon-button search-shortcut" onClick={() => document.querySelector('.search-input')?.focus()}>⌕ <span>Search</span><kbd>⌘ K</kbd></button><NotificationsMenu key={user.email} user={user} onNavigate={setSection} /><span className="top-divider"/><ProfileMenu user={user} theme={theme} setTheme={setTheme} onLogout={logout} /></div></header>
      <div className="content">{role === 'student' ? <StudentWorkspace user={user} /> : section === 'Exams' ? <ExamsPage role={role} user={user} settings={settings} announce={announce} onChanged={refreshDashboard} /> : section === 'Question bank' ? <ProfessorWorkspace settings={settings} announce={announce} user={user} /> : section === 'Questions' || section === 'View' ? role === 'admin' ? <AdminQuestionReview /> : <ProfessorReview settings={settings} /> : section === 'System config' ? <AdminSettings key={JSON.stringify(settings)} settings={settings} setSettings={setSettings} announce={announce} user={user} /> : section === 'Subjects' ? <SubjectAdmin /> : section === 'Students' ? <StudentAdmin announce={announce} /> : section === 'Professors' ? <ProfessorAdmin /> : section === 'Departments' ? <DepartmentsPage announce={announce} /> : section === 'Rooms' ? <RoomsAdmin announce={announce} /> : <>
        <div className="page-heading"><div><div className="eyebrow">{today.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).toUpperCase()} <span className="sun">☀</span></div><h1>{`${greeting}, ${user.name.split(/\s+/).find(word => !/\.$/.test(word)) || user.name}`}</h1><p>Here’s what’s happening across your campus today.</p></div>{role === 'admin' && <button className="primary-button" onClick={() => setModal(true)}><span>＋</span> Create exam</button>}</div>
        {dashboardError && <div className="inline-error">{dashboardError}</div>}
        <section className="stats-grid">{data.stats.map(stat => <article className="stat-card" key={stat.label}><div className="stat-top"><span>{stat.label}</span><span className={`stat-icon ${stat.color}`}>{stat.icon}</span></div><div className="stat-value">{stat.value}</div><div className="stat-delta muted">{stat.delta}</div></article>)}</section>
        <section className="dashboard-grid">
          <article className="panel exams-panel"><div className="panel-heading"><div><h2>Recent exams</h2><p>The latest assessments and how many students submitted</p></div><button className="text-button" onClick={() => setSection('Exams')}>View all exams <span>→</span></button></div>
            <div className="exam-toolbar"><div className="search-box"><span>⌕</span><input className="search-input" placeholder="Search exams..." value={query} onChange={e => setQuery(e.target.value)} /></div><select className="filter-button" aria-label="Filter exams by status" value={statusFilter} onChange={e => setStatusFilter(e.target.value)}><option value="">All statuses</option>{['Draft', 'Upcoming', 'Live', 'Closed'].map(status => <option key={status}>{status}</option>)}</select></div>
            <div className="exam-list">{exams.map(exam => <div className="exam-row" key={exam.id}><span className={`exam-symbol ${exam.color}`}>{exam.initials}</span><div className="exam-name"><strong>{exam.name}</strong><span>{exam.code}</span></div><div className="exam-meta"><span>◷ {exam.date_label}</span><small>{exam.duration}</small></div><div className="exam-students"><strong>{exam.submitted_count}</strong><span>submitted</span></div><span className={`status ${exam.status.toLowerCase()}`}><i />{exam.status}</span><button className="more-button" aria-label={`Manage ${exam.name}`} onClick={() => setSection('Exams')}>···</button></div>)}{exams.length === 0 && <div className="empty-state">{data.exams.length ? 'No exams match these filters.' : 'No exams yet.'}</div>}</div>
            <button className="mobile-view-all" onClick={() => setSection('Exams')}>View all exams →</button>
          </article>
          <article className="panel activity-panel"><div className="panel-heading"><div><h2>Recent activity</h2><p>Exams students started and submitted</p></div></div><div className="activity-list">{data.activity.map((item, index) => <div className="activity-item" key={`${item.title}-${item.time}-${index}`}><span className={`activity-avatar ${item.color}`}>{item.initials}</span><div className="activity-copy"><strong>{item.title}</strong><span>{item.detail}</span></div><time dateTime={item.time}>{timeAgo(item.time)}</time></div>)}{!data.activity.length && <p className="activity-empty">No exam activity yet.</p>}</div><button className="activity-link" onClick={() => setSection('Exams')}>See exam results <span>→</span></button></article>
        </section>
        <section className="bottom-grid"><article className="panel performance-panel"><div className="panel-heading"><div><h2>Performance overview</h2><p>Average score of submitted attempts, last 7 days</p></div></div><div className="chart"><div className="chart-y"><span>100%</span><span>75%</span><span>50%</span><span>25%</span><span>0%</span></div><div className="chart-body"><div className="grid-lines"><i/><i/><i/><i/><i/></div>{!hasScores && <div className="chart-empty">No exams submitted in the last 7 days</div>}<div className="chart-columns">{data.performance.map(day => <div className="chart-day" key={day.date}><div className="chart-bar-slot" style={{ '--bar-height': `${day.average ?? 0}%` }}>{day.submissions > 0 && <><i className="chart-bar" tabIndex={0} style={{ height: `${day.average}%` }} aria-label={`${day.day}: average ${day.average}% from ${day.submissions} submitted`} /><span className="chart-tooltip" role="tooltip">{day.average}% average · {day.submissions} submitted</span></>}</div><span>{day.day}</span></div>)}</div></div></div><div className="chart-legend"><span className="chart-caption">Hover or focus a bar to see the number of submissions.</span></div></article>
          <article className="panel quick-panel"><div className="panel-heading"><div><h2>Quick actions</h2><p>Shortcuts to get things done</p></div></div><div className="quick-actions">{role === 'admin' && <button onClick={() => setModal(true)}><span className="quick-icon quick-violet">＋</span><span><strong>Create an exam</strong><small>Set up a new assessment</small></span><b>→</b></button>}<button onClick={() => setSection(role === 'admin' ? 'Questions' : 'Question bank')}><span className="quick-icon quick-orange">◉</span><span><strong>{role === 'admin' ? 'Review questions' : 'Add questions'}</strong><small>{role === 'admin' ? 'Browse every question set' : 'Grow your question bank'}</small></span><b>→</b></button>{role === 'admin' && <button onClick={() => setSection('Students')}><span className="quick-icon quick-blue">♙</span><span><strong>Manage students</strong><small>View and organize students</small></span><b>→</b></button>}</div></article></section>
        <footer>© 2026 Quizly <span>·</span> Built for better learning <span className="footer-right">Need help? <a href="mailto:support@quizly.edu">Contact support</a></span></footer>
      </>}</div>
    </main>
    {notice && <div className="toast">✓ &nbsp;{notice}</div>}
    {modal && <ExamEditor exam={null} settings={settings} onClose={() => setModal(false)} onSaved={() => { setModal(false); announce('Exam created.'); refreshDashboard() }} />}
  </div>
}

export default App
