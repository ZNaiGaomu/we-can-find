@echo off
chcp 65001 >nul
set PYTHONDONTWRITEBYTECODE=1
cd /d "%~dp0"

echo ==============================================================
echo   we-can-find · 添加任何来源，搜索任何信息
echo   本地访问网址: http://127.0.0.1:8000
echo ==============================================================

for /f "tokens=5" %%a in ('netstat -aon ^| findstr ":8000 " ^| findstr "LISTENING"') do (
    echo [正在重启旧版后台服务 PID: %%a ...]
    taskkill /F /PID %%a >nul 2>nul
)

start "" cmd /c "ping 127.0.0.1 -n 2 >nul & start http://127.0.0.1:8000"
python -B -m uvicorn app.main:app --host 127.0.0.1 --port 8000 --reload --reload-dir app
pause
