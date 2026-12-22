@echo off
setlocal
echo === Compilation de TLMT Windows Agent ===

where python >nul 2>nul
if errorlevel 1 (
    echo [ERREUR] Python 3.11+ n'est pas installe sur ce poste de build.
    exit /b 1
)

python -m pip install --upgrade pip
python -m pip install -r requirements.txt
if errorlevel 1 (
    echo [ERREUR] Echec de l'installation des dependances Windows.
    exit /b 1
)

echo === Execution des tests unitaires ===
python -m unittest discover -s tests -p "test_agent_unit.py" -v
if errorlevel 1 (
    echo [ERREUR] Les tests ont echoue. Build interrompu.
    exit /b 1
)

echo === Generation de dist\TLMT-Agent.exe ===
python -m PyInstaller --clean --noconfirm TLMT-Agent.spec
if errorlevel 1 (
    echo [ERREUR] PyInstaller a echoue.
    exit /b 1
)

echo.
echo [SUCCES] Executable genere : dist\TLMT-Agent.exe
echo Pour creer l'installateur Windows, ouvrez installer\TLMT-Agent.iss avec Inno Setup.
endlocal
