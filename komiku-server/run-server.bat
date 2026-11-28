@echo off
REM Jalankan komiku-server debug di port 8788. cd pakai %~dp0 supaya skrip
REM tetap benar walau folder repo dipindah/direname (sebelumnya hardcode
REM D:\project\komiku-server yang sudah tidak ada).
REM TMP/TEMP dipaksa absolut: wrapper Hermes menyuntik TMP relatif yang bikin
REM beberapa operasi filesystem gagal (sumber: build.bat / linkw.bat).
setlocal
cd /d "%~dp0"
set "TMP=C:\rusttmp"
set "TEMP=C:\rusttmp"
set "PORT=8788"
start /B "" target\debug\komiku-server.exe > server.log 2>&1
exit /b 0
