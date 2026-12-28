@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0.." || exit /b 1
set "PYTHONUTF8=1"

if /i "%~1"=="--help" goto :help
if /i "%~1"=="-h" goto :help
if "%~1"=="/?" goto :help

if defined PY set "PY=%PY:"=%"
if not defined PY if exist ".venv\Scripts\python.exe" set "PY=%CD%\.venv\Scripts\python.exe"
if not defined PY set "PY=python"
"%PY%" --version >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Python not found. Set PY to the path of python.exe.
  goto :fail
)

if /i "%~1"=="--monitor" goto :monitor
if /i "%~1"=="--prep-only" goto :prepare_only
if /i "%~1"=="--trainer-help" goto :trainer_help

"%PY%" -c "import torch; print('[env] PyTorch', torch.__version__, '|', torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU only (training will be slow)')"
if errorlevel 1 (
  echo [ERROR] Set PY to a Python environment with PyTorch installed.
  goto :fail
)
call :prepare_dataset
if errorlevel 1 goto :fail
echo [V8a] Training model. Default output is data\v8_models.
echo [V8a] Open a second CMD and run scripts\train-completer-v8.bat --monitor to follow progress.
"%PY%" scripts\train_tag_completer_v8.py --fetch-wiki %*
if errorlevel 1 goto :fail
goto :done

:prepare_only
call :prepare_dataset
if errorlevel 1 goto :fail
"%PY%" scripts\train_tag_completer_v8.py --prep-only %2 %3 %4 %5 %6 %7 %8 %9
if errorlevel 1 goto :fail
echo [DONE] Dataset and V8a wiki cache are ready.
goto :done

:prepare_dataset
setlocal
set "NO_PAUSE=1"
call scripts\train-completer.bat --prep-only
endlocal & exit /b %errorlevel%

:monitor
"%PY%" scripts\v8_train_monitor.py %2 %3 %4 %5 %6 %7 %8 %9
if errorlevel 1 goto :fail
goto :done

:trainer_help
"%PY%" scripts\train_tag_completer_v8.py --help
if errorlevel 1 goto :fail
goto :done

:help
echo Mochi V8a training
echo.
echo   scripts\train-completer-v8.bat                     Full training, 6 epochs by default
echo   scripts\train-completer-v8.bat --prep-only         Download tags, metadata, aliases and wiki pages
echo   scripts\train-completer-v8.bat --dry-run-steps 15  Try the training and export pipeline
echo   scripts\train-completer-v8.bat --monitor           Open http://127.0.0.1:8798/ after starting
echo   scripts\train-completer-v8.bat --trainer-help      See all Python training options
echo.
echo Set PY to a Python executable with PyTorch installed. NVIDIA CUDA is recommended.
echo The training output and JSON report default to data\v8_models.
echo Monitor logs default to data\v8_train_live. Pass the same --live-dir to both commands if changed.
echo See scripts\train-completer-v8.md for setup and output details.
goto :done

:fail
set "TRAIN_V8_EXIT=1"
goto :finish

:done
set "TRAIN_V8_EXIT=0"

:finish
popd
if not defined NO_PAUSE (
  if "%~1"=="" pause
)
exit /b %TRAIN_V8_EXIT%
