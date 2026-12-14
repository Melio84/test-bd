@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title CryptoMelio - Arret du serveur
cd /d "%~dp0"

rem --- Port : lu depuis .env (defaut 3000)
set "PORT=3000"
if exist ".env" for /f "usebackq tokens=1,* delims==" %%A in (`findstr /b /i "PORT=" ".env"`) do set "PORT=%%B"

rem --- Recherche des PIDs qui ecoutent sur le port (PowerShell)
set "trouve=non"
for /f "usebackq tokens=* delims=" %%P in (`powershell -NoProfile -Command "(Get-NetTCPConnection -LocalPort !PORT! -State Listen -ErrorAction SilentlyContinue).OwningProcess ^| Select-Object -Unique"`) do (
    set "trouve=oui"
    echo Arret du processus PID %%P ...
    taskkill /F /PID %%P >nul 2>&1 && echo   [ok] termine || echo   [echec]
)

rem --- Fallback : si PowerShell n'a rien trouve, on parse netstat
if "!trouve!"=="non" for /f "tokens=5" %%P in ('netstat -ano ^| findstr /r ":!PORT! .*LISTENING"') do (
    set "trouve=oui"
    echo Arret du processus PID %%P ...
    taskkill /F /PID %%P >nul 2>&1 && echo   [ok] termine || echo   [echec]
)

if "!trouve!"=="non" (
    echo Aucun serveur trouve sur le port !PORT! - rien a arreter.
    goto :fin_ok
)

rem --- Verification que le port est bien libere (max ~8 s)
set /a essais=0
:attente
netstat -ano | findstr /r ":!PORT! .*LISTENING" >nul 2>&1
if not errorlevel 1 (
    set /a essais+=1
    if !essais! geq 8 goto :fin_ko
    ping -n 2 127.0.0.1 >nul
    goto :attente
)

:fin_ok
echo Port !PORT! libere - vous pouvez relancer le serveur.
endlocal & exit /b 0

:fin_ko
echo ATTENTION : le port !PORT! est toujours occupe apres arret force.
echo     Verifiez manuellement : netstat -ano ^| findstr :!PORT!
endlocal & exit /b 1
