@echo off
chcp 65001 >nul
title bot-reply

rem === Droits administrateur : se relance tout seul en admin si besoin ===
net session >nul 2>&1
if %errorlevel% neq 0 (
  echo Demande des droits administrateur...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

cd /d "%~dp0"

echo === 1/3 Verification de Node.js ===
where node >nul 2>nul
if errorlevel 1 (
  echo ERREUR : Node.js est introuvable. Installez la version LTS depuis https://nodejs.org puis relancez.
  pause
  exit /b 1
)
node -e "process.exit(parseInt(process.versions.node)<18?1:0)"
if errorlevel 1 (
  echo ERREUR : Node.js trop ancien. Installez la version LTS depuis https://nodejs.org puis relancez.
  node -v
  pause
  exit /b 1
)
node -v

echo.
echo === 2/3 Installation des dependances ===
if not exist "node_modules\whatsapp-web.js" (
  set PUPPETEER_SKIP_DOWNLOAD=true
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo ERREUR pendant npm install, copiez le message ci-dessus.
    pause
    exit /b 1
  )
) else (
  echo Deja installees.
)

echo.
echo === 3/3 Lancement de bot-reply ===
echo (Le panneau de controle s'ouvre dans votre navigateur. GARDEZ CETTE FENETRE OUVERTE.)
echo.

:run
set BOT_REPLY_SUPERVISED=1
node src\index.js
set CODE=%errorlevel%
if "%CODE%"=="0" goto fin
if "%CODE%"=="3" (
  echo Redemarrage demande depuis le panneau...
  goto run
)
if "%CODE%"=="99" goto fatal
echo.
echo bot-reply s'est arrete (code %CODE%). Redemarrage dans 10 secondes... Fermez cette fenetre pour arreter.
timeout /t 10 /nobreak >nul
goto run

:fatal
echo.
echo bot-reply ne peut pas demarrer (voir le message ci-dessus). Corrigez puis relancez ce fichier.
pause
exit /b 1

:fin
echo.
echo bot-reply est arrete.
pause
