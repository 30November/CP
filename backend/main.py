"""Quizly starter API with a small SQLite database (Python standard library)."""
from contextlib import asynccontextmanager
from contextvars import ContextVar
from datetime import datetime, timedelta, timezone
import csv
import hashlib
import io
import json
import os
import re
import secrets
import sqlite3
import random
import threading
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

DB_PATH = Path(os.environ.get("QUIZLY_DB") or Path(__file__).with_name("quizly.db"))


# SQLite allows one writer at a time. A request that finds the database busy sleeps and retries, so with
# hundreds of requests writing at once an unlucky one can keep missing its turn for seconds. Queuing writes
# inside this process first means at most one writer per worker process competes for the database.
_write_queue = threading.RLock()
_WRITE_STATEMENTS = ("INSERT", "UPDATE", "DELETE", "REPLAC")


class Connection(sqlite3.Connection):
    """Queues writes behind the process-wide write lock until the transaction ends, and closes itself when
    its `with` block ends (sqlite3's own connection only commits or rolls back)."""

    _holds_write_lock = False

    def _before(self, sql):
        if not self._holds_write_lock and sql.lstrip()[:6].upper() in _WRITE_STATEMENTS:
            _write_queue.acquire()
            self._holds_write_lock = True

    def execute(self, sql, *args):
        self._before(sql)
        return super().execute(sql, *args)

    def executemany(self, sql, *args):
        self._before(sql)
        return super().executemany(sql, *args)

    def __exit__(self, *exc):
        try:
            return super().__exit__(*exc)
        finally:
            self.close()
            if self._holds_write_lock:
                self._holds_write_lock = False
                _write_queue.release()


# How long a request waits for another request's write to finish before giving up. Writes take
# about a millisecond, so this only matters under a burst (e.g. hundreds of students pressing Start together).
BUSY_TIMEOUT_SECONDS = 30


def connect():
    db = sqlite3.connect(DB_PATH, timeout=BUSY_TIMEOUT_SECONDS, factory=Connection)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA foreign_keys = ON")
    # With WAL (set once in init_db) NORMAL stays crash-safe for the app and skips a disk flush per write.
    db.execute("PRAGMA synchronous = NORMAL")
    return db


def academic_term(today=None):
    """Return (start year of the academic year, whether it is the odd-semester term). Terms start in July and January."""
    today = today or datetime.now().date()
    return (today.year, True) if today.month >= 7 else (today.year - 1, False)


def batch_label(joining_year):
    return f"{joining_year}-{(joining_year + 1) % 100:02d}"


def migrate_years_to_batches(db):
    """One-time upgrade: students had a study year (1st, 2nd...). Group them into batches by joining year,
    where the batch carries the current semester (sem 1, 3, 5, 7 in the odd term)."""
    start_year, odd_term = academic_term()
    limit = db.execute("SELECT semesters_per_department FROM settings WHERE id=1").fetchone()[0]

    def semester_for(study_year):
        semester = 2 * study_year - 1 if odd_term else 2 * study_year
        return semester if semester <= limit else None

    for study_year in range(1, 5):
        db.execute("INSERT OR IGNORE INTO batches(joining_year,current_semester) VALUES(?,?)", (start_year - study_year + 1, semester_for(study_year)))
    for student in db.execute("SELECT id,year FROM people WHERE role='student' AND batch_year IS NULL AND year IS NOT NULL").fetchall():
        joining_year = start_year - student["year"] + 1
        db.execute("INSERT OR IGNORE INTO batches(joining_year,current_semester) VALUES(?,?)", (joining_year, semester_for(student["year"])))
        db.execute("UPDATE people SET batch_year=?, year=NULL WHERE id=?", (joining_year, student["id"]))


ATTEMPT_COLUMNS = """
  id INTEGER PRIMARY KEY AUTOINCREMENT, exam_id INTEGER NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  professor_id INTEGER REFERENCES people(id) ON DELETE SET NULL, set_number INTEGER NOT NULL,
  started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, answers TEXT NOT NULL DEFAULT '{}',
  submitted_at TEXT, score INTEGER, total INTEGER, violations INTEGER NOT NULL DEFAULT 0, submit_reason TEXT,
  progress TEXT NOT NULL DEFAULT '{}', violation_kinds TEXT NOT NULL DEFAULT '[]', set_author TEXT, UNIQUE(exam_id, student_id)
"""


def rebuild_attempts_table():
    """Older databases created exam_attempts with professor_id NOT NULL and no ON DELETE rule, which makes any
    professor whose set was ever taken impossible to delete. SQLite can't alter a constraint, so rebuild the table."""
    db = sqlite3.connect(DB_PATH)
    try:
        professor = next(row for row in db.execute("PRAGMA table_info(exam_attempts)") if row[1] == "professor_id")
        rule = next((fk[6] for fk in db.execute("PRAGMA foreign_key_list(exam_attempts)") if fk[3] == "professor_id"), None)
        if not professor[3] and rule == "SET NULL":
            return
        columns = ",".join(row[1] for row in db.execute("PRAGMA table_info(exam_attempts)"))
        # Foreign keys must be off while the table is swapped; they can't be toggled inside a transaction.
        db.executescript(f"""PRAGMA foreign_keys=OFF; BEGIN;
          CREATE TABLE exam_attempts_rebuilt ({ATTEMPT_COLUMNS});
          INSERT INTO exam_attempts_rebuilt({columns}) SELECT {columns} FROM exam_attempts;
          DROP TABLE exam_attempts; ALTER TABLE exam_attempts_rebuilt RENAME TO exam_attempts;
          COMMIT; PRAGMA foreign_keys=ON;""")
    finally:
        db.close()


def init_db():
    with connect() as db:
        # WAL lets readers keep working while one request writes, instead of the whole file being locked.
        # The setting is stored in the database file, so it only needs to be set once.
        db.execute("PRAGMA journal_mode = WAL")
        db.executescript("""
        CREATE TABLE IF NOT EXISTS people (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE,
          role TEXT NOT NULL CHECK(role IN ('admin','professor','student')),
          department TEXT NOT NULL DEFAULT '', year INTEGER, section TEXT NOT NULL DEFAULT '',
          department_id INTEGER REFERENCES departments(id) ON DELETE RESTRICT,
          batch_year INTEGER REFERENCES batches(joining_year) ON DELETE RESTRICT
        );
        CREATE TABLE IF NOT EXISTS batches (
          joining_year INTEGER PRIMARY KEY CHECK(joining_year BETWEEN 2000 AND 2100),
          current_semester INTEGER CHECK(current_semester IS NULL OR current_semester >= 1)
        );
        CREATE TABLE IF NOT EXISTS batch_promotions (
          id INTEGER PRIMARY KEY AUTOINCREMENT, joining_year INTEGER NOT NULL REFERENCES batches(joining_year) ON DELETE CASCADE,
          from_semester INTEGER NOT NULL, to_semester INTEGER, promoted_by TEXT NOT NULL,
          promoted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS departments (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, code TEXT NOT NULL UNIQUE
        );
        CREATE TABLE IF NOT EXISTS rooms (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, seats INTEGER NOT NULL CHECK(seats > 0)
        );
        CREATE TABLE IF NOT EXISTS exams (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT NOT NULL,
          date_label TEXT NOT NULL, duration_minutes INTEGER NOT NULL, student_count INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'Draft', subject_id INTEGER REFERENCES subjects(id) ON DELETE SET NULL
        );
        CREATE TABLE IF NOT EXISTS settings (
          id INTEGER PRIMARY KEY CHECK(id = 1), max_questions_per_set INTEGER NOT NULL DEFAULT 25,
          exam_duration_minutes INTEGER NOT NULL DEFAULT 60,
          semesters_per_department INTEGER NOT NULL DEFAULT 8
        );
        CREATE TABLE IF NOT EXISTS subjects (
          id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, code TEXT NOT NULL UNIQUE, department TEXT NOT NULL,
          semester_number INTEGER NOT NULL DEFAULT 1,
          UNIQUE(name, department)
        );
        CREATE TABLE IF NOT EXISTS subject_professors (
          subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
          professor_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
          PRIMARY KEY(subject_id,professor_id)
        );
        CREATE TABLE IF NOT EXISTS questions (
          id INTEGER PRIMARY KEY AUTOINCREMENT, subject_id INTEGER NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
          professor_id INTEGER REFERENCES people(id) ON DELETE CASCADE,
          set_number INTEGER NOT NULL, prompt TEXT NOT NULL, option_a TEXT NOT NULL, option_b TEXT NOT NULL,
          option_c TEXT NOT NULL, option_d TEXT NOT NULL, correct_option TEXT NOT NULL CHECK(correct_option IN ('A','B','C','D'))
        );
        """)
        db.execute(f"CREATE TABLE IF NOT EXISTS exam_attempts ({ATTEMPT_COLUMNS})")
        # Sign-in sessions: only a hash of each token is stored, so a copy of the database can't be used to sign in.
        db.execute("""CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY, person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at TEXT NOT NULL)""")
        # One sign-in per account: a newer sign-in ends the older session (kept until it expires, so that browser
        # can be told why it was signed out).
        if "ended_reason" not in {row[1] for row in db.execute("PRAGMA table_info(sessions)")}:
            db.execute("ALTER TABLE sessions ADD COLUMN ended_reason TEXT")
        attempt_columns = {row[1] for row in db.execute("PRAGMA table_info(exam_attempts)")}
        for column, definition in [("answers", "TEXT NOT NULL DEFAULT '{}'"), ("submitted_at", "TEXT"), ("score", "INTEGER"), ("total", "INTEGER"), ("violations", "INTEGER NOT NULL DEFAULT 0"), ("submit_reason", "TEXT"), ("progress", "TEXT NOT NULL DEFAULT '{}'"), ("violation_kinds", "TEXT NOT NULL DEFAULT '[]'"), ("set_author", "TEXT")]:
            if column not in attempt_columns:
                db.execute(f"ALTER TABLE exam_attempts ADD COLUMN {column} {definition}")
        db.execute("PRAGMA foreign_keys = ON")
        people_columns = {row[1] for row in db.execute("PRAGMA table_info(people)")}
        if "department" not in people_columns:
            db.execute("ALTER TABLE people ADD COLUMN department TEXT NOT NULL DEFAULT ''")
        if "department_id" not in people_columns:
            db.execute("ALTER TABLE people ADD COLUMN department_id INTEGER REFERENCES departments(id) ON DELETE RESTRICT")
        if "batch_year" not in people_columns:
            db.execute("ALTER TABLE people ADD COLUMN batch_year INTEGER REFERENCES batches(joining_year) ON DELETE RESTRICT")
        columns = {row[1] for row in db.execute("PRAGMA table_info(settings)")}
        if "exam_duration_minutes" not in columns:
            db.execute("ALTER TABLE settings ADD COLUMN exam_duration_minutes INTEGER NOT NULL DEFAULT 60")
        if "semesters_per_department" not in columns:
            db.execute("ALTER TABLE settings ADD COLUMN semesters_per_department INTEGER NOT NULL DEFAULT 8")
        if "college_domain" not in columns:
            db.execute("ALTER TABLE settings ADD COLUMN college_domain TEXT NOT NULL DEFAULT ''")
        if "google_client_id" not in columns:
            db.execute("ALTER TABLE settings ADD COLUMN google_client_id TEXT NOT NULL DEFAULT ''")
        exam_columns = {row[1] for row in db.execute("PRAGMA table_info(exams)")}
        if "subject_id" not in exam_columns:
            db.execute("ALTER TABLE exams ADD COLUMN subject_id INTEGER REFERENCES subjects(id) ON DELETE SET NULL")
        db.execute("INSERT OR IGNORE INTO settings(id,max_questions_per_set) VALUES(1,25)")
        subject_columns = {row[1] for row in db.execute("PRAGMA table_info(subjects)")}
        if "code" not in subject_columns:
            db.execute("ALTER TABLE subjects ADD COLUMN code TEXT NOT NULL DEFAULT ''")
            db.execute("UPDATE subjects SET code='LEGACY-' || id WHERE code=''")
        if "semester_number" not in subject_columns:
            db.execute("ALTER TABLE subjects ADD COLUMN semester_number INTEGER NOT NULL DEFAULT 1")
        db.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_subjects_code ON subjects(code)")
        db.execute("UPDATE exams SET subject_id=(SELECT id FROM subjects WHERE subjects.code=trim(substr(exams.code,1,instr(exams.code || ' ',' ')-1)) LIMIT 1) WHERE subject_id IS NULL")
        question_columns = {row[1] for row in db.execute("PRAGMA table_info(questions)")}
        if "professor_id" not in question_columns:
            db.execute("ALTER TABLE questions ADD COLUMN professor_id INTEGER REFERENCES people(id) ON DELETE CASCADE")
        if db.execute("SELECT count(*) FROM departments").fetchone()[0] == 0:
            db.executemany("INSERT INTO departments(name,code) VALUES(?,?)", [("Computer Science", "CS"), ("Electronics", "EC"), ("Applied Sciences", "AS")])
        if db.execute("SELECT count(*) FROM rooms").fetchone()[0] == 0:
            db.executemany("INSERT INTO rooms(name,seats) VALUES(?,?)", [("Exam Hall A", 120), ("Exam Hall B", 80), ("Lab 204", 36)])
        if db.execute("SELECT count(*) FROM people").fetchone()[0] == 0:
            db.execute("INSERT INTO people(name,email,role) VALUES(?,?,?)", ("Alex Morgan", "abc@g.com", "admin"))
        if db.execute("SELECT count(*) FROM people WHERE role='professor'").fetchone()[0] == 0:
            db.executemany("INSERT OR IGNORE INTO people(name,email,role,department) VALUES(?,?,?,?)", [
              ("Dr. Maya Shah", "lmn@g.com", "professor", ""),
              ("Prof. Arjun Rao", "pqr@gmail.com", "professor", "")])
        # Professors contribute to subjects independently and are not tied to one department.
        db.execute("UPDATE people SET department='' WHERE role='professor'")
        if db.execute("SELECT count(*) FROM people WHERE role='student'").fetchone()[0] == 0:
            db.executemany("INSERT OR IGNORE INTO people(name,email,role,department,year,section) VALUES(?,?,?,?,?,?)", [
              ("Ananya Kapoor", "xyz@g.com", "student", "Computer Science", 2, "I"),
              ("Siddharth Patel", "stu1@gmail.com", "student", "Computer Science", 3, "II"),
              ("Riya Nair", "stu2@g.com", "student", "Electronics", 1, "I"),
              ("Kabir Mehta", "stu3@gmail.com", "student", "Applied Sciences", 2, "I")])
        db.execute("UPDATE people SET department_id=(SELECT id FROM departments d WHERE lower(d.name)=lower(people.department) LIMIT 1) WHERE role='student' AND department_id IS NULL AND trim(department)<>''")
        db.execute("UPDATE people SET department='' WHERE role='student' AND department_id IS NOT NULL")
        if db.execute("PRAGMA user_version").fetchone()[0] < 2:
            migrate_years_to_batches(db)
            db.execute("PRAGMA user_version = 2")
        if db.execute("SELECT count(*) FROM exams").fetchone()[0] == 0:
            db.executemany("INSERT INTO exams(name,code,date_label,duration_minutes,student_count,status) VALUES(?,?,?,?,?,?)", [
              ("Data Structures & Algorithms", "CS301 · Computer Science", "Today, 10:30 AM", 90, 128, "Draft"),
              ("Database Management Systems", "CS302 · Computer Science", "Today, 2:00 PM", 60, 96, "Draft"),
              ("Engineering Mathematics III", "MA301 · Applied Sciences", "Tomorrow, 9:00 AM", 120, 214, "Draft"),
              ("Digital Electronics", "EC303 · Electronics", "Oct 24, 11:00 AM", 90, 84, "Draft")])
        # Students can only open exams that are linked to a subject.
        db.execute("UPDATE exams SET status='Draft' WHERE subject_id IS NULL AND status<>'Draft'")
    rebuild_attempts_table()
    with connect() as db:
        # Indexes for the lookups every exam request makes; created after the attempts table rebuild above.
        db.executescript("""
        CREATE INDEX IF NOT EXISTS idx_people_email_lower ON people(lower(email));
        CREATE INDEX IF NOT EXISTS idx_attempts_student ON exam_attempts(student_id);
        CREATE INDEX IF NOT EXISTS idx_attempts_open ON exam_attempts(started_at) WHERE submitted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_questions_set ON questions(subject_id, professor_id, set_number);
        """)
    ensure_config_admins()


@asynccontextmanager
async def lifespan(_app):
    # serve.py prepares the database once before starting several workers, so they don't all migrate at once.
    if os.environ.get("QUIZLY_DB_READY") != "1":
        init_db()
    yield


# ---------- who is calling ----------
# The person signed in for the current HTTP request. Tests call the functions below directly and leave it empty.
_signed_in: ContextVar[dict | None] = ContextVar("signed_in", default=None)
SESSION_HOURS = 12


def hash_token(token):
    return hashlib.sha256(token.encode()).hexdigest()


SIGNED_IN_ELSEWHERE = "You were signed out because your account signed in on another device."
ACTIVE_SESSION = "s.ended_reason IS NULL AND s.expires_at > CURRENT_TIMESTAMP"


def session_person(token):
    """The person a sign-in token belongs to (with ended_reason set if a newer sign-in replaced it), or None if the
    token is unknown or expired."""
    if not token:
        return None
    with connect() as db:
        row = db.execute("""SELECT p.id, p.email, p.role, s.ended_reason FROM sessions s JOIN people p ON p.id=s.person_id
          WHERE s.token_hash=? AND s.expires_at > CURRENT_TIMESTAMP""", (hash_token(token),)).fetchone()
    return dict(row) if row else None


def bearer_token(request: Request):
    header = request.headers.get("authorization", "")
    return header[7:].strip() if header[:7].lower() == "bearer " else ""


async def authorize(request: Request):
    """Every API route needs a valid sign-in token and a role listed for it in ROUTE_ROLES.
    A route missing from ROUTE_ROLES is refused, so a new endpoint is closed until someone decides who may use it."""
    path = getattr(request.scope.get("route"), "path", request.url.path)
    key = (request.method, path)
    if key in PUBLIC_ROUTES or not path.startswith("/api"):
        return
    person = await run_in_threadpool(session_person, bearer_token(request))
    if not person:
        raise HTTPException(401, "Please sign in again.")
    if person.pop("ended_reason"):
        raise HTTPException(401, SIGNED_IN_ELSEWHERE)
    if person["role"] not in ROUTE_ROLES.get(key, ()):
        raise HTTPException(403, "Your account doesn't have access to this.")
    # Set here, in the request's own context, so the endpoint (run in a worker thread with a copy of it) sees it.
    _signed_in.set(person)


def signed_in():
    return _signed_in.get()


def acting_email(email):
    """In a real request a student or professor always acts as themselves, whatever email the request names."""
    person = _signed_in.get()
    if person and person["role"] in ("student", "professor"):
        return person["email"]
    return email


app = FastAPI(title="Quizly API", version="0.2.0", lifespan=lifespan, dependencies=[Depends(authorize)])
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173","https://cpfrontend-two.vercel.app"],
    allow_origin_regex=r"http://(?:localhost|127\.0\.0\.1|10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}):5173",
    allow_methods=["*"],
    allow_headers=["*"],
)


class PersonIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    email: str
    role: str
    department: str = ""
    department_id: int | None = None
    batch_year: int | None = None
    section: str = ""


class BatchIn(BaseModel):
    joining_year: int = Field(ge=2000, le=2100)
    current_semester: int = Field(default=1, ge=1)


class PromoteIn(BaseModel):
    confirm_email: str = Field(min_length=3, max_length=254)
    from_semester: int  # guards against a double click, or two admins promoting the same batch twice


class DemoLoginIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)


class DepartmentIn(BaseModel):
    name: str
    code: str


class RoomIn(BaseModel):
    name: str
    seats: int = Field(gt=0)


# A subject in "All departments" and/or semester 0 ("All semesters") is open to every matching student.
ALL_DEPARTMENTS = "All departments"
ALL_SEMESTERS = 0
EXAM_STATUSES = ("Draft", "Upcoming", "Live", "Closed")
VIOLATION_LIMIT = 3  # tab switches / leaving full screen before an attempt is submitted automatically
SUBMIT_GRACE_SECONDS = 60  # allows for network delay when the timer runs out


class ExamIn(BaseModel):
    name: str = Field(min_length=1, max_length=160)
    code: str = ""
    date_label: str = "Unscheduled"
    duration_minutes: int = Field(default=60, ge=1, le=600)
    student_count: int = Field(default=0, ge=0)
    status: str = "Draft"
    subject_id: int | None = None


class AnswersIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    answers: dict[str, str] = {}
    marked: list[str] = []  # question ids marked for review (palette state only; marks never change grading)
    visited: list[str] = []


class SubmitIn(AnswersIn):
    reason: str = "student"


class ViolationIn(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    kind: str = Field(default="tab-switch", max_length=40)


class SettingsIn(BaseModel):
    max_questions_per_set: int = Field(ge=1, le=500)
    exam_duration_minutes: int = Field(default=60, ge=5, le=600)
    semesters_per_department: int = Field(default=8, ge=1, le=20)


class SubjectIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    code: str = Field(min_length=1, max_length=30)
    department: str = Field(min_length=1, max_length=120)
    semester_number: int = Field(ge=0)  # 0 = all semesters


class QuestionIn(BaseModel):
    professor_email: str
    set_number: int = Field(ge=1)
    prompt: str = Field(min_length=1, max_length=2000)
    option_a: str = Field(min_length=1, max_length=500)
    option_b: str = Field(min_length=1, max_length=500)
    option_c: str = Field(min_length=1, max_length=500)
    option_d: str = Field(min_length=1, max_length=500)
    correct_option: str


class QuestionCsvImportIn(BaseModel):
    professor_email: str
    set_number: int = Field(ge=1)
    csv_text: str = Field(min_length=1, max_length=5_000_000)


PERSON_SELECT = """SELECT p.id,p.name,p.email,p.role,coalesce(d.name,'') department,p.department_id,p.batch_year,b.current_semester,p.section
  FROM people p LEFT JOIN departments d ON d.id=p.department_id LEFT JOIN batches b ON b.joining_year=p.batch_year"""


def rows(table):
    with connect() as db:
        return [dict(row) for row in db.execute(f"SELECT * FROM {table} ORDER BY id DESC")]


def professor_for_questions(db, email):
    """Return the professor who owns these questions; subject contributions need no assignment."""
    email = acting_email(email)
    professor = db.execute("SELECT id FROM people WHERE lower(email)=lower(?) AND role='professor'", (email.strip(),)).fetchone()
    if not professor:
        raise HTTPException(403, "This profile is not a professor")
    return professor


@app.get("/api/health")
def health():
    return {"status": "ok", "service": "Quizly API"}


def profile_by_email(email):
    """A person's profile (name, role, department, batch, semester, section) looked up by email."""
    with connect() as db:
        person = db.execute(f"{PERSON_SELECT} WHERE lower(p.email)=lower(?)", (email.strip(),)).fetchone()
    if not person:
        raise HTTPException(404, "No profile found for that email")
    return dict(person)


# ---------- sign-in ----------
# Everyone (admin, professor, student) signs in with Google. The Google account's email is looked up in people,
# and the role stored there decides the workspace; only people the admin added can enter. No passwords.
# CONFIG_PATH = Path(os.environ.get("QUIZLY_SETTINGS_FILE") or Path(__file__).with_name("settings.env"))


class GoogleSignInIn(BaseModel):
    credential: str = Field(min_length=10, max_length=8000)
    # True after the person confirmed "sign out the other device and continue here".
    replace_session: bool = False


def read_config():
    """GOOGLE_CLIENT_ID and ADMIN_EMAILS from backend/settings.env (KEY=VALUE lines, # comments). The environment
    variables QUIZLY_GOOGLE_CLIENT_ID and QUIZLY_ADMIN_EMAILS override the file. Read on every use, so edits apply
    without a restart."""
    values = {}
    # try:
    #     for line in CONFIG_PATH.read_text(encoding="utf-8-sig").splitlines():
    #         key, sep, value = line.partition("=")
    #         if sep and not key.strip().startswith("#"):
    #             values[key.strip().upper()] = value.strip().strip('"').strip("'")
    # except FileNotFoundError:
    #     pass
    # client_id = os.environ.get("QUIZLY_GOOGLE_CLIENT_ID", values.get("GOOGLE_CLIENT_ID", "")).strip()
    # admins = os.environ.get("QUIZLY_ADMIN_EMAILS", values.get("ADMIN_EMAILS", ""))
    return {"google_client_id": "1030641731255-dp58gqq3a5n75ig5vhhlnqodf4dc25ej.apps.googleusercontent.com", "admin_emails": ["backenddeveloperformyprojectus@gmail.com"]}
    # return {"google_client_id": client_id, "admin_emails": [email.lower() for email in re.split(r"[,;\s]+", admins) if email]}


def ensure_config_admins():
    """Make sure every ADMIN_EMAILS address exists as an admin, so the first admin can sign in with Google.
    An address that already belongs to a professor or student is left alone (a warning is printed)."""
    for email in read_config()["admin_emails"]:
        if not EMAIL_PATTERN.match(email):
            print(f"Quizly: ignoring ADMIN_EMAILS entry '{email}' (not an email address)")
            continue
        with connect() as db:
            person = db.execute("SELECT role FROM people WHERE lower(email)=?", (email,)).fetchone()
            if not person:
                db.execute("INSERT INTO people(name,email,role) VALUES('Administrator',?,'admin')", (email,))
            elif person["role"] != "admin":
                print(f"Quizly: {email} in ADMIN_EMAILS is already a {person['role']}; its role was not changed")


def create_session(db, person_id):
    db.execute("DELETE FROM sessions WHERE expires_at <= CURRENT_TIMESTAMP")
    token = secrets.token_urlsafe(32)
    db.execute("INSERT INTO sessions(token_hash, person_id, expires_at) VALUES(?,?,datetime('now', ?))", (hash_token(token), person_id, f"+{SESSION_HOURS} hours"))
    return token


def signed_in_response(db, person_id):
    token = create_session(db, person_id)
    return {"token": token, "user": dict(db.execute(f"{PERSON_SELECT} WHERE p.id=?", (person_id,)).fetchone())}


def verify_google_token(credential, client_id):
    """Check Google's signature, the audience (our client ID), the issuer and the expiry of a Google ID token."""
    from google.auth.transport import requests as google_requests
    from google.oauth2 import id_token
    try:
        return id_token.verify_oauth2_token(credential, google_requests.Request(), client_id)
    except ValueError as exc:
        raise HTTPException(401, "Google sign-in could not be verified. Please try again.") from exc


def google_identity(credential):
    """Verify a Google sign-in and return the account's email (any Google account; people decides who may enter)."""
    client_id = read_config()["google_client_id"]
    if not client_id:
        raise HTTPException(409, "Google sign-in is not set up yet. Put the Google client ID in backend/settings.env (GOOGLE_CLIENT_ID=...).")
    claims = verify_google_token(credential, client_id)
    email = str(claims.get("email", "")).strip().lower()
    if not email or not claims.get("email_verified"):
        raise HTTPException(403, "This Google account's email address is not verified.")
    return email


@app.get("/api/auth/config")
def auth_config():
    client_id = read_config()["google_client_id"]
    return {"google_client_id": client_id, "google_ready": bool(client_id)}


@app.post("/api/auth/google")
def google_sign_in(payload: GoogleSignInIn):
    """Sign in with Google. The email must belong to someone the admin added; their stored role opens their workspace."""
    email = google_identity(payload.credential)
    ensure_config_admins()
    with connect() as db:
        person = db.execute("SELECT id FROM people WHERE lower(email)=?", (email,)).fetchone()
        if not person:
            raise HTTPException(403, f"{email} is not registered in Quizly. Ask the admin to add you.")
        # Only one sign-in per account: if another browser is still signed in, ask first, then end that session.
        active = db.execute(f"SELECT max(s.created_at) since FROM sessions s WHERE s.person_id=? AND {ACTIVE_SESSION}", (person["id"],)).fetchone()
        if active["since"] and not payload.replace_session:
            raise HTTPException(409, {"code": "session_active", "since": active["since"].replace(" ", "T") + "Z",
                                      "message": f"{email} is already signed in on another device or browser."})
        db.execute("UPDATE sessions SET ended_reason='signed-in-elsewhere' WHERE person_id=? AND ended_reason IS NULL", (person["id"],))
        return signed_in_response(db, person["id"])


@app.get("/api/auth/me")
def who_am_i():
    person = signed_in()
    return profile_by_email(person["email"]) if person else None


@app.post("/api/auth/logout", status_code=204)
def logout(request: Request):
    with connect() as db:
        db.execute("DELETE FROM sessions WHERE token_hash=?", (hash_token(bearer_token(request)),))


@app.get("/api/settings")
def get_settings():
    with connect() as db:
        return dict(db.execute("SELECT max_questions_per_set, exam_duration_minutes, semesters_per_department FROM settings WHERE id=1").fetchone())


@app.put("/api/settings")
def update_settings(settings: SettingsIn):
    with connect() as db:
        highest_semester = db.execute("SELECT coalesce(max(semester_number),0) FROM subjects").fetchone()[0]
        if settings.semesters_per_department < highest_semester:
            raise HTTPException(409, f"Cannot set fewer than {highest_semester} semesters while subjects use that semester")
        highest_batch = db.execute("SELECT coalesce(max(current_semester),0) FROM batches").fetchone()[0]
        if settings.semesters_per_department < highest_batch:
            raise HTTPException(409, f"Cannot set fewer than {highest_batch} semesters while a batch is in semester {highest_batch}")
        current = db.execute("SELECT max_questions_per_set FROM settings WHERE id=1").fetchone()[0]
        if settings.max_questions_per_set != current:
            # Changing the set size changes which sets are complete, so it must not happen mid-exam.
            if db.execute("SELECT 1 FROM exams WHERE status='Live'").fetchone():
                raise HTTPException(409, "Cannot change the questions per set while an exam is live")
            largest = db.execute("SELECT coalesce(max(n),0) FROM (SELECT count(*) n FROM questions GROUP BY subject_id,professor_id,set_number)").fetchone()[0]
            if settings.max_questions_per_set < largest:
                raise HTTPException(409, f"Cannot set fewer than {largest} questions per set while a set already has {largest} questions")
        db.execute("UPDATE settings SET max_questions_per_set=?, exam_duration_minutes=?, semesters_per_department=? WHERE id=1", (settings.max_questions_per_set, settings.exam_duration_minutes, settings.semesters_per_department))
    return settings.model_dump()


@app.get("/api/subjects")
def list_subjects(professor_email: str | None = None):
    query = "SELECT s.*, (SELECT count(*) FROM questions q WHERE q.subject_id=s.id) question_count FROM subjects s"
    params: tuple = ()
    person = signed_in()
    professor_email = None if person and person["role"] == "professor" else acting_email(professor_email)
    if professor_email:
        query += " WHERE EXISTS (SELECT 1 FROM questions q JOIN people p ON p.id=q.professor_id WHERE q.subject_id=s.id AND lower(p.email)=lower(?))"
        params = (professor_email.strip(),)
    query += " ORDER BY s.department,s.name"
    with connect() as db:
        return [dict(row) for row in db.execute(query, params)]


@app.post("/api/subjects", status_code=201)
def add_subject(subject: SubjectIn):
    try:
        with connect() as db:
            semester_limit = db.execute("SELECT semesters_per_department FROM settings WHERE id=1").fetchone()[0]
            if subject.semester_number > semester_limit:
                raise HTTPException(422, f"Semester must be between 1 and {semester_limit}")
            cur = db.execute("INSERT INTO subjects(name,code,department,semester_number) VALUES(?,?,?,?)", (subject.name.strip(), subject.code.strip().upper(), subject.department.strip(), subject.semester_number))
            subject_id = cur.lastrowid
            return dict(db.execute("SELECT * FROM subjects WHERE id=?", (subject_id,)).fetchone())
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "Subject code must be unique, and subject name must be unique within its department") from exc


@app.put("/api/subjects/{subject_id}")
def update_subject(subject_id: int, subject: SubjectIn):
    try:
        with connect() as db:
            if not db.execute("SELECT id FROM subjects WHERE id=?", (subject_id,)).fetchone():
                raise HTTPException(404, "Subject not found")
            semester_limit = db.execute("SELECT semesters_per_department FROM settings WHERE id=1").fetchone()[0]
            if subject.semester_number > semester_limit:
                raise HTTPException(422, f"Semester must be between 1 and {semester_limit}")
            db.execute("UPDATE subjects SET name=?,code=?,department=?,semester_number=? WHERE id=?", (subject.name.strip(), subject.code.strip().upper(), subject.department.strip(), subject.semester_number, subject_id))
            return dict(db.execute("SELECT * FROM subjects WHERE id=?", (subject_id,)).fetchone())
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "Subject code must be unique, and subject name must be unique within its department") from exc


@app.get("/api/subjects/{subject_id}/questions")
def list_questions(subject_id: int, set_number: int | None = None, professor_email: str | None = None, view_all: bool = False):
    professor_email = acting_email(professor_email)
    with connect() as db:
        if not db.execute("SELECT id FROM subjects WHERE id=?", (subject_id,)).fetchone():
            raise HTTPException(404, "Subject not found")
        query = "SELECT q.*,p.name AS professor_name,p.email AS professor_email FROM questions q LEFT JOIN people p ON p.id=q.professor_id WHERE q.subject_id=?"
        params: tuple = (subject_id,)
        if professor_email:
            professor = professor_for_questions(db, professor_email)
            if not view_all:
                query += " AND q.professor_id=?"
                params = (subject_id, professor["id"])
        if set_number is not None:
            query += " AND q.set_number=?"
            params += (set_number,)
        return [dict(row) for row in db.execute(query + " ORDER BY q.professor_id,q.set_number,q.id", params)]


def check_new_set_allowed(db, subject_id, professor_id, set_number, per_set, moving_id=None):
    """A professor finishes one set before starting another, so every set ends up complete."""
    if db.execute("SELECT 1 FROM questions WHERE subject_id=? AND professor_id=? AND set_number=? AND id IS NOT ?", (subject_id, professor_id, set_number, moving_id)).fetchone():
        return
    unfinished = db.execute("""SELECT set_number, count(*) n FROM questions WHERE subject_id=? AND professor_id=? AND set_number<>? AND id IS NOT ?
      GROUP BY set_number HAVING count(*) < ? ORDER BY set_number LIMIT 1""", (subject_id, professor_id, set_number, moving_id, per_set)).fetchone()
    if unfinished:
        raise HTTPException(409, f"Finish Set {unfinished['set_number']} first ({unfinished['n']} of {per_set} questions) before starting Set {set_number}")


@app.post("/api/subjects/{subject_id}/questions", status_code=201)
def add_question(subject_id: int, question: QuestionIn):
    if question.correct_option not in {"A", "B", "C", "D"}:
        raise HTTPException(422, "Correct option must be A, B, C, or D")
    values = question.model_dump()
    with connect() as db:
        if not db.execute("SELECT id FROM subjects WHERE id=?", (subject_id,)).fetchone():
            raise HTTPException(404, "Subject not found")
        professor = professor_for_questions(db, values["professor_email"])
        limits = db.execute("SELECT max_questions_per_set FROM settings WHERE id=1").fetchone()
        count = db.execute("SELECT count(*) FROM questions WHERE subject_id=? AND professor_id=? AND set_number=?", (subject_id, professor["id"], values["set_number"])).fetchone()[0]
        if count >= limits["max_questions_per_set"]:
            raise HTTPException(409, f"This set already has the maximum of {limits['max_questions_per_set']} questions")
        check_new_set_allowed(db, subject_id, professor["id"], values["set_number"], limits["max_questions_per_set"])
        cur = db.execute("INSERT INTO questions(subject_id,professor_id,set_number,prompt,option_a,option_b,option_c,option_d,correct_option) VALUES(?,?,?,?,?,?,?,?,?)", (subject_id, professor["id"], values["set_number"], values["prompt"].strip(), values["option_a"].strip(), values["option_b"].strip(), values["option_c"].strip(), values["option_d"].strip(), values["correct_option"]))
        return dict(db.execute("SELECT * FROM questions WHERE id=?", (cur.lastrowid,)).fetchone())


@app.post("/api/subjects/{subject_id}/questions/import", status_code=201)
def import_questions_csv(subject_id: int, payload: QuestionCsvImportIn):
    expected_header = ["Question", "Ans", "Other 1", "Other 2", "Other 3"]
    reader = csv.reader(io.StringIO(payload.csv_text.lstrip("\ufeff"), newline=""), strict=True)
    try:
        header = next(reader, None)
        if header is None or [cell.strip().casefold() for cell in header] != [cell.casefold() for cell in expected_header]:
            raise HTTPException(422, "CSV header must be: Question,Ans,Other 1,Other 2,Other 3")

        questions = []
        for row in reader:
            if not any(cell.strip() for cell in row):
                continue
            line_number = reader.line_num
            if len(row) != 5:
                raise HTTPException(422, f"CSV row {line_number} must contain exactly 5 columns")
            values = [cell.strip() for cell in row]
            if not all(values):
                raise HTTPException(422, f"CSV row {line_number} has an empty question or answer option")
            if len(values[0]) > 2000:
                raise HTTPException(422, f"CSV row {line_number} question exceeds 2000 characters")
            if any(len(value) > 500 for value in values[1:]):
                raise HTTPException(422, f"CSV row {line_number} answer options must not exceed 500 characters")
            questions.append(values)
    except csv.Error as exc:
        raise HTTPException(422, "CSV could not be parsed. Check quoting and commas in each row.") from exc

    if not questions:
        raise HTTPException(422, "CSV must contain at least one question row")

    with connect() as db:
        if not db.execute("SELECT id FROM subjects WHERE id=?", (subject_id,)).fetchone():
            raise HTTPException(404, "Subject not found")
        professor = professor_for_questions(db, payload.professor_email)
        per_set = db.execute("SELECT max_questions_per_set FROM settings WHERE id=1").fetchone()[0]
        count = db.execute("SELECT count(*) FROM questions WHERE subject_id=? AND professor_id=? AND set_number=?",
                           (subject_id, professor["id"], payload.set_number)).fetchone()[0]
        check_new_set_allowed(db, subject_id, professor["id"], payload.set_number, per_set)
        imported = questions[:max(0, per_set - count)]
        if imported:
            db.executemany(
                """INSERT INTO questions(subject_id,professor_id,set_number,prompt,option_a,option_b,option_c,option_d,correct_option)
                   VALUES(?,?,?,?,?,?,?,?,?)""",
                [(subject_id, professor["id"], payload.set_number, row[0], row[1], row[2], row[3], row[4], "A")
                 for row in imported],
            )
        return {
            "imported": len(imported),
            "skipped": len(questions) - len(imported),
            "question_count": count + len(imported),
            "max_questions_per_set": per_set,
            "set_number": payload.set_number,
        }


@app.put("/api/questions/{question_id}")
def update_question(question_id: int, question: QuestionIn):
    if question.correct_option not in {"A", "B", "C", "D"}:
        raise HTTPException(422, "Correct option must be A, B, C, or D")
    values = question.model_dump()
    with connect() as db:
        current = db.execute("SELECT * FROM questions WHERE id=?", (question_id,)).fetchone()
        if not current:
            raise HTTPException(404, "Question not found")
        professor = professor_for_questions(db, values["professor_email"])
        if current["professor_id"] != professor["id"]:
            raise HTTPException(403, "Professors can only edit their own questions")
        limits = db.execute("SELECT max_questions_per_set FROM settings WHERE id=1").fetchone()
        if current["set_number"] != values["set_number"]:
            count = db.execute("SELECT count(*) FROM questions WHERE subject_id=? AND professor_id=? AND set_number=? AND id<>?", (current["subject_id"], professor["id"], values["set_number"], question_id)).fetchone()[0]
            if count >= limits["max_questions_per_set"]:
                raise HTTPException(409, f"This set already has the maximum of {limits['max_questions_per_set']} questions")
            check_new_set_allowed(db, current["subject_id"], professor["id"], values["set_number"], limits["max_questions_per_set"], question_id)
        db.execute("UPDATE questions SET set_number=?,prompt=?,option_a=?,option_b=?,option_c=?,option_d=?,correct_option=? WHERE id=?", (values["set_number"], values["prompt"].strip(), values["option_a"].strip(), values["option_b"].strip(), values["option_c"].strip(), values["option_d"].strip(), values["correct_option"], question_id))
        return dict(db.execute("SELECT * FROM questions WHERE id=?", (question_id,)).fetchone())


@app.delete("/api/questions/{question_id}", status_code=204)
def delete_question(question_id: int, professor_email: str):
    with connect() as db:
        current = db.execute("SELECT subject_id FROM questions WHERE id=?", (question_id,)).fetchone()
        if not current:
            raise HTTPException(404, "Question not found")
        professor = professor_for_questions(db, professor_email)
        cur = db.execute("DELETE FROM questions WHERE id=? AND professor_id=?", (question_id, professor["id"]))
        if not cur.rowcount:
            raise HTTPException(404, "Question not found")


@app.get("/api/dashboard")
def dashboard():
    with connect() as db:
        finalize_expired_attempts(db)
        exams = exam_rows(db)
        students = db.execute("SELECT count(*) FROM people WHERE role='student'").fetchone()[0]
        departments = db.execute("SELECT count(*) FROM departments").fetchone()[0]
        questions = db.execute("SELECT count(*) FROM questions").fetchone()[0]
        subjects = db.execute("SELECT count(*) FROM subjects").fetchone()[0]
        submissions, average = db.execute("SELECT count(*), avg(100.0*score/total) FROM exam_attempts WHERE submitted_at IS NOT NULL AND total>0").fetchone()
        activity = db.execute("""SELECT p.name, e.name exam_name, 'started' kind, a.started_at happened_at, NULL score, NULL total FROM exam_attempts a JOIN people p ON p.id=a.student_id JOIN exams e ON e.id=a.exam_id
          UNION ALL SELECT p.name, e.name, 'submitted', a.submitted_at, a.score, a.total FROM exam_attempts a JOIN people p ON p.id=a.student_id JOIN exams e ON e.id=a.exam_id WHERE a.submitted_at IS NOT NULL
          ORDER BY happened_at DESC LIMIT 6""").fetchall()
        daily = {row[0]: (row[1], row[2]) for row in db.execute("SELECT date(submitted_at,'localtime') day, avg(100.0*score/total), count(*) FROM exam_attempts WHERE submitted_at IS NOT NULL AND total>0 AND date(submitted_at,'localtime')>=date('now','localtime','-6 days') GROUP BY day")}
    today = datetime.now().date()
    performance = []
    for offset in range(6, -1, -1):
        day = today - timedelta(days=offset)
        average_score, count = daily.get(day.isoformat(), (None, 0))
        performance.append({"day": day.strftime("%a"), "date": day.isoformat(), "average": round(average_score, 1) if average_score is not None else None, "submissions": count})
    live = sum(exam["status"] == "Live" for exam in exams)
    upcoming = sum(exam["status"] == "Upcoming" for exam in exams)
    avatar_colors = ["avatar-purple", "avatar-orange", "avatar-green", "avatar-blue"]
    return {
      "stats": [{"label": "Students", "value": f"{students:,}", "delta": f"across {departments} departments", "icon": "♙", "color": "mint"},
        {"label": "Exams", "value": f"{len(exams):02d}", "delta": f"{live} live · {upcoming} upcoming", "icon": "▤", "color": "lavender"},
        {"label": "Questions bank", "value": f"{questions:,}", "delta": f"across {subjects} subjects", "icon": "◉", "color": "peach"},
        {"label": "Avg. score", "value": f"{average:.1f}%" if submissions else "—", "delta": f"{submissions} submitted attempts", "icon": "◷", "color": "blue"}],
      "exams": exams,
      "activity": [{"initials": "".join(word[0] for word in item["name"].split()[:2]).upper(), "color": avatar_colors[index % 4], "title": item["name"],
                    "detail": f"submitted {item['exam_name']} · {item['score']}/{item['total']}" if item["kind"] == "submitted" else f"started {item['exam_name']}",
                    "time": utc_iso(item["happened_at"])} for index, item in enumerate(activity)],
      "performance": performance,
    }


@app.get("/api/people")
def list_people(role: str | None = None, department_id: int | None = None, batch_year: int | None = None,
                semester: str | None = None, section: str | None = None, q: str | None = None, limit: int | None = None):
    """People, optionally filtered on the server so the Students page never has to download everyone.
    semester is a number or "completed"; q matches every word against name, email, department, section and batch."""
    where, params = [], []
    person = signed_in()
    if person and person["role"] == "professor":
        role = "professor"  # the View page lists co-authors; professors never get the student list
    if role:
        where.append("p.role=?"); params.append(role)
    if department_id:
        where.append("p.department_id=?"); params.append(department_id)
    if batch_year:
        where.append("p.batch_year=?"); params.append(batch_year)
    if semester == "completed":
        where.append("p.batch_year IS NOT NULL AND b.current_semester IS NULL")
    elif semester and semester.isdigit():
        where.append("b.current_semester=?"); params.append(int(semester))
    if section:
        where.append("p.section=?"); params.append(section.strip().upper())
    for term in (q or "").lower().split():
        where.append("instr(lower(p.name || ' ' || p.email || ' ' || coalesce(d.name,'') || ' ' || coalesce(d.code,'') || ' ' || p.section || ' ' || "
                     "coalesce(printf('%d-%02d', p.batch_year, (p.batch_year + 1) % 100),'')), ?) > 0")
        params.append(term)
    query = f"{PERSON_SELECT} {'WHERE ' + ' AND '.join(where) if where else ''} ORDER BY p.name COLLATE NOCASE"
    if limit:
        query += " LIMIT ?"; params.append(max(1, min(limit, 5000)))
    with connect() as db:
        return [dict(row) for row in db.execute(query, params)]


SECTIONS = ("I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X")
MAX_IMPORT_ROWS = 2000


def student_placement(db, person: PersonIn, current_batch=None):
    """Validate a student's department, batch, and section (I to X). A student may stay in their
    current batch after it completes, but nobody can be moved into a completed batch."""
    section = person.section.strip().upper()
    if section not in SECTIONS:
        raise HTTPException(422, "Section must be a Roman numeral from I to X")
    if person.department_id is not None:
        department = db.execute("SELECT id FROM departments WHERE id=?", (person.department_id,)).fetchone()
    else:
        department = db.execute("SELECT id FROM departments WHERE lower(name)=lower(?)", (person.department.strip(),)).fetchone()
    if not department:
        raise HTTPException(422, "Select a valid department for this student")
    batch = db.execute("SELECT current_semester FROM batches WHERE joining_year=?", (person.batch_year,)).fetchone() if person.batch_year else None
    if not batch:
        raise HTTPException(422, "Select a valid batch for this student")
    if batch["current_semester"] is None and person.batch_year != current_batch:
        raise HTTPException(422, "That batch has completed its final semester")
    return department["id"], person.batch_year, section


@app.post("/api/people", status_code=201)
def add_person(person: PersonIn):
    if person.role not in {"admin", "professor", "student"}:
        raise HTTPException(422, "Role must be admin, professor, or student")
    if not person.email.strip():
        raise HTTPException(422, "Enter an email address")
    try:
        with connect() as db:
            department_id, batch_year, section = student_placement(db, person) if person.role == "student" else (None, None, "")
            cur = db.execute("INSERT INTO people(name,email,role,department,section,department_id,batch_year) VALUES(?,?,?,?,?,?,?)", (person.name.strip(), person.email.strip(), person.role, "", section, department_id, batch_year))
            return dict(db.execute(f"{PERSON_SELECT} WHERE p.id=?", (cur.lastrowid,)).fetchone())
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "That email address is already in use") from exc


class StudentImportRow(BaseModel):
    name: str = ""
    email: str = ""
    department: str = ""
    batch: str = ""
    section: str = ""


class StudentImportIn(BaseModel):
    rows: list[StudentImportRow]


EMAIL_PATTERN = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


@app.post("/api/people/import")
def import_students(payload: StudentImportIn):
    """Add many students from a CSV. Every row is checked first; if any row has a problem nothing is
    added and each problem is reported with its CSV line number (line 1 is the header)."""
    if not payload.rows:
        raise HTTPException(422, {"message": "The file has no student rows", "errors": []})
    if len(payload.rows) > MAX_IMPORT_ROWS:
        raise HTTPException(422, {"message": f"Import at most {MAX_IMPORT_ROWS} students at a time", "errors": []})
    with connect() as db:
        departments = {}
        for row in db.execute("SELECT id,name,code FROM departments"):
            departments[row["name"].strip().lower()] = row["id"]
            departments[row["code"].strip().lower()] = row["id"]
        batches = {row["joining_year"]: row["current_semester"] for row in db.execute("SELECT joining_year,current_semester FROM batches")}
        # A blank batch means the newest intake: the latest batch currently in semester 1.
        default_batch = max((year for year, semester in batches.items() if semester == 1), default=None)
        existing = {row[0].lower() for row in db.execute("SELECT email FROM people")}
        seen, errors, ready = set(), [], []
        for index, row in enumerate(payload.rows, start=2):
            problems = []
            name, email = row.name.strip(), row.email.strip()
            if not name:
                problems.append("name is empty")
            if not EMAIL_PATTERN.match(email):
                problems.append(f"email '{email}' is not valid" if email else "email is empty")
            elif email.lower() in existing:
                problems.append(f"{email} is already registered")
            elif email.lower() in seen:
                problems.append(f"{email} appears more than once in the file")
            seen.add(email.lower())
            department_id = departments.get(row.department.strip().lower())
            if not department_id:
                problems.append(f"department '{row.department.strip()}' not found (use the name or code)" if row.department.strip() else "department is empty")
            batch_text = row.batch.strip()
            if batch_text:
                joining_year = int(batch_text[:4]) if batch_text[:4].isdigit() else None  # accepts 2026 or 2026-27
            else:
                joining_year = default_batch
            if joining_year not in batches:
                problems.append(f"batch '{batch_text}' not found" if batch_text else "batch is empty and no batch is in semester 1")
            elif batches[joining_year] is None:
                problems.append(f"batch {batch_label(joining_year)} has completed its final semester")
            section = row.section.strip().upper()
            if section not in SECTIONS:
                problems.append(f"section '{row.section.strip()}' must be I to X" if row.section.strip() else "section is empty")
            if problems:
                errors.append({"row": index, "message": "; ".join(problems)})
            else:
                ready.append((name, email, "student", "", section, department_id, joining_year))
        if errors:
            raise HTTPException(422, {"message": f"{len(errors)} of {len(payload.rows)} rows need fixing. No students were added.", "errors": errors})
        db.executemany("INSERT INTO people(name,email,role,department,section,department_id,batch_year) VALUES(?,?,?,?,?,?,?)", ready)
    return {"added": len(ready)}


@app.put("/api/people/{person_id}")
def update_person(person_id: int, person: PersonIn):
    """Edit a profile. The role stays the same; students can change department, batch, and section."""
    if not person.email.strip():
        raise HTTPException(422, "Enter an email address")
    try:
        with connect() as db:
            current = db.execute("SELECT role,batch_year FROM people WHERE id=?", (person_id,)).fetchone()
            if not current:
                raise HTTPException(404, "Person not found")
            if person.role != current["role"]:
                raise HTTPException(422, "A person's role cannot be changed here")
            department_id, batch_year, section = student_placement(db, person, current["batch_year"]) if current["role"] == "student" else (None, None, "")
            db.execute("UPDATE people SET name=?,email=?,section=?,department_id=?,batch_year=? WHERE id=?", (person.name.strip(), person.email.strip(), section, department_id, batch_year, person_id))
            return dict(db.execute(f"{PERSON_SELECT} WHERE p.id=?", (person_id,)).fetchone())
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "That email address is already in use") from exc


def professor_work(db, professor_id):
    """What deleting a professor removes, and anything that must block it."""
    finalize_expired_attempts(db)
    work = dict(db.execute("""SELECT count(*) questions, count(DISTINCT subject_id || '-' || set_number) sets
      FROM questions WHERE professor_id=?""", (professor_id,)).fetchone())
    work["subjects"] = db.execute("SELECT count(DISTINCT subject_id) FROM questions WHERE professor_id=?", (professor_id,)).fetchone()[0]
    work["past_attempts"] = db.execute("SELECT count(*) FROM exam_attempts WHERE professor_id=? AND submitted_at IS NOT NULL", (professor_id,)).fetchone()[0]
    blockers = []
    taking = db.execute("SELECT count(*) FROM exam_attempts WHERE professor_id=? AND submitted_at IS NULL", (professor_id,)).fetchone()[0]
    if taking:
        blockers.append(f"{taking} student{'s are' if taking > 1 else ' is'} taking this professor's set right now; wait until they finish")
    for exam in exam_rows(db, "WHERE e.status='Live' AND e.subject_id IS NOT NULL"):
        sets = complete_sets(db, exam["subject_id"])
        if sets and all(row["professor_id"] == professor_id for row in sets):
            blockers.append(f"{exam['name']} is live and only has this professor's sets; close it or another professor must finish a set first")
    work["blockers"] = blockers
    return work


@app.get("/api/professors/{person_id}/work")
def professor_work_summary(person_id: int):
    with connect() as db:
        if not db.execute("SELECT 1 FROM people WHERE id=? AND role='professor'", (person_id,)).fetchone():
            raise HTTPException(404, "Professor not found")
        return professor_work(db, person_id)


@app.delete("/api/people/{person_id}", status_code=204)
def delete_person(person_id: int):
    with connect() as db:
        person = db.execute("SELECT id,name,role FROM people WHERE id=?", (person_id,)).fetchone()
        if not person:
            raise HTTPException(404, "Person not found")
        if person["role"] == "professor":
            blockers = professor_work(db, person_id)["blockers"]
            if blockers:
                raise HTTPException(409, "Cannot delete this professor yet: " + "; ".join(blockers))
            # Past results stay: keep the author's name on each attempt, then detach it. Older databases
            # have no ON DELETE rule on exam_attempts.professor_id, so this is done explicitly.
            db.execute("UPDATE exam_attempts SET set_author=?, professor_id=NULL WHERE professor_id=?", (person["name"], person_id))
            # Delete authored content explicitly as well as relying on FK cascades,
            # so databases upgraded from older schemas get the same behavior.
            db.execute("DELETE FROM questions WHERE professor_id=?", (person_id,))
            db.execute("DELETE FROM subject_professors WHERE professor_id=?", (person_id,))
        cur = db.execute("DELETE FROM people WHERE id=?", (person_id,))
        if not cur.rowcount:
            raise HTTPException(404, "Person not found")


@app.get("/api/departments")
def list_departments():
    return rows("departments")


@app.post("/api/departments", status_code=201)
def add_department(item: DepartmentIn):
    try:
        with connect() as db:
            if item.name.strip().lower() == ALL_DEPARTMENTS.lower():
                raise HTTPException(422, f"'{ALL_DEPARTMENTS}' is reserved for subjects shared by every department")
            cur = db.execute("INSERT INTO departments(name,code) VALUES(?,?)", (item.name, item.code.upper()))
            return dict(db.execute("SELECT * FROM departments WHERE id=?", (cur.lastrowid,)).fetchone())
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "Department name and code must be unique") from exc


@app.delete("/api/departments/{item_id}", status_code=204)
def delete_department(item_id: int):
    with connect() as db:
        student_count = db.execute("SELECT count(*) FROM people WHERE role='student' AND department_id=?", (item_id,)).fetchone()[0]
        if student_count:
            raise HTTPException(409, "Move or remove students in this department before deleting it")
        cur = db.execute("DELETE FROM departments WHERE id=?", (item_id,))
        if not cur.rowcount:
            raise HTTPException(404, "Department not found")


@app.get("/api/rooms")
def list_rooms():
    return rows("rooms")


@app.post("/api/rooms", status_code=201)
def add_room(room: RoomIn):
    try:
        with connect() as db:
            cur = db.execute("INSERT INTO rooms(name,seats) VALUES(?,?)", (room.name, room.seats))
            return dict(db.execute("SELECT * FROM rooms WHERE id=?", (cur.lastrowid,)).fetchone())
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, "Room name must be unique") from exc


@app.delete("/api/rooms/{room_id}", status_code=204)
def delete_room(room_id: int):
    with connect() as db:
        cur = db.execute("DELETE FROM rooms WHERE id=?", (room_id,))
        if not cur.rowcount:
            raise HTTPException(404, "Room not found")


BATCH_SELECT = """SELECT b.joining_year, b.current_semester,
  (SELECT count(*) FROM people p WHERE p.batch_year=b.joining_year AND p.role='student') student_count,
  bp.from_semester last_from_semester, bp.to_semester last_to_semester, bp.promoted_by last_promoted_by, bp.promoted_at last_promoted_at
  FROM batches b LEFT JOIN batch_promotions bp ON bp.id=(SELECT max(id) FROM batch_promotions WHERE joining_year=b.joining_year)"""


def batch_rows(db, where="", params=()):
    batches = []
    for row in db.execute(f"{BATCH_SELECT} {where} ORDER BY b.joining_year DESC", params):
        batch = dict(row)
        batch.update(label=batch_label(batch["joining_year"]), last_promoted_at=utc_iso(batch["last_promoted_at"]))
        batches.append(batch)
    return batches


@app.get("/api/batches")
def list_batches():
    with connect() as db:
        return batch_rows(db)


@app.post("/api/batches", status_code=201)
def add_batch(batch: BatchIn):
    try:
        with connect() as db:
            limit = db.execute("SELECT semesters_per_department FROM settings WHERE id=1").fetchone()[0]
            if batch.current_semester > limit:
                raise HTTPException(422, f"Semester must be between 1 and {limit}")
            db.execute("INSERT INTO batches(joining_year,current_semester) VALUES(?,?)", (batch.joining_year, batch.current_semester))
            return batch_rows(db, "WHERE b.joining_year=?", (batch.joining_year,))[0]
    except sqlite3.IntegrityError as exc:
        raise HTTPException(409, f"Batch {batch_label(batch.joining_year)} already exists") from exc


@app.delete("/api/batches/{joining_year}", status_code=204)
def delete_batch(joining_year: int):
    with connect() as db:
        if db.execute("SELECT count(*) FROM people WHERE batch_year=?", (joining_year,)).fetchone()[0]:
            raise HTTPException(409, "Move or remove the students in this batch before deleting it")
        if not db.execute("DELETE FROM batches WHERE joining_year=?", (joining_year,)).rowcount:
            raise HTTPException(404, "Batch not found")


@app.post("/api/batches/{joining_year}/promote")
def promote_batch(joining_year: int, payload: PromoteIn):
    """Move every student in a batch to the next semester. After the final semester the batch's
    semester becomes NULL: its students graduate and are no longer mapped to any subject."""
    with connect() as db:
        batch = db.execute("SELECT * FROM batches WHERE joining_year=?", (joining_year,)).fetchone()
        if not batch:
            raise HTTPException(404, "Batch not found")
        admin = db.execute("SELECT email FROM people WHERE lower(email)=lower(?) AND role='admin'", (payload.confirm_email.strip(),)).fetchone()
        person = signed_in()
        if person and admin and admin["email"].lower() != person["email"].lower():
            admin = None  # must be your own email, not another admin's
        if not admin:
            raise HTTPException(403, "Type your admin email address to confirm this change")
        current = batch["current_semester"]
        if current is None:
            raise HTTPException(409, f"Batch {batch_label(joining_year)} has already completed its final semester")
        if current != payload.from_semester:
            raise HTTPException(409, f"Batch {batch_label(joining_year)} is already in semester {current}. Refresh and try again.")
        limit = db.execute("SELECT semesters_per_department FROM settings WHERE id=1").fetchone()[0]
        next_semester = current + 1 if current < limit else None
        db.execute("UPDATE batches SET current_semester=? WHERE joining_year=?", (next_semester, joining_year))
        db.execute("INSERT INTO batch_promotions(joining_year,from_semester,to_semester,promoted_by) VALUES(?,?,?,?)", (joining_year, current, next_semester, admin["email"]))
        return batch_rows(db, "WHERE b.joining_year=?", (joining_year,))[0]


def utc_now():
    return datetime.now(timezone.utc)


def parse_utc(value):
    """SQLite CURRENT_TIMESTAMP values are UTC without a timezone suffix."""
    return datetime.fromisoformat(value).replace(tzinfo=timezone.utc)


def utc_iso(value):
    return parse_utc(value).isoformat().replace("+00:00", "Z") if value else None


EXAM_SELECT = """SELECT e.*, s.code subject_code, s.name subject_name, s.department subject_department, s.semester_number subject_semester,
  (SELECT count(*) FROM exam_attempts a WHERE a.exam_id=e.id) attempt_count,
  (SELECT count(*) FROM exam_attempts a WHERE a.exam_id=e.id AND a.submitted_at IS NOT NULL) submitted_count,
  (SELECT round(avg(100.0*a.score/a.total),1) FROM exam_attempts a WHERE a.exam_id=e.id AND a.submitted_at IS NOT NULL AND a.total>0) average_percent
  FROM exams e LEFT JOIN subjects s ON s.id=e.subject_id"""
ATTEMPT_SELECT = "SELECT a.*, e.subject_id, e.duration_minutes FROM exam_attempts a JOIN exams e ON e.id=a.exam_id"


def exam_rows(db, where="", params=()):
    exams = [dict(row) for row in db.execute(f"{EXAM_SELECT} {where} ORDER BY e.id DESC", params)]
    colors = ["violet", "orange", "green", "blue"]
    # Friendly presentation fields used by the React dashboard.
    for exam in exams:
        exam.update(duration=f"{exam['duration_minutes']} min", initials="".join(word[0] for word in exam["name"].split()[:2]).upper(), color=colors[exam["id"] % 4])
    return exams


def exam_or_404(db, exam_id):
    exams = exam_rows(db, "WHERE e.id=?", (exam_id,))
    if not exams:
        raise HTTPException(404, "Exam not found")
    return exams[0]


def complete_sets(db, subject_id):
    """(professor_id, set_number) of every complete contributed set that exams may use."""
    return db.execute("""SELECT q.professor_id, q.set_number FROM questions q WHERE q.subject_id=?
      GROUP BY q.professor_id, q.set_number HAVING count(*) = (SELECT max_questions_per_set FROM settings WHERE id=1)
      ORDER BY q.professor_id, q.set_number""", (subject_id,)).fetchall()


def validated_exam_code(db, exam: ExamIn):
    if exam.status not in EXAM_STATUSES:
        raise HTTPException(422, f"Status must be one of {', '.join(EXAM_STATUSES)}")
    if exam.subject_id is None:
        if exam.status != "Draft":
            raise HTTPException(422, "Assign a subject before publishing this exam")
        return exam.code.strip() or "No subject"
    subject = db.execute("SELECT code,department FROM subjects WHERE id=?", (exam.subject_id,)).fetchone()
    if not subject:
        raise HTTPException(422, "Select a valid subject for this exam")
    if exam.status == "Live" and not complete_sets(db, exam.subject_id):
        per_set = db.execute("SELECT max_questions_per_set FROM settings WHERE id=1").fetchone()[0]
        raise HTTPException(422, f"A professor must finish at least one set ({per_set} questions) before the exam can go live")
    return f"{subject['code']} · {subject['department']}"


def student_profile(db, email):
    email = acting_email(email)
    student = db.execute("SELECT p.id,p.name,p.section,p.batch_year,b.current_semester,coalesce(d.name,p.department) department FROM people p LEFT JOIN departments d ON d.id=p.department_id LEFT JOIN batches b ON b.joining_year=p.batch_year WHERE lower(p.email)=lower(?) AND p.role='student'", (email.strip(),)).fetchone()
    if not student:
        raise HTTPException(403, "A student profile is required to take exams")
    return student


def eligible(exam, student):
    """Students take exams for subjects in their department and their batch's current semester."""
    if not exam["subject_id"] or student["current_semester"] is None:
        return False
    department = (exam["subject_department"] or "").strip().lower()
    if department != ALL_DEPARTMENTS.lower() and department != (student["department"] or "").strip().lower():
        return False
    return exam["subject_semester"] in (ALL_SEMESTERS, student["current_semester"])


def absent_students(db, exam):
    """Students the exam was meant for (same rule as eligible) who never started it."""
    if not exam["subject_id"]:
        return []
    students = db.execute("""SELECT p.id,p.name,p.email,p.section,p.batch_year,b.current_semester,coalesce(d.name,p.department) department
      FROM people p LEFT JOIN departments d ON d.id=p.department_id LEFT JOIN batches b ON b.joining_year=p.batch_year
      WHERE p.role='student' AND p.id NOT IN (SELECT student_id FROM exam_attempts WHERE exam_id=?)
      ORDER BY p.name COLLATE NOCASE""", (exam["id"],)).fetchall()
    return [student for student in students if eligible(exam, student)]


def get_attempt(db, exam_id, student_id):
    return db.execute(f"{ATTEMPT_SELECT} WHERE a.exam_id=? AND a.student_id=?", (exam_id, student_id)).fetchone()


def deadline(attempt):
    return parse_utc(attempt["started_at"]) + timedelta(minutes=attempt["duration_minutes"])


def remaining_seconds(attempt):
    return max(0, int((deadline(attempt) - utc_now()).total_seconds()))


def accepting_answers(attempt):
    return utc_now() <= deadline(attempt) + timedelta(seconds=SUBMIT_GRACE_SECONDS)


def set_questions(db, attempt, columns="id,prompt,option_a,option_b,option_c,option_d"):
    return db.execute(f"SELECT {columns} FROM questions WHERE subject_id=? AND professor_id IS ? AND set_number=? ORDER BY id", (attempt["subject_id"], attempt["professor_id"], attempt["set_number"])).fetchall()


def set_question_ids(db, attempt):
    return {str(row["id"]) for row in set_questions(db, attempt, "id")}


def clean_answers(question_ids, answers):
    return {key: value.upper() for key, value in answers.items() if key in question_ids and value.upper() in {"A", "B", "C", "D"}}


def clean_progress(question_ids, payload):
    return {"marked": sorted({str(item) for item in payload.marked} & question_ids, key=int),
            "visited": sorted({str(item) for item in payload.visited} & question_ids, key=int)}


def finalize_attempt(db, attempt, answers, reason):
    """Grade the attempt on the server; correct answers never reach the student's browser.
    Questions still marked for review are treated as unsure and not evaluated."""
    marked = set(json.loads(attempt["progress"] or "{}").get("marked", []))
    answers = {key: value for key, value in answers.items() if key not in marked}
    questions = set_questions(db, attempt, "id,correct_option")
    score = sum(answers.get(str(question["id"])) == question["correct_option"] for question in questions)
    db.execute("UPDATE exam_attempts SET answers=?,submitted_at=CURRENT_TIMESTAMP,score=?,total=?,submit_reason=? WHERE id=? AND submitted_at IS NULL", (json.dumps(answers), score, len(questions), reason, attempt["id"]))
    return db.execute(f"{ATTEMPT_SELECT} WHERE a.id=?", (attempt["id"],)).fetchone()


def finalize_expired_attempts(db):
    # Runs on most requests, so let SQLite pick out only attempts past their deadline (plus grace) instead of
    # loading every open attempt; accepting_answers() below still makes the exact decision.
    expired = db.execute(f"""{ATTEMPT_SELECT} WHERE a.submitted_at IS NULL
      AND datetime(a.started_at) <= datetime('now', printf('-%d seconds', e.duration_minutes * 60 + ?))""", (SUBMIT_GRACE_SECONDS,)).fetchall()
    for attempt in expired:
        if not accepting_answers(attempt):
            finalize_attempt(db, attempt, json.loads(attempt["answers"]), "time")


def attempt_result(attempt):
    total = attempt["total"] or 0
    return {"score": attempt["score"], "total": total, "percent": round(100 * attempt["score"] / total, 1) if total else 0,
            "submitted_at": utc_iso(attempt["submitted_at"]), "submit_reason": attempt["submit_reason"], "violations": attempt["violations"]}


def attempt_or_404(db, exam_id, email):
    student = student_profile(db, email)
    attempt = get_attempt(db, exam_id, student["id"])
    if not attempt:
        raise HTTPException(404, "Start this exam first")
    return attempt


@app.get("/api/exams")
def list_exams(professor_email: str | None = None):
    professor_email = acting_email(professor_email)
    with connect() as db:
        finalize_expired_attempts(db)
        person = signed_in()
        if person and person["role"] == "professor":
            return exam_rows(db, "WHERE EXISTS (SELECT 1 FROM questions q WHERE q.subject_id=e.subject_id AND q.professor_id=?)", (person["id"],))
        if professor_email:
            return exam_rows(db, "WHERE EXISTS (SELECT 1 FROM questions q JOIN people p ON p.id=q.professor_id WHERE q.subject_id=e.subject_id AND lower(p.email)=lower(?))", (professor_email.strip(),))
        return exam_rows(db)


@app.post("/api/exams", status_code=201)
def add_exam(exam: ExamIn):
    with connect() as db:
        code = validated_exam_code(db, exam)
        cur = db.execute("INSERT INTO exams(name,code,date_label,duration_minutes,student_count,status,subject_id) VALUES(?,?,?,?,?,?,?)", (exam.name.strip(), code, exam.date_label.strip() or "Unscheduled", exam.duration_minutes, exam.student_count, exam.status, exam.subject_id))
        return exam_or_404(db, cur.lastrowid)


@app.put("/api/exams/{exam_id}")
def update_exam(exam_id: int, exam: ExamIn):
    with connect() as db:
        exam_or_404(db, exam_id)
        code = validated_exam_code(db, exam)
        db.execute("UPDATE exams SET name=?,code=?,date_label=?,duration_minutes=?,status=?,subject_id=? WHERE id=?", (exam.name.strip(), code, exam.date_label.strip() or "Unscheduled", exam.duration_minutes, exam.status, exam.subject_id, exam_id))
        return exam_or_404(db, exam_id)


@app.delete("/api/exams/{exam_id}", status_code=204)
def delete_exam(exam_id: int):
    with connect() as db:
        if not db.execute("DELETE FROM exams WHERE id=?", (exam_id,)).rowcount:
            raise HTTPException(404, "Exam not found")


@app.get("/api/exams/{exam_id}/results")
def exam_results(exam_id: int):
    with connect() as db:
        finalize_expired_attempts(db)
        exam = exam_or_404(db, exam_id)
        person = signed_in()
        if person and person["role"] == "professor" and not db.execute("SELECT 1 FROM questions WHERE subject_id=? AND professor_id=? LIMIT 1", (exam["subject_id"], person["id"])).fetchone():
            raise HTTPException(403, "You can see results only for subjects where you contributed questions")
        attempts = db.execute("""SELECT a.id,a.set_number,a.started_at,a.submitted_at,a.score,a.total,a.violations,a.submit_reason,
          p.name student_name,p.email student_email,p.batch_year,b.current_semester,p.section,coalesce(prof.name,a.set_author) professor_name
          FROM exam_attempts a JOIN people p ON p.id=a.student_id LEFT JOIN batches b ON b.joining_year=p.batch_year LEFT JOIN people prof ON prof.id=a.professor_id
          WHERE a.exam_id=? ORDER BY p.name""", (exam_id,)).fetchall()
        absent_count = len(absent_students(db, exam))
    return {"exam": exam, "absent_count": absent_count, "attempts":[{**dict(row), "started_at": utc_iso(row["started_at"]), "submitted_at": utc_iso(row["submitted_at"]),
            "percent": round(100 * row["score"] / row["total"], 1) if row["submitted_at"] and row["total"] else None} for row in attempts]}


def csv_cell(value):
    """Keep spreadsheet apps from running cell text as a formula (e.g. a name starting with '=')."""
    text = "" if value is None else str(value)
    return "'" + text if text[:1] in ("=", "+", "-", "@", "\t", "\r") else text


@app.get("/api/exams/{exam_id}/results.csv")
def exam_results_csv(exam_id: int):
    """Results of every student the exam was for, as a CSV file: those who took it and those who were absent.
    Available once the exam is Closed."""
    with connect() as db:
        finalize_expired_attempts(db)
        exam = exam_or_404(db, exam_id)
        if exam["status"] != "Closed":
            raise HTTPException(409, "Close the exam before downloading its results")
        rows = db.execute("""SELECT p.name, p.email, coalesce(d.name,'') department, p.batch_year, b.current_semester, p.section,
          a.set_number, coalesce(prof.name,a.set_author) professor, a.submitted_at, a.submit_reason, a.score, a.total, a.violations, a.violation_kinds,
          strftime('%Y-%m-%d %H:%M', a.started_at, 'localtime') started_local, strftime('%Y-%m-%d %H:%M', a.submitted_at, 'localtime') submitted_local
          FROM exam_attempts a JOIN people p ON p.id=a.student_id LEFT JOIN departments d ON d.id=p.department_id
          LEFT JOIN batches b ON b.joining_year=p.batch_year LEFT JOIN people prof ON prof.id=a.professor_id
          WHERE a.exam_id=? ORDER BY p.name COLLATE NOCASE""", (exam_id,)).fetchall()
        absent = absent_students(db, exam)
    reasons = {"student": "Submitted", "time": "Time ran out", "violations": "Auto-submitted after warnings"}
    subject = f"{exam['subject_code'] or ''} {exam['subject_name'] or ''}".strip()
    lines = []
    for row in rows:
        percent = round(100 * row["score"] / row["total"], 1) if row["submitted_at"] and row["total"] else ""
        lines.append([
            exam["name"], subject, row["name"], row["email"], row["department"],
            batch_label(row["batch_year"]) if row["batch_year"] else "", row["current_semester"] or ("Completed" if row["batch_year"] else ""),
            row["section"], row["set_number"], row["professor"] or "", reasons.get(row["submit_reason"], "Submitted") if row["submitted_at"] else "In progress",
            row["score"] if row["submitted_at"] else "", row["total"] if row["submitted_at"] else "", percent, row["violations"],
            describe_violations(json.loads(row["violation_kinds"] or "[]")), row["started_local"], row["submitted_local"] or ""])
    for student in absent:
        lines.append([exam["name"], subject, student["name"], student["email"], student["department"] or "",
                      batch_label(student["batch_year"]) if student["batch_year"] else "", student["current_semester"],
                      student["section"], "", "", "Absent", "", "", "", "", "", "", ""])
    lines.sort(key=lambda line: (line[2] or "").lower())
    out = io.StringIO()
    writer = csv.writer(out)
    writer.writerow(["Exam", "Subject", "Student", "Email", "Department", "Batch", "Semester", "Section", "Set", "Set author",
                     "Status", "Score", "Total", "Percent", "Warnings", "Warning types", "Started", "Submitted"])
    for line in lines:
        writer.writerow([csv_cell(value) for value in line])
    filename = re.sub(r"[^A-Za-z0-9]+", "-", exam["name"]).strip("-").lower() or f"exam-{exam_id}"
    # A UTF-8 byte-order mark lets Excel show names with non-English letters correctly.
    return Response("\ufeff" + out.getvalue(), media_type="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{filename}-results.csv"'})


@app.get("/api/student-exams")
def student_exams(email: str):
    """The student's profile and the published exams for their department and current semester, with their attempt state."""
    with connect() as db:
        finalize_expired_attempts(db)
        student = student_profile(db, email)
        attempts = {row["exam_id"]: row for row in db.execute(f"{ATTEMPT_SELECT} WHERE a.student_id=?", (student["id"],))}
        exams = []
        for exam in exam_rows(db, "WHERE e.status<>'Draft'"):
            attempt = attempts.get(exam["id"])
            if not eligible(exam, student) and not attempt:
                continue
            exam["attempt"] = None if not attempt else {"state": "submitted" if attempt["submitted_at"] else "in_progress",
                                                         "remaining_seconds": None if attempt["submitted_at"] else remaining_seconds(attempt),
                                                         "result": attempt_result(attempt) if attempt["submitted_at"] else None}
            exam["violation_limit"] = VIOLATION_LIMIT
            exams.append(exam)
        profile = {"name": student["name"], "department": student["department"], "section": student["section"], "batch_year": student["batch_year"],
                   "batch_label": batch_label(student["batch_year"]) if student["batch_year"] else None, "current_semester": student["current_semester"]}
        return {"student": profile, "exams": exams}


@app.post("/api/exams/{exam_id}/start")
def start_exam(exam_id: int, credentials: DemoLoginIn):
    """Start or resume an attempt. A new attempt gets one random authored set for the exam's subject."""
    with connect() as db:
        finalize_expired_attempts(db)
        exam = exam_or_404(db, exam_id)
        student = student_profile(db, credentials.email)
        attempt = get_attempt(db, exam_id, student["id"])
        if attempt and attempt["submitted_at"]:
            return {"exam_id": exam_id, "name": exam["name"], "submitted": True, "result": attempt_result(attempt)}
        if not attempt:
            if exam["status"] != "Live":
                messages = {"Draft": "This exam is not available yet", "Upcoming": "This exam has not opened yet", "Closed": "This exam is closed"}
                raise HTTPException(409, messages.get(exam["status"], "This exam is not open"))
            if not exam["subject_id"]:
                raise HTTPException(409, "This exam has no subject assigned")
            if not eligible(exam, student):
                raise HTTPException(403, "This exam is not scheduled for your department and semester")
            # Pick a random professor first, then one of their complete sets, so every contributor is equally
            # likely no matter how many sets they wrote. Removed professors and unfinished sets are skipped.
            sets_by_professor = {}
            for row in complete_sets(db, exam["subject_id"]):
                sets_by_professor.setdefault(row["professor_id"], []).append(row["set_number"])
            if not sets_by_professor:
                raise HTTPException(409, "No complete question sets are available for this subject yet")
            professor_id = random.choice(sorted(sets_by_professor))
            db.execute("INSERT OR IGNORE INTO exam_attempts(exam_id,student_id,professor_id,set_number) VALUES(?,?,?,?)", (exam_id, student["id"], professor_id, random.choice(sets_by_professor[professor_id])))
            attempt = get_attempt(db, exam_id, student["id"])
        return {"exam_id": exam_id, "name": exam["name"], "subject_code": exam["subject_code"], "set_number": attempt["set_number"],
                "duration_minutes": attempt["duration_minutes"], "questions": [dict(row) for row in set_questions(db, attempt)],
                "answers": json.loads(attempt["answers"]), "remaining_seconds": remaining_seconds(attempt),
                "marked": json.loads(attempt["progress"] or "{}").get("marked", []), "visited": json.loads(attempt["progress"] or "{}").get("visited", []),
                "violations": attempt["violations"], "violation_limit": VIOLATION_LIMIT, "submitted": False}


@app.put("/api/exams/{exam_id}/answers")
def save_answers(exam_id: int, payload: AnswersIn):
    with connect() as db:
        attempt = attempt_or_404(db, exam_id, payload.email)
        if attempt["submitted_at"]:
            return {"saved": False, "submitted": True, "result": attempt_result(attempt)}
        if not accepting_answers(attempt):
            attempt = finalize_attempt(db, attempt, json.loads(attempt["answers"]), "time")
            return {"saved": False, "submitted": True, "result": attempt_result(attempt)}
        question_ids = set_question_ids(db, attempt)
        db.execute("UPDATE exam_attempts SET answers=?, progress=? WHERE id=?", (json.dumps(clean_answers(question_ids, payload.answers)), json.dumps(clean_progress(question_ids, payload)), attempt["id"]))
        return {"saved": True, "submitted": False, "remaining_seconds": remaining_seconds(attempt)}


@app.post("/api/exams/{exam_id}/violation")
def record_violation(exam_id: int, payload: ViolationIn):
    """Count a tab switch or full-screen exit; reaching the limit submits the saved answers."""
    with connect() as db:
        attempt = attempt_or_404(db, exam_id, payload.email)
        if not attempt["submitted_at"]:
            kinds = json.loads(attempt["violation_kinds"] or "[]") + [payload.kind]
            db.execute("UPDATE exam_attempts SET violations=violations+1, violation_kinds=? WHERE id=?", (json.dumps(kinds), attempt["id"]))
            attempt = get_attempt(db, exam_id, attempt["student_id"])
            if attempt["violations"] >= VIOLATION_LIMIT:
                attempt = finalize_attempt(db, attempt, json.loads(attempt["answers"]), "violations")
        return {"violations": attempt["violations"], "violation_limit": VIOLATION_LIMIT, "submitted": bool(attempt["submitted_at"]),
                "result": attempt_result(attempt) if attempt["submitted_at"] else None}


VIOLATION_NAMES = {"tab-switch": "tab switch", "window-blur": "left the exam window", "exit-fullscreen": "left full screen",
                   "extension": "browser extension", "extended-display": "second screen", "screenshot": "screenshot"}


def describe_violations(kinds):
    counts = {}
    for kind in kinds:
        name = VIOLATION_NAMES.get(kind, "rule broken")
        counts[name] = counts.get(name, 0) + 1
    return ", ".join(f"{name} ×{count}" if count > 1 else name for name, count in counts.items())


@app.get("/api/notifications")
def notifications(email: str):
    """What the signed-in person should know right now. Items carry stable ids so the browser can show
    an unread badge for ones it has not seen yet."""
    if signed_in():
        email = signed_in()["email"]
    with connect() as db:
        person = db.execute("SELECT id,role FROM people WHERE lower(email)=lower(?)", (email.strip(),)).fetchone()
    if not person:
        raise HTTPException(404, "Profile not found")
    items = []
    if person["role"] == "student":
        # student_exams opens its own connection, so call it outside any other open connection.
        for exam in student_exams(email)["exams"]:
            attempt = exam["attempt"]
            if exam["status"] == "Live" and (not attempt or attempt["state"] == "in_progress"):
                items.append({"id": f"open-{exam['id']}", "kind": "exam-open", "title": f"{exam['name']} is open",
                              "detail": f"{exam['subject_code']} · {exam['duration_minutes']} minutes" + (" · in progress, resume now" if attempt else ""),
                              "time": None, "section": "My exams"})
        return {"items": items}
    with connect() as db:
        finalize_expired_attempts(db)
        where, params = "WHERE e.status='Live'", ()
        if person["role"] == "professor":
            where += " AND EXISTS (SELECT 1 FROM questions q WHERE q.subject_id=e.subject_id AND q.professor_id=?)"
            params = (person["id"],)
        for exam in exam_rows(db, where, params):
            items.append({"id": f"live-{exam['id']}", "kind": "exam-live", "title": f"{exam['name']} is live",
                          "detail": f"{exam['subject_code']} · {exam['attempt_count']} started · {exam['submitted_count']} submitted",
                          "time": None, "section": "Exams"})
        if person["role"] == "admin":
            # Every admin is told about students whose exam was submitted automatically for breaking the rules.
            for row in db.execute("""SELECT a.id, a.submitted_at, a.violations, a.violation_kinds, p.name student, p.email, e.name exam
                FROM exam_attempts a JOIN people p ON p.id=a.student_id JOIN exams e ON e.id=a.exam_id
                WHERE a.submit_reason='violations' AND a.submitted_at >= datetime('now','-30 days')
                ORDER BY a.submitted_at DESC LIMIT 50"""):
                reasons = describe_violations(json.loads(row["violation_kinds"] or "[]"))
                items.append({"id": f"autosubmit-{row['id']}", "kind": "auto-submit", "title": f"{row['student']} was auto-submitted",
                              "detail": f"{row['exam']} · {row['violations']} warnings" + (f" ({reasons})" if reasons else "") + f" · {row['email']}",
                              "time": utc_iso(row["submitted_at"]), "section": "Exams"})
        items.sort(key=lambda item: item["time"] or "", reverse=True)
        return {"items": items}


@app.post("/api/exams/{exam_id}/submit")
def submit_exam(exam_id: int, payload: SubmitIn):
    with connect() as db:
        attempt = attempt_or_404(db, exam_id, payload.email)
        if not attempt["submitted_at"]:
            if accepting_answers(attempt):
                attempt = finalize_attempt(db, attempt, clean_answers(set_question_ids(db, attempt), payload.answers), "time" if payload.reason == "time" else "student")
            else:
                attempt = finalize_attempt(db, attempt, json.loads(attempt["answers"]), "time")
        return {"submitted": True, "result": attempt_result(attempt)}


# ---------- who may call what ----------
# Checked by authorize() on every request. A route that is not listed here (or in PUBLIC_ROUTES) is refused.
PUBLIC_ROUTES = {("GET", "/api/health"), ("GET", "/api/auth/config"), ("POST", "/api/auth/google")}
_ADMIN, _STAFF, _STUDENT, _ANYONE = {"admin"}, {"admin", "professor"}, {"student"}, {"admin", "professor", "student"}
ROUTE_ROLES = {
    ("GET", "/api/auth/me"): _ANYONE, ("POST", "/api/auth/logout"): _ANYONE, ("GET", "/api/notifications"): _ANYONE,
    ("GET", "/api/settings"): _ANYONE, ("PUT", "/api/settings"): _ADMIN,
    ("GET", "/api/dashboard"): _STAFF,
    ("GET", "/api/subjects"): _STAFF, ("POST", "/api/subjects"): _ADMIN, ("PUT", "/api/subjects/{subject_id}"): _ADMIN,
    ("GET", "/api/subjects/{subject_id}/questions"): _STAFF, ("POST", "/api/subjects/{subject_id}/questions"): {"professor"},
    ("POST", "/api/subjects/{subject_id}/questions/import"): {"professor"},
    ("PUT", "/api/questions/{question_id}"): {"professor"}, ("DELETE", "/api/questions/{question_id}"): {"professor"},
    ("GET", "/api/people"): _STAFF, ("POST", "/api/people"): _ADMIN, ("POST", "/api/people/import"): _ADMIN,
    ("PUT", "/api/people/{person_id}"): _ADMIN, ("DELETE", "/api/people/{person_id}"): _ADMIN,
    ("GET", "/api/professors/{person_id}/work"): _ADMIN,
    ("GET", "/api/departments"): _ADMIN, ("POST", "/api/departments"): _ADMIN, ("DELETE", "/api/departments/{item_id}"): _ADMIN,
    ("GET", "/api/rooms"): _ADMIN, ("POST", "/api/rooms"): _ADMIN, ("DELETE", "/api/rooms/{room_id}"): _ADMIN,
    ("GET", "/api/batches"): _ADMIN, ("POST", "/api/batches"): _ADMIN, ("DELETE", "/api/batches/{joining_year}"): _ADMIN,
    ("POST", "/api/batches/{joining_year}/promote"): _ADMIN,
    ("GET", "/api/exams"): _STAFF, ("POST", "/api/exams"): _ADMIN, ("PUT", "/api/exams/{exam_id}"): _ADMIN,
    ("DELETE", "/api/exams/{exam_id}"): _ADMIN, ("GET", "/api/exams/{exam_id}/results"): _STAFF,
    ("GET", "/api/exams/{exam_id}/results.csv"): _ADMIN,
    ("GET", "/api/student-exams"): _STUDENT, ("POST", "/api/exams/{exam_id}/start"): _STUDENT,
    ("PUT", "/api/exams/{exam_id}/answers"): _STUDENT, ("POST", "/api/exams/{exam_id}/violation"): _STUDENT,
    ("POST", "/api/exams/{exam_id}/submit"): _STUDENT,
}
