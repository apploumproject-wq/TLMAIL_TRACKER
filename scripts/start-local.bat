@echo off
setlocal
cd /d "%~dp0.."
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js est introuvable. Lancez d'abord setup-local.bat.
  pause
  exit /b 1
)
if not exist node_modules (
  echo Dependances absentes. Lancez d'abord setup-local.bat.
  pause
  exit /b 1
)
if not exist .env (
  echo Fichier .env absent. Lancez d'abord setup-local.bat.
  pause
  exit /b 1
)
echo Demarrage de TLMail Tracking...
echo Adresse locale : http://localhost:3000
echo Base SQLite : data\tlmail-tracking.sqlite
echo Gardez cette fenetre ouverte pendant l'utilisation.
echo Pour arreter le serveur : Ctrl+C
echo.
npm start
if errorlevel 1 (
  echo.
  echo Le serveur s'est arrete avec une erreur.
  pause
)
endlocal
