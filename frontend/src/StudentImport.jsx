import { useState } from 'react'
import { api, SECTIONS } from './api'

const COLUMNS = ['name', 'email', 'department', 'batch', 'section']

// Small CSV reader: quoted fields, escaped quotes, commas and newlines inside quotes, CRLF, and a UTF-8 BOM.
function parseCsv(text) {
  const rows = []
  let row = [], field = '', quoted = false, line = 1, rowLine = 1
  const source = text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
  const endField = () => { row.push(field); field = '' }
  const endRow = () => { endField(); rows.push({ line: rowLine, cells: row }); row = []; rowLine = line }
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (quoted) {
      if (char === '"' && source[i + 1] === '"') { field += '"'; i++ }
      else if (char === '"') quoted = false
      else { if (char === '\n') line++; field += char }
    } else if (char === '"') quoted = true
    else if (char === ',') endField()
    else if (char === '\n') { line++; endRow() }
    else if (char !== '\r') field += char
  }
  if (field || row.length) endRow()
  return rows.filter(item => item.cells.some(cell => cell.trim()))
}

function readStudents(text) {
  const [header, ...body] = parseCsv(text)
  if (!header) throw new Error('The file is empty.')
  const names = header.cells.map(cell => cell.trim().toLowerCase())
  const missing = COLUMNS.filter(column => !names.includes(column))
  if (missing.length) throw new Error(`Missing column${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Use the template’s header row.`)
  if (!body.length) throw new Error('The file has a header row but no students.')
  return body.map(item => ({ line: item.line, ...Object.fromEntries(COLUMNS.map(column => [column, (item.cells[names.indexOf(column)] || '').trim()])) }))
}

const downloadTemplate = () => {
  const blob = new Blob(['﻿' + COLUMNS.join(',') + '\r\n'], { type: 'text/csv;charset=utf-8' })
  const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: 'student-import-template.csv' })
  document.body.appendChild(link); link.click(); link.remove()
  URL.revokeObjectURL(link.href)
}

export function StudentImport({ departments, batches, onClose, onImported }) {
  const [file, setFile] = useState(null)
  const [students, setStudents] = useState([])
  const [problem, setProblem] = useState('')
  const [errors, setErrors] = useState([])
  const [importing, setImporting] = useState(false)
  const openBatches = batches.filter(batch => batch.current_semester != null)
  const firstSemester = openBatches.filter(batch => batch.current_semester === 1).sort((a, b) => b.joining_year - a.joining_year)[0]
  const choose = async event => {
    const chosen = event.target.files[0]
    setFile(chosen || null); setStudents([]); setProblem(''); setErrors([])
    if (!chosen) return
    try { setStudents(readStudents(await chosen.text())) }
    catch (err) { setProblem(err.message) }
  }
  const upload = async () => {
    setImporting(true); setProblem(''); setErrors([])
    try {
      const { data } = await api.post('/people/import', { rows: students.map(student => Object.fromEntries(COLUMNS.map(column => [column, student[column]]))) })
      onImported(data.added)
    } catch (err) {
      const detail = err.response?.data?.detail
      setProblem(detail?.message || (typeof detail === 'string' ? detail : 'Could not import the file. Check that the API is running.'))
      // The API numbers rows from line 2; map them back to the real line in the file (blank lines are skipped).
      setErrors((detail?.errors || []).map(item => ({ ...item, line: students[item.row - 2]?.line ?? item.row })))
      setImporting(false)
    }
  }
  return <section className="panel student-import">
    <div className="student-import-head"><div><h2>Bulk import students</h2><p>Fill the template with one student per row, then upload it. Every row is checked first; if any row has a problem, nothing is added.</p></div><button type="button" className="cancel-button" onClick={onClose}>Close</button></div>
    <ol className="import-steps">
      <li><strong>Download the template</strong><span>Columns: {COLUMNS.join(', ')}.</span><button type="button" className="outline-button" onClick={downloadTemplate}>Download CSV template</button></li>
      <li><strong>Fill one student per row</strong>
        <dl className="import-values">
          <dt>email</dt><dd>The student’s <strong>Google account email</strong> (Gmail or college), exactly as it appears in their Google account. They sign in with Google using this email.</dd>
          <dt>department</dt><dd>Name or code: {departments.map(item => item.code).join(', ') || 'add departments first'}</dd>
          <dt>batch</dt><dd>Joining year: {openBatches.map(batch => `${batch.joining_year} (Sem ${batch.current_semester})`).join(', ') || 'add a batch first'}. <strong>Leave empty for Semester 1</strong>{firstSemester ? ` (batch ${firstSemester.label})` : ' (no batch is in Semester 1 yet)'}.</dd>
          <dt>section</dt><dd>{SECTIONS.join(', ')}</dd>
        </dl>
      </li>
      <li><strong>Upload the CSV</strong><label className="import-file"><span className="visually-hidden">CSV file</span><input type="file" accept=".csv,text/csv" onChange={choose} /></label></li>
    </ol>
    {students.length > 0 && <div className="import-preview">
      <p><strong>{students.length} student{students.length === 1 ? '' : 's'}</strong> found in {file?.name}.{students.length > 5 ? ' First 5 shown.' : ''}</p>
      <div className="results-scroll"><table className="results-table"><thead><tr><th>Line</th>{COLUMNS.map(column => <th key={column}>{column}</th>)}</tr></thead><tbody>{students.slice(0, 5).map(student => <tr key={student.line}><td className="numeric">{student.line}</td>{COLUMNS.map(column => <td key={column}>{student[column] || <span className="import-empty">empty</span>}</td>)}</tr>)}</tbody></table></div>
    </div>}
    {problem && <div className="inline-error" role="alert">{problem}</div>}
    {errors.length > 0 && <ul className="import-errors">{errors.map(item => <li key={item.row}><strong>Line {item.line}</strong>{item.message}</li>)}</ul>}
    <div className="student-import-actions"><button type="button" className="primary-button" disabled={!students.length || importing} onClick={upload}>{importing ? 'Importing…' : `Import ${students.length || ''} student${students.length === 1 ? '' : 's'}`}</button></div>
  </section>
}
