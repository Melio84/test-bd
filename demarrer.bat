@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title CryptoMelio - Serveur
cd /d "%~dp0"

rem --- Port : lu depuis .env (defaut 3000)
set "PORT=3000"
if exist ".env" for /f "usebackq tokens=1,* delims==" %%A in (`findstr /b /i "PORT=" ".env"`) do set "PORT=%%B"

rem --- Si une ancienne instance tourne encore, on l'arrete d'abord
if exist "arreter.bat" (
    netstat -ano | findstr /r ":!PORT! .*LISTENING" >nul 2>&1 && call "arreter.bat"
)
title CryptoMelio - Serveur

:loop
node server.js
if errorlevel 1 (
    echo.
    echo ATTENTION : le serveur s'est arrete avec une erreur (voir messages ci-dessus).
    echo     Si le port est deja occupe : lancez arreter.bat, puis repondez N pour relancer.
)
echo.
set "rep="
set /p "rep=Arreter completement ? [O/N] : "
if /i "!rep!"=="N" goto loop
echo Serveur arrete. A bientot.
endlocal
