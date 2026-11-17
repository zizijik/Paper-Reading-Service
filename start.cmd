@echo off
rem 논문 대조 읽기 서버 실행 (더블클릭). 이 파일이 있는 폴더에서 실행합니다.
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules (
  echo [1/2] 처음 실행: 필요한 패키지를 설치합니다...
  call npm.cmd install || goto :err
)
if not exist dist\index.html (
  echo [2/2] 화면 파일을 빌드합니다...
  call npm.cmd run build || goto :err
)
echo.
echo 브라우저에서 http://localhost:3000 을 여세요. 이 창을 닫으면 서버가 멈춥니다.
echo.
call npm.cmd start
goto :eof
:err
echo 실행에 실패했습니다. 위 오류 메시지를 확인하세요.
pause
