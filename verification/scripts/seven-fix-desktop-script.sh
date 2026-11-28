#!/usr/bin/env bash
set -eu
s="$PI_SCRATCH_DIR"
p="$s/seven-fix-electron-profile"
mkdir -p "$p"/{home,appdata,localappdata,temp,data}
node_bin=$(command -v node)
cd /g/pi/PI-Desktop-seven-area-optimization-20261125
export PI_DESKTOP_E2E_ELECTRON_BIN="G:/pi/PI-Desktop-personal-recovery-20261125/node_modules/.pnpm/electron@43.6.0_supports-color@7.2.0/node_modules/electron/dist/electron.exe"
exec env -i PATH="$PATH" SystemRoot="${SYSTEMROOT:-${SystemRoot:-C:/Windows}}" WINDIR="${WINDIR:-C:/Windows}" ComSpec="${COMSPEC:-C:/Windows/System32/cmd.exe}" PATHEXT="${PATHEXT:-.COM;.EXE;.BAT;.CMD}" OS=Windows_NT TMP="$p/temp" TEMP="$p/temp" TMPDIR="$p/temp" HOME="$p/home" USERPROFILE="$p/home" APPDATA="$p/appdata" LOCALAPPDATA="$p/localappdata" XDG_CONFIG_HOME="$p/appdata" XDG_DATA_HOME="$p/localappdata" PI_DESKTOP_DATA_DIR="$p/data" PI_SCRATCH_DIR="$s" PI_DESKTOP_E2E_ELECTRON_BIN="$PI_DESKTOP_E2E_ELECTRON_BIN" NO_COLOR=1 "$node_bin" "$@"
