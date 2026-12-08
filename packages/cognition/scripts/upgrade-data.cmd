@echo off
chcp 65001 >nul
title DSHAI 数据布局升级
echo.
echo   DSHAI 数据布局升级（旧版 -^> 新版）
echo   ==================================
echo.
echo   适用：装过旧版 dsh-dshai，本地已有数据。
echo.
echo   顺序：
echo     1. 先升级插件到 0.5.0 以上
echo     2. 完全退出 DSH
echo     3. 运行本脚本
echo     4. 重新启动 DSH
echo.
echo   本脚本会先做预览，不会直接改数据；
echo   确认后再执行 --apply。
echo.
pause
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "node '%~dp0upgrade-data.mjs'"

echo.
echo   ---- 预览结束 ----
echo.
echo   如果要真正执行迁移，请输入 apply 三个字母后回车：
echo   （直接回车 = 取消）
set /p ANSWER=
if /i not "%ANSWER%"=="apply" (
  echo.
  echo   已取消，没有修改任何数据。
  pause
  exit /b 0
)

echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "node '%~dp0upgrade-data.mjs' --apply"

echo.
pause
