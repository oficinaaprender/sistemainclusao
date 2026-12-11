@echo off
title SGPI-PAPI - Sistema de Gestao da Inclusao
cd /d "%~dp0"

if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
if exist "%LOCALAPPDATA%\Programs\nodejs\node.exe" set "PATH=%LOCALAPPDATA%\Programs\nodejs;%PATH%"

if not exist "server\servidor.mjs" goto semarquivos
where node >nul 2>nul
if errorlevel 1 goto semnode

echo.
echo Iniciando o SGPI-PAPI. O navegador sera aberto automaticamente.
echo MANTENHA ESTA JANELA ABERTA enquanto usar o sistema.
echo.
node server\servidor.mjs
echo.
echo O SGPI-PAPI foi encerrado. Se apareceu algum erro acima, tire uma foto desta tela.
pause
exit /b

:semarquivos
echo.
echo Os arquivos do SGPI-PAPI nao foram encontrados nesta pasta.
echo Execute novamente o INSTALAR_SGPI.bat.
echo.
pause
exit /b

:semnode
echo.
echo O componente Node.js nao foi encontrado.
echo Execute novamente o INSTALAR_SGPI.bat, que instala o Node.js.
echo.
pause
exit /b
