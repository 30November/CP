import tempfile
import unittest
from pathlib import Path

from fastapi import HTTPException

import main


class QuestionCsvImportTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.original_db_path = main.DB_PATH
        main.DB_PATH = Path(self.temp_dir.name) / "quizly.db"
        main.init_db()
        with main.connect() as db:
            db.execute("INSERT INTO people(name,email,role) VALUES('Professor Test','professor@test.edu','professor')")
            db.execute("INSERT INTO people(name,email,role) VALUES('Student Test','student@test.edu','student')")
            db.execute("INSERT INTO subjects(name,code,department,semester_number) VALUES('Test Subject','TS101','Computer Science',1)")
            db.execute("UPDATE settings SET max_questions_per_set=2 WHERE id=1")
        main._signed_in.set({"email": "professor@test.edu", "role": "professor"})

    def tearDown(self):
        main._signed_in.set(None)
        main.DB_PATH = self.original_db_path
        self.temp_dir.cleanup()

    def import_csv(self, csv_text, email="professor@test.edu", set_number=1):
        payload = main.QuestionCsvImportIn(professor_email=email, set_number=set_number, csv_text=csv_text)
        return main.import_questions_csv(1, payload)

    def test_imports_correct_answer_and_skips_rows_over_set_limit(self):
        result = self.import_csv(
            "Question,Ans,Other 1,Other 2,Other 3\n"
            '"First question?","Correct, answer","Wrong one","Wrong two","Wrong three"\n'
            "Second question?,Right,Wrong one,Wrong two,Wrong three\n"
            "Third question?,Answer,Wrong one,Wrong two,Wrong three\n"
        )

        self.assertEqual((result["imported"], result["skipped"], result["question_count"]), (2, 1, 2))
        with main.connect() as db:
            question = db.execute("SELECT * FROM questions WHERE prompt='First question?'").fetchone()
        self.assertEqual(question["option_a"], "Correct, answer")
        self.assertEqual(question["correct_option"], "A")

    def test_invalid_row_leaves_set_unchanged(self):
        with self.assertRaises(HTTPException):
            self.import_csv(
                "Question,Ans,Other 1,Other 2,Other 3\n"
                "Valid question?,Right,Wrong one,Wrong two,Wrong three\n"
                "Invalid question?,,Wrong one,Wrong two,Wrong three\n"
            )

        with main.connect() as db:
            count = db.execute("SELECT count(*) FROM questions").fetchone()[0]
        self.assertEqual(count, 0)

    def test_signed_in_student_cannot_import_questions(self):
        main._signed_in.set({"email": "student@test.edu", "role": "student"})

        with self.assertRaises(HTTPException) as raised:
            self.import_csv("Question,Ans,Other 1,Other 2,Other 3\nQuestion?,Right,Wrong 1,Wrong 2,Wrong 3\n")

        self.assertEqual(raised.exception.status_code, 403)


if __name__ == "__main__":
    unittest.main()
