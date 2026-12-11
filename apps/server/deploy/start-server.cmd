@echo off
rem {{TITLE}} dedicated server, {{TARGET}} build {{VERSION}}.
rem Arguments pass through to the server (start-server.cmd --help lists them). Node runtime overrides: VAST_NODE,
rem VAST_HEAP_MB (V8 old-space limit, default 4096) and VAST_SEMI_SPACE_MB (semi-space, default 32).
rem Sign-in: VAST_AUTH_ISSUER defaults to {{AUTH_ISSUER}}; VAST_AUTH_KEY (the backend's GAME_SERVER_KEY) is a
rem secret - set it in the environment or in server.env (KEY=value lines) next to this script, never on the command
rem line. VAST_AUTH=dev skips sign-in for local testing.
setlocal
cd /d "%~dp0"
if not defined VAST_ENV_FILE set "VAST_ENV_FILE=server.env"
if exist "%VAST_ENV_FILE%" for /f "usebackq eol=# tokens=1,* delims==" %%a in ("%VAST_ENV_FILE%") do set "%%a=%%b"
if not defined VAST_AUTH_ISSUER set "VAST_AUTH_ISSUER={{AUTH_ISSUER}}"
rem A published server is a production server: it refuses to start without sign-in unless NODE_ENV is set otherwise.
if not defined NODE_ENV set "NODE_ENV=production"
if not defined VAST_NODE set "VAST_NODE=node"
if not defined VAST_HEAP_MB set "VAST_HEAP_MB=4096"
if not defined VAST_SEMI_SPACE_MB set "VAST_SEMI_SPACE_MB=32"
"%VAST_NODE%" --max-old-space-size=%VAST_HEAP_MB% --max-semi-space-size=%VAST_SEMI_SPACE_MB% --enable-source-maps main.js %*
