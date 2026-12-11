@echo off
title SGPI-PAPI - Redefinir senha
cd /d "%~dp0"
if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"
echo.
echo Redefinicao de senha do SGPI-PAPI (use somente neste computador).
echo Sera gerada uma senha temporaria, que devera ser trocada no proximo acesso.
echo.
set /p LOGIN=Digite o login do usuario (ex.: o seu login de administradora): 
if "%LOGIN%"=="" goto fim
node --disable-warning=ExperimentalWarning server\servidor.mjs --reset-password=%LOGIN%
:fim
echo.
pause
