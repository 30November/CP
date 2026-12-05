"""Run the API for exam days (no auto-reload; several worker processes on Linux/macOS).

    python serve.py                      # http://127.0.0.1:8000
    python serve.py --host 0.0.0.0       # accept connections from other computers
    python serve.py --workers 6          # Linux/macOS only

One Python process uses one CPU core; more workers use more cores. The database is prepared once here,
before the workers start, so they never run schema upgrades at the same time.

Windows always runs one worker: uvicorn's workers share one socket there, and in testing a start sometimes
left every worker alive but not accepting connections - a server that looks up but serves nobody.
"""
import argparse
import os
import sys
from pathlib import Path

import uvicorn

import main

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run the Quizly API for exam days.")
    parser.add_argument("--host", default="127.0.0.1", help="use 0.0.0.0 to accept connections from other computers")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--workers", type=int, default=1 if sys.platform == "win32" else min(os.cpu_count() or 1, 4))
    args = parser.parse_args()
    if sys.platform == "win32" and args.workers > 1:
        print("Windows: running 1 worker (several workers can fail to accept connections on Windows; use Linux for more).")
        args.workers = 1
    main.init_db()
    os.environ["QUIZLY_DB_READY"] = "1"  # inherited by the worker processes
    uvicorn.run("main:app", app_dir=str(Path(__file__).parent), host=args.host, port=args.port,
                workers=args.workers, log_level="warning")
