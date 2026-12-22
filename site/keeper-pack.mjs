// What goes into a keeper folder's zip besides the program and its settings: the start files and the zip writer.
// Shared by the three downloads in site/keeper.ts; no DOM here, so test/keeper-pack.test.mjs runs it.

// No ( ) blocks: a folder path like "Downloads (1)" would end one early, and %errorlevel% inside one is read too soon.
// winget's failures are negative numbers, which "if errorlevel 1" misses.
// -1978335189 / -1978335135: winget's "no newer version" / "already installed" (this window still has the old PATH).
const BAT = `@echo off
title Morph Keeper
cd /d "%~dp0"
if not exist "PROGRAM" goto unzip
if not exist "settings.json" goto unzip
where node >nul 2>nul
if %errorlevel% neq 0 goto install
node -e "process.exit(parseInt(process.versions.node)>=20?0:1)"
if %errorlevel% neq 0 goto old
node --no-deprecation PROGRAM
echo.
echo Morph Keeper stopped.
goto end
:unzip
echo Extract the zip first: right-click the zip, choose "Extract All", then open the new folder
echo and double-click "Start Morph Keeper" there.
goto end
:old
echo Your Node.js is too old: Morph Keeper needs version 20 or newer. Updating it now...
goto winget
:install
echo Morph Keeper needs Node.js, a free program. Installing it now...
:winget
where winget >nul 2>nul
if %errorlevel% neq 0 goto manual
winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
if %errorlevel% equ -1978335189 goto reopen
if %errorlevel% equ -1978335135 goto reopen
if %errorlevel% neq 0 goto manual
echo.
echo Done. Close this window and double-click "Start Morph Keeper" again.
goto end
:reopen
echo.
echo Node.js is already installed, but this window can't see the new version yet. Close this window and
echo double-click "Start Morph Keeper" again. If you see this again, restart the computer.
goto end
:manual
echo.
echo Node.js could not be installed automatically. Get the LTS version from https://nodejs.org,
echo install it, then double-click "Start Morph Keeper" again.
:end
pause
`.replace(/\n/g, "\r\n");
const SH = `#!/bin/sh
cd "$(dirname "$0")" || exit 1
[ -f PROGRAM ] || { echo "Extract the whole zip first, then start Morph Keeper from the new folder."; exit 1; }
node -e 'process.exit(parseInt(process.versions.node)>=20?0:1)' 2>/dev/null || { echo "Morph Keeper needs Node.js 20 or newer: https://nodejs.org"; exit 1; }
node --no-deprecation PROGRAM
`;
/** The start files for one keeper program: Windows, Mac (double-click) and any terminal. */
export function launchers(dir, prog) {
  const file = (name, text) => ({ name: dir + name, data: new TextEncoder().encode(text.replaceAll("PROGRAM", prog)), exec: true });
  return [file("Start Morph Keeper.bat", BAT), file("Start Morph Keeper.command", SH), file("start-morph-keeper.sh", SH)];
}

// --- minimal ZIP writer (stored, no compression) ---
const crcTable = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = (u) => { let c = 0xffffffff; for (let i = 0; i < u.length; i++) c = crcTable[(c ^ u[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
export function zip(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data), size = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
    h.setUint32(14, crc, true); h.setUint32(18, size, true); h.setUint32(22, size, true); h.setUint16(26, name.length, true);
    parts.push(h.buffer, name, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 0x0314, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
    c.setUint32(16, crc, true); c.setUint32(20, size, true); c.setUint32(24, size, true); c.setUint16(28, name.length, true);
    // made by "Unix", with each file's mode: Mac and Linux then unzip the start files as programs
    c.setUint32(38, ((0o100000 | (f.exec ? 0o755 : f.name.endsWith("-key.txt") ? 0o600 : 0o644)) << 16) >>> 0, true);
    c.setUint32(42, offset, true);
    const cu = new Uint8Array(46 + name.length); cu.set(new Uint8Array(c.buffer)); cu.set(name, 46); central.push(cu);
    offset += 30 + name.length + size;
  }
  const cdSize = central.reduce((t, c) => t + c.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cdSize, true); e.setUint32(16, offset, true);
  return new Blob([...parts, ...central, e.buffer], { type: "application/zip" });
}
