@echo off
setlocal

start "Quizly Backend" /D "%~dp0backend" cmd /k "if exist .venv\Scripts\python.exe (.venv\Scripts\python.exe -m uvicorn main:app --reload --host 0.0.0.0 --port 8000) else (python -m uvicorn main:app --reload --host 0.0.0.0 --port 8000)"
start "Quizly Frontend" /D "%~dp0frontend" cmd /k "npm run dev -- --host 0.0.0.0"
