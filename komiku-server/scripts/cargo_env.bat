@echo off
REM Helper: jalankan cargo dengan environment MSVC lengkap + TMP absolut.
REM Dipakai oleh agent/QA di host ini karena wrapper terminal tidak mewarisi
REM INCLUDE/LIB dari vcvars64.bat, sehingga cc-rs gagal saat kompilasi C.
setlocal EnableExtensions
call "C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" >nul 2>&1
if not exist "C:\rusttmp" mkdir "C:\rusttmp" >nul 2>&1
set "TMP=C:\rusttmp"
set "TEMP=C:\rusttmp"
cd /d "%~dp0.."
cargo %*
exit /b %ERRORLEVEL%
