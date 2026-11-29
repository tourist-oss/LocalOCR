@echo off
rem LocalOCR text workbench launcher (web shell)
rem Paths derive from this script location - no hardcoded install path.
set "ROOT=%~dp0"
start "" "%ROOT%venv\Scripts\pythonw.exe" "%ROOT%app\launcher.py" %*
