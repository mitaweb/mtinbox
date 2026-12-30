@echo off
chcp 65001 >nul
cd /d "%~dp0.."
echo Chay mtinbox runner AN (headless), toi da 30 khach/luot, nghi 8 giay/tin,
echo toi da 150 tin/ngay, gio nghi 22:00-07:00. Nhan Ctrl+C de dung.
node runner\mtinbox-runner.mjs --mode hidden --cycles 0 --delay-sec 8 --max-per-cycle 30 --daily-cap 150
pause
