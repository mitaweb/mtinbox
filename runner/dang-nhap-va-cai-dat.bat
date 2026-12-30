@echo off
chcp 65001 >nul
cd /d "%~dp0.."
echo Mo trinh duyet RIENG cho mtinbox runner (che do hien thi, khong gui gi).
echo Dang nhap Facebook thu cong, chuan bi khach / mau tin / anh trong panel, roi dong cua so.
node runner\mtinbox-runner.mjs --mode visible --dry-run --keep-open
pause
