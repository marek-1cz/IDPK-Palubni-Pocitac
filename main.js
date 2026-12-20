const { app, BrowserWindow, ipcMain, protocol, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const readline = require('readline');
const http = require('http');
const { exec, execFile } = require('child_process');
const log = require('electron-log');
const extract = require('extract-zip');
const https = require('https');
const os = require('os');
const zlib = require('zlib');

// Zamezení chyb "Unable to move the cache" / "Gpu Cache Creation failed"
app.commandLine.appendSwitch('disable-gpu-cache');
app.commandLine.appendSwitch('disable-http-cache');
app.commandLine.appendSwitch('disable-disk-cache');

log.info('App starting...');

function _escapeHtmlMain(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function _safeRouteFilenameBase(id) {
    return path.basename(String(id || '').trim()).replace(/\.\.+/g, '_').replace(/[^a-zA-Z0-9_.-\u00C0-\u024F ]/g, '_');
}

function _createZipBuffer(entries) {
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        crcTable[n] = c >>> 0;
    }
    const crc32 = (buf) => {
        let c = 0xFFFFFFFF;
        for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
        return (c ^ 0xFFFFFFFF) >>> 0;
    };
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const ent of entries) {
        const nameBuf = Buffer.from(String(ent.name).replace(/\\/g, '/'), 'utf8');
        const rawBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data || ''), 'utf8');
        const compBuf = zlib.deflateRawSync(rawBuf);
        const crc = crc32(rawBuf);

        const lh = Buffer.alloc(30);
        lh.writeUInt32LE(0x04034B50, 0);
        lh.writeUInt16LE(20, 4);
        lh.writeUInt16LE(0x0800, 6);
        lh.writeUInt16LE(8, 8);
        lh.writeUInt16LE(0, 10);
        lh.writeUInt16LE(0, 12);
        lh.writeUInt32LE(crc, 14);
        lh.writeUInt32LE(compBuf.length, 18);
        lh.writeUInt32LE(rawBuf.length, 22);
        lh.writeUInt16LE(nameBuf.length, 26);
        lh.writeUInt16LE(0, 28);
        localParts.push(lh, nameBuf, compBuf);

        const cd = Buffer.alloc(46);
        cd.writeUInt32LE(0x02014B50, 0);
        cd.writeUInt16LE(20, 4);
        cd.writeUInt16LE(20, 6);
        cd.writeUInt16LE(0x0800, 8);
        cd.writeUInt16LE(8, 10);
        cd.writeUInt16LE(0, 12);
        cd.writeUInt16LE(0, 14);
        cd.writeUInt32LE(crc, 16);
        cd.writeUInt32LE(compBuf.length, 20);
        cd.writeUInt32LE(rawBuf.length, 24);
        cd.writeUInt16LE(nameBuf.length, 28);
        cd.writeUInt16LE(0, 30);
        cd.writeUInt16LE(0, 32);
        cd.writeUInt16LE(0, 34);
        cd.writeUInt16LE(0, 36);
        cd.writeUInt32LE(0, 38);
        cd.writeUInt32LE(offset, 42);
        centralParts.push(cd, nameBuf);

        offset += lh.length + nameBuf.length + compBuf.length;
    }
    const cdSize = centralParts.reduce((s, b) => s + b.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054B50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);
    return Buffer.concat([...localParts, ...centralParts, eocd]);
}

process.on('uncaughtException', (error) => {
    console.error('Kritická chyba (Aplikace nespadne):', error);
    if (debugWindow) debugWindow.webContents.send('new-log', `[CRITICAL ERROR] ${error.message}`);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('Neošetřený Promise:', reason);
    if (debugWindow) debugWindow.webContents.send('new-log', `[PROMISE ERROR] ${reason}`);
});

let controllerWindow;
let panelWindow;
let debugWindow;
let stopWindow;
let announcementWindow = null;

let currentStopState = false;

const PATH_EXE = path.dirname(process.execPath);
const PATH_DEV = __dirname;
// Cesta k permanentním uživatelským datům (nepřepsána updatem)
const PATH_USERDATA = path.join(process.env.APPDATA || os.homedir(), 'idpk-palubni-pocitac', 'userdata');
const CUSTOM_ROUTES_CACHE = new Map();
const _RESOLVED_GTFS_JSON_CACHE = new Map();
const _CUSTOM_GENERAL_SOUNDS_BY_ROUTE = new Map();
try {
    const fsRef = require('fs');
    const customDataPath = path.join(PATH_USERDATA, 'data');
    if (!fsRef.existsSync(customDataPath)) fsRef.mkdirSync(customDataPath, { recursive: true });

    const sablonaPath = path.join(customDataPath, '_sablona_vlastni_linky.json');
    if (!fsRef.existsSync(sablonaPath)) {
        const sablona = [
            {
                "spoj": 1,
                "zastavky": [
                    { "name": "Plzeň, Terminál Hlavní nádraží", "zone": "001", "time": "12:00" },
                    { "name": "Plzeň, Mrakodrap", "zone": "001", "time": "12:05" },
                    { "name": "Plzeň, Náměstí Republiky", "zone": "001", "time": "12:10" }
                ]
            }
        ];
        fsRef.writeFileSync(sablonaPath, JSON.stringify(sablona, null, 4));
    }
} catch (e) { }

const cleanStr = (s) => (s === null || s === undefined) ? "" : String(s).replace(/["'\r\n]+/g, '').trim();

function shortenStopName(stopName) {
    return formatStopForDisplay(stopName);
}

function getUniversalPath(folder, filename) {
    // 0. Priorita: uživatelská data (zvuky, obraz, linky) – NIKDY nepřepsáno updatem
    let p_user = path.join(PATH_USERDATA, folder, filename);
    if (fs.existsSync(p_user)) return p_user;

    // 1. Zkontrolujeme userData složku Electronu (pro stažená GTFS data)
    let p0 = path.join(app.getPath('userData'), folder, filename);
    if (fs.existsSync(p0)) return p0;

    // 2. Zkontrolujeme složku vedle EXE
    let p1 = path.join(PATH_EXE, folder, filename);
    if (fs.existsSync(p1)) return p1;

    // 3. Zkontrolujeme vývojářskou složku
    let p2 = path.join(PATH_DEV, folder, filename);
    if (fs.existsSync(p2)) return p2;

    // 4. Zkontrolujeme resources (zabalené)
    let p3 = path.join(process.resourcesPath, folder, filename);
    if (fs.existsSync(p3)) return p3;

    return null;
}

function getUnlockedCustomRoutes() {
    let customRoutes = new Set();
    // Skenujeme userdata/linky (priorita), pak vedle EXE a ve vývojářské složce
    let dirsToScan = [
        path.join(PATH_USERDATA, 'linky'),
        path.join(PATH_EXE, 'linky'),
        path.join(PATH_DEV, 'linky')
    ];
    dirsToScan.forEach(dir => {
        if (fs.existsSync(dir)) {
            let files = fs.readdirSync(dir);
            files.filter(f => f.endsWith('.txt')).forEach(f => {
                try {
                    let content = fs.readFileSync(path.join(dir, f), 'utf-8');
                    let match = content.match(/Linka:\s*["']?([^"'\r\n]+)["']?/i);
                    if (match && match[1]) {
                        customRoutes.add(match[1].trim());
                    }
                } catch (e) { console.error(e); }
            });
        }
    });
    return customRoutes;
}

const _JSON_IGNORED_FILES = new Set([
    'stop_importance', 'via_priority', 'zones_override',
    'gtfs_version', 'build_info', 'cached_launcher_state', 'config',
    '_sablona_vlastni_linky'
]);

function getJsonRouteId(shortName, allowNumFallback = true) {
    if (!shortName) return null;
    const clean = _safeRouteFilenameBase(String(shortName).trim());
    if (!clean || _JSON_IGNORED_FILES.has(clean)) return null;

    // Pokud jde o oficiální GTFS ID (např. 400621 nebo L400621), nepřepisovat vlastní linkou podle čísla
    const looksLikeOfficialGtfsId = /^L?\d{5,}$/i.test(clean);

    // 1. Přímá shoda názvu souboru
    let p = getUniversalPath('data', `${clean}.json`);
    if (p && fs.existsSync(p)) return clean;

    const scanDirs = [
        path.join(PATH_USERDATA, 'data'),
        path.join(PATH_EXE, 'data'),
        path.join(PATH_DEV, 'data'),
        path.join(process.resourcesPath || '', 'data'),
        path.join(app.getPath('userData'), 'data')
    ].filter(Boolean);

    // 2. Přesná shoda base názvu souboru nebo parsed.id
    for (const dir of scanDirs) {
        if (!fs.existsSync(dir)) continue;
        try {
            const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
            for (const f of files) {
                const base = f.replace('.json', '');
                if (_JSON_IGNORED_FILES.has(base) || base.startsWith('_')) continue;
                if (base === clean) return base;
                try {
                    const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
                    if (parsed && typeof parsed === 'object' && String(parsed.id || '') === clean) {
                        return base;
                    }
                } catch (_) { }
            }
        } catch (_) { }
    }

    // 3. Fallback podle krátkého čísla jen pro ne-GTFS ID (např. při zadání přes linkospoj nebo ruční linku)
    if (allowNumFallback && !looksLikeOfficialGtfsId) {
        let numStr = clean.replace(/\D/g, '').replace(/^0+/, '');
        if (numStr) {
            let pNum = getUniversalPath('data', `${numStr}.json`);
            if (pNum && fs.existsSync(pNum)) return numStr;
        }
        for (const dir of scanDirs) {
            if (!fs.existsSync(dir)) continue;
            try {
                const files = fs.readdirSync(dir).filter(f => f.endsWith('.json'));
                for (const f of files) {
                    const base = f.replace('.json', '');
                    if (_JSON_IGNORED_FILES.has(base) || base.startsWith('_')) continue;
                    try {
                        const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
                        const isUserOrComm = Boolean(parsed && typeof parsed === 'object' && (parsed.is_custom || parsed.source === 'comm' || parsed.source === 'manual' || parsed.type === 'fiktivni' || base.startsWith('user_') || base.startsWith('comm_')));
                        if (isUserOrComm && (String(parsed.num) === clean || (numStr && String(parsed.num) === numStr))) {
                            return base;
                        }
                    } catch (_) { }
                }
            } catch (_) { }
        }
    }
    return null;
}

function loadWindowFile(window, filename, options) {
    const externalPath = path.join(PATH_EXE, filename);
    if (app.isPackaged && fs.existsSync(externalPath)) {
        window.loadFile(externalPath, options);
    } else {
        window.loadFile(path.join(__dirname, filename), options);
    }
}

function initExternalFolders() {
    console.log("Info: Složka data se prohledává dynamicky.");
}

function _resolveWindowsHwidSilent(prefix = 'UNKNOWN-HWID-') {
    const isValid = (s) => {
        const v = String(s || '').trim();
        return v.length >= 8 && !/^([F0-]+|UUID)$/i.test(v);
    };
    return new Promise((resolve) => {
        if (process.platform !== 'win32') {
            return resolve(prefix + Math.random().toString(36).substr(2, 9));
        }
        const psExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const psCmd = "$u=(Get-CimInstance Win32_ComputerSystemProduct -ErrorAction SilentlyContinue).UUID; if(-not $u -or $u -match '^[F0-]+$'){$u=(Get-ItemProperty -Path 'HKLM:\\SOFTWARE\\Microsoft\\Cryptography' -ErrorAction SilentlyContinue).MachineGuid}; $u";
        execFile(psExe, ['-NoProfile', '-WindowStyle', 'Hidden', '-NonInteractive', '-Command', psCmd], { windowsHide: true, timeout: 2500 }, (err, stdout) => {
            if (!err && stdout) {
                const hit = stdout.split(/\r?\n/).map(x => x.trim()).find(isValid);
                if (hit) return resolve(hit);
            }
            const regExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
            execFile(regExe, ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { windowsHide: true, timeout: 2000 }, (rErr, rOut) => {
                if (!rErr && rOut) {
                    const m = rOut.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
                    if (m && isValid(m[1])) return resolve(m[1].trim());
                }
                resolve(prefix + Math.random().toString(36).substr(2, 9));
            });
        });
    });
}

ipcMain.handle('get-hwid', async () => {
    return await _resolveWindowsHwidSilent('UNKNOWN-HWID-');
});

ipcMain.handle('purge-custom-route-cache', async (event, { lineNum, id } = {}) => {
    try {
        if (!lineNum && !id) {
            CUSTOM_ROUTES_CACHE.clear();
            _RESOLVED_GTFS_JSON_CACHE.clear();
            _CUSTOM_GENERAL_SOUNDS_BY_ROUTE.clear();
        } else {
            if (id) {
                CUSTOM_ROUTES_CACHE.delete(String(id));
                _RESOLVED_GTFS_JSON_CACHE.delete(String(id));
                _CUSTOM_GENERAL_SOUNDS_BY_ROUTE.delete(String(id));
            }
            if (lineNum) {
                const cleanStr = String(lineNum).trim();
                for (const [k, v] of CUSTOM_ROUTES_CACHE.entries()) {
                    if (v && (v.lineNum === cleanStr || String(k).includes(cleanStr))) {
                        CUSTOM_ROUTES_CACHE.delete(k);
                    }
                }
                for (const k of _RESOLVED_GTFS_JSON_CACHE.keys()) {
                    if (String(k).includes(cleanStr)) {
                        _RESOLVED_GTFS_JSON_CACHE.delete(k);
                    }
                }
                for (const k of _CUSTOM_GENERAL_SOUNDS_BY_ROUTE.keys()) {
                    if (String(k) === cleanStr || String(k).includes(cleanStr)) {
                        _CUSTOM_GENERAL_SOUNDS_BY_ROUTE.delete(k);
                    }
                }
            }
        }
        return { success: true };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

function createDebugWindow() {
    debugWindow = new BrowserWindow({
        width: 600, height: 400, title: "Diagnostický Log OIS IDPK V1.6.3", autoHideMenuBar: true,
        webPreferences: { nodeIntegration: true, contextIsolation: false }
    });
    loadWindowFile(debugWindow, 'diagnostika.html');
    debugWindow.on('closed', () => { debugWindow = null; });
}

ipcMain.on('open-stop-window', () => {
    if (stopWindow) { stopWindow.focus(); return; }
    stopWindow = new BrowserWindow({
        width: 800, height: 400, title: "Znamení k zastavení", autoHideMenuBar: true, backgroundColor: '#000000',
        webPreferences: { nodeIntegration: true, contextIsolation: false }
    });
    loadWindowFile(stopWindow, 'stop.html');
    stopWindow.on('closed', () => { stopWindow = null; });
});

ipcMain.on('request-stop-state', (event) => { event.reply('update-stop-state', currentStopState); });
ipcMain.on('broadcast-stop-state', (event, isStopPressed) => {
    currentStopState = isStopPressed;
    if (stopWindow) { stopWindow.webContents.send('update-stop-state', isStopPressed); }
});

function closeAllGameWindows() {
    const keep = launcherWindow;
    BrowserWindow.getAllWindows().forEach(w => {
        if (w && !w.isDestroyed() && w !== keep) {
            try { w.removeAllListeners('closed'); } catch (_) {}
            try { w.close(); } catch (_) {}
        }
    });
    controllerWindow = null;
    panelWindow = null;
    stopWindow = null;
    debugWindow = null;
    announcementWindow = null;
}

function createController() {
    controllerWindow = new BrowserWindow({
        width: 380, height: 750, resizable: false, autoHideMenuBar: true, title: "OIS IDPK V1.6.3",
        webPreferences: { nodeIntegration: true, contextIsolation: false, autoplayPolicy: 'no-user-gesture-required', webSecurity: false },
        icon: path.join(__dirname, 'icon.ico')
    });
    loadWindowFile(controllerWindow, 'ovladac.html');
    controllerWindow.on('closed', () => {
        closeAllGameWindows();
        if (pendingStatsPromise || _quitStatsFlushed) {
            app.quit();
        } else {
            // Krátké zpoždění, aby stihla dorazit IPC zpráva save-stats-on-close z beforeunload
            setTimeout(() => app.quit(), 250);
        }
    });
}

// resize-controller byl odstraněn – nastavení nyní používá overlay, ne zvětšení okna



ipcMain.on('open-panel-window', () => {
    if (panelWindow) return;
    panelWindow = new BrowserWindow({
        width: 1200, height: 800, autoHideMenuBar: true, frame: true, title: "Informační Panel",
        webPreferences: { nodeIntegration: true, contextIsolation: false, autoplayPolicy: 'no-user-gesture-required', webSecurity: false },
        icon: path.join(__dirname, 'icon.ico')
    });
    loadWindowFile(panelWindow, 'panel.html');
    panelWindow.maximize();
    panelWindow.on('closed', () => { panelWindow = null; });
});

ipcMain.on('check-announcements', async (event, data) => {
    try {
        const discord_id = data.discord_id;
        const app_id = data.app_id;
        if (!discord_id) return;

        const response = await fetch('https://datacorebot.koyeb.app/api/get_messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ discord_id: discord_id, app_id: app_id })
        });
        const resData = await response.json();

        if (resData.messages && resData.messages.length > 0) {
            showNextAnnouncement(resData.messages, 0, discord_id);
        }
    } catch (e) {
        console.error("Chyba při stahování oznámení: ", e);
    }
});

function showNextAnnouncement(messages, index, discord_id) {
    if (index >= messages.length) return;

    if (announcementWindow) {
        announcementWindow.close();
        announcementWindow = null;
    }

    const msg = messages[index];

    announcementWindow = new BrowserWindow({
        width: 500, height: 400,
        frame: false, transparent: true, alwaysOnTop: true, center: true, resizable: false,
        webPreferences: { nodeIntegration: true, contextIsolation: false }
    });

    let btnHtml = '';
    const rawLink = String(msg.link_url || '').trim();
    const safeHref = /^https?:\/\//i.test(rawLink) ? _escapeHtmlMain(rawLink) : '';
    if (safeHref) {
        btnHtml = `<a href="#" id="ann-link-btn" data-url="${safeHref}" style="display:inline-block; padding:10px 20px; background:#38bdf8; color:#000; font-weight:bold; text-decoration:none; border-radius:5px; margin-bottom:10px; width:100%; box-sizing:border-box;">Otevřít odkaz</a>`;
    }
    const safeTitle = _escapeHtmlMain(msg.title || 'Oznámení');
    const safeContent = _escapeHtmlMain(msg.content || '').replace(/\n/g, '<br>');
    const safeMsgId = _escapeHtmlMain(msg.id || '');

    const htmlContent = `
    <html>
    <head>
        <meta charset="UTF-8">
        <style>
            body { font-family: 'Segoe UI', sans-serif; background: transparent; margin: 0; overflow: hidden; display: flex; justify-content: center; align-items: center; height: 100vh; }
            .box { background: #0f172a; border: 2px solid #38bdf8; border-radius: 15px; width: 90%; height: 90%; display: flex; flex-direction: column; color: white; box-shadow: 0 10px 30px rgba(0,0,0,0.8); }
            .header { background: #1e293b; padding: 15px; text-align: center; border-radius: 13px 13px 0 0; border-bottom: 2px solid #38bdf8; font-size: 20px; font-weight: 900; text-transform: uppercase; color: #38bdf8; letter-spacing: 1px; }
            .content { padding: 20px; flex-grow: 1; overflow-y: auto; font-size: 15px; line-height: 1.5; text-align: center; }
            .footer { padding: 15px; background: #1e293b; border-radius: 0 0 13px 13px; text-align: center; }
            .close-btn { display:inline-block; width:100%; padding:10px; background:#ef4444; color:white; font-weight:bold; text-decoration:none; border-radius:5px; box-sizing:border-box; cursor:pointer; text-transform:uppercase; border:none; }
            .close-btn:hover { background: #dc2626; }
            ::-webkit-scrollbar { width: 8px; }
            ::-webkit-scrollbar-thumb { background: #38bdf8; border-radius: 4px; }
        </style>
    </head>
    <body>
        <div class="box">
            <div class="header">${safeTitle}</div>
            <div class="content">${safeContent}</div>
            <div class="footer">
                ${btnHtml}
                <button class="close-btn" id="ann-close-btn">Zavřít oznámení</button>
            </div>
        </div>
        <script>
            (function() {
                var lb = document.getElementById('ann-link-btn');
                if (lb) lb.addEventListener('click', function(e) {
                    e.preventDefault();
                    var u = lb.getAttribute('data-url') || '';
                    if (/^https?:\/\//i.test(u)) require('electron').shell.openExternal(u);
                });
                var cb = document.getElementById('ann-close-btn');
                if (cb) cb.addEventListener('click', function() {
                    require('electron').ipcRenderer.send('close-announcement', { id: ${JSON.stringify(safeMsgId)}, index: ${Number(index) || 0} });
                });
            })();
        </script>
    </body>
    </html>
    `;

    announcementWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(htmlContent));

    ipcMain.once('close-announcement', (e, data) => {
        if (announcementWindow) {
            announcementWindow.close();
            announcementWindow = null;
        }

        fetch('https://datacorebot.koyeb.app/api/mark_message_read', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ discord_id: discord_id, message_id: msg.id })
        }).catch(() => { });

        showNextAnnouncement(messages, index + 1, discord_id);
    });
}

ipcMain.on('debug-log', (event, msg) => { console.log(msg); if (debugWindow) debugWindow.webContents.send('new-log', msg); });
ipcMain.on('forward-key-to-controller', (event, key) => { if (controllerWindow) controllerWindow.webContents.send('trigger-key-action', key); });
ipcMain.on('update-panel-data', (event, data) => { if (panelWindow) panelWindow.webContents.send('update-panel-data', data); });
ipcMain.on('update-time-delay', (event, data) => { if (panelWindow) panelWindow.webContents.send('update-time-delay', data); });
ipcMain.on('reset-panel', () => { if (panelWindow) panelWindow.webContents.send('reset-panel-ui'); });
ipcMain.on('reload-panel-window', () => { if (panelWindow) panelWindow.reload(); });
ipcMain.on('panel-boot', () => { if (panelWindow) panelWindow.webContents.send('show-boot-screen'); });
ipcMain.on('panel-idle', () => { if (panelWindow) panelWindow.webContents.send('reset-panel-ui'); });
function sendStatsToBackend(data) {
    return new Promise((resolve) => {
        try {
            if (!data || !data.line) return resolve();
            const lStr = String(data.line).trim();
            if (lStr.startsWith('user_') || lStr.startsWith('comm_') || lStr.includes(':::') || lStr.includes('1794516125535') || lStr.includes('user_732')) {
                return resolve();
            }
            const payload = JSON.stringify(data);
            const req = https.request('https://datacorebot.koyeb.app/api/submit_stats', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload)
                },
                timeout: 3500
            }, (res) => {
                res.resume();
                log.info(`[STATS] Server odpověděl HTTP ${res.statusCode} pro linku ${data.line} (${(data.stops || []).length} zastávek)`);
                resolve();
            });
            req.on('error', (err) => { log.warn('[STATS] Chyba odeslání:', err && err.message); resolve(); });
            req.on('timeout', () => { log.warn('[STATS] Timeout odeslání statistik'); req.destroy(); resolve(); });
            req.write(payload);
            req.end();
        } catch (e) {
            resolve();
        }
    });
}

let pendingStatsPromise = null;
let _quitStatsFlushed = false;

ipcMain.on('save-stats-on-close', (event, data) => {
    if (data && data.line && data.stops && data.stops.length > 0) {
        _quitStatsFlushed = false;
        pendingStatsPromise = sendStatsToBackend(data).finally(() => { _quitStatsFlushed = true; });
    }
});

ipcMain.on('quit-app', async (event, data) => {
    try {
        if (data && data.line && data.stops && data.stops.length > 0) {
            await sendStatsToBackend(data);
        } else if (pendingStatsPromise) {
            await Promise.race([pendingStatsPromise, new Promise(r => setTimeout(r, 2000))]);
        }
    } catch (e) { }
    _quitStatsFlushed = true;
    app.quit();
});

app.on('before-quit', (e) => {
    if (_quitStatsFlushed || !pendingStatsPromise) return;
    e.preventDefault();
    Promise.race([pendingStatsPromise, new Promise(r => setTimeout(r, 2000))])
        .catch(() => { })
        .finally(() => {
            _quitStatsFlushed = true;
            app.quit();
        });
});
ipcMain.on('relaunch-app', () => { app.relaunch(); app.exit(); });
ipcMain.on('install-launcher-update', (event, installerPath) => {
    try {
        const { spawn } = require('child_process');
        if (!installerPath || typeof installerPath !== 'string') return;
        const resolvedInstaller = path.resolve(installerPath);
        const resolvedTmp = path.resolve(os.tmpdir());
        if (!resolvedInstaller.toLowerCase().startsWith(resolvedTmp.toLowerCase() + path.sep) || !resolvedInstaller.toLowerCase().endsWith('.exe')) {
            console.error('[install-launcher-update] Neplatná cesta instalátoru:', installerPath);
            return;
        }
        if (!fs.existsSync(resolvedInstaller)) {
            console.error('[install-launcher-update] Soubor instalátoru neexistuje:', resolvedInstaller);
            return;
        }

        const stat = fs.statSync(resolvedInstaller);
        if (stat.size < 5000000) {
            console.error('[install-launcher-update] Instalátor je neúplný nebo poškozený (velikost: ' + stat.size + ' B):', resolvedInstaller);
            try { fs.unlinkSync(resolvedInstaller); } catch (_) { }
            return;
        }

        const escVbs = (s) => String(s).replace(/"/g, '""');
        const vbsScriptPath = path.join(resolvedTmp, `idpk_updater_${Date.now()}.vbs`);
        const setupTargetExePrimary = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'IDPK Launcher', 'IDPK Launcher.exe');
        const setupTargetExeLegacy = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'idpk-launcher', 'IDPK Launcher.exe');
        const currentDirExe = !process.execPath.toLowerCase().includes('\\temp\\') ? process.execPath : setupTargetExePrimary;
        const portableExe = (process.env.PORTABLE_EXECUTABLE_FILE && !process.env.PORTABLE_EXECUTABLE_FILE.toLowerCase().includes('dist-launcher'))
            ? path.resolve(process.env.PORTABLE_EXECUTABLE_FILE)
            : '';
        // Odstranit případné staré .bat skripty v %TEMP%, aby už nikdy nemohly vyskočit
        try {
            for (const f of fs.readdirSync(resolvedTmp)) {
                if (/^idpk_updater_.*\.bat$/i.test(f)) {
                    try { fs.unlinkSync(path.join(resolvedTmp, f)); } catch (_) { }
                }
            }
        } catch (_) { }
        const vbsScript = [
            'Option Explicit',
            'Dim sh, fso, inst, currentExe, setupExe, setupLegacy, portableExe, wmi, procs, i, beforeMtime, afterMtime, launchTarget, exeName',
            'Set sh = CreateObject("WScript.Shell")',
            'Set fso = CreateObject("Scripting.FileSystemObject")',
            `inst = "${escVbs(resolvedInstaller)}"`,
            `currentExe = "${escVbs(currentDirExe)}"`,
            `setupExe = "${escVbs(setupTargetExePrimary)}"`,
            `setupLegacy = "${escVbs(setupTargetExeLegacy)}"`,
            `portableExe = "${escVbs(portableExe)}"`,
            `exeName = "${escVbs(path.basename(process.execPath))}"`,
            'On Error Resume Next',
            'Set wmi = GetObject("winmgmts:\\\\.\\root\\cimv2")',
            'If IsObject(wmi) Then',
            '    For i = 1 To 40',
            '        Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name = \'" & exeName & "\'")',
            '        If procs.Count = 0 Then Exit For',
            '        WScript.Sleep 300',
            '    Next',
            'End If',
            'WScript.Sleep 400',
            'beforeMtime = ""',
            'If setupExe <> "" And fso.FileExists(setupExe) Then beforeMtime = CStr(fso.GetFile(setupExe).DateLastModified)',
            'If fso.FileExists(inst) Then',
            '    sh.Run """" & inst & """ /S", 0, True',
            'End If',
            'WScript.Sleep 800',
            'afterMtime = ""',
            'If setupExe <> "" And fso.FileExists(setupExe) Then afterMtime = CStr(fso.GetFile(setupExe).DateLastModified)',
            'If Not fso.FileExists(setupExe) And fso.FileExists(setupLegacy) Then setupExe = setupLegacy',
            'launchTarget = currentExe',
            'If setupExe <> "" And fso.FileExists(setupExe) Then',
            '    launchTarget = setupExe',
            '    If portableExe <> "" And LCase(portableExe) <> LCase(setupExe) And fso.FileExists(portableExe) And afterMtime <> "" And (beforeMtime = "" Or afterMtime <> beforeMtime) Then',
            '        fso.DeleteFile portableExe, True',
            '    End If',
            'ElseIf portableExe <> "" And fso.FileExists(inst) Then',
            '    fso.CopyFile inst, portableExe, True',
            '    launchTarget = portableExe',
            'End If',
            'exeName = fso.GetFileName(launchTarget)',
            'Set procs = wmi.ExecQuery("SELECT ProcessId FROM Win32_Process WHERE Name = \'" & exeName & "\'")',
            'If Not IsObject(procs) Or procs.Count = 0 Then',
            '    If fso.FileExists(launchTarget) Then sh.Run """" & launchTarget & """", 1, False',
            'End If',
            'If fso.FileExists(inst) Then fso.DeleteFile inst, True',
            'If fso.FileExists(WScript.ScriptFullName) Then fso.DeleteFile WScript.ScriptFullName, True'
        ].join('\r\n');
        fs.writeFileSync(vbsScriptPath, vbsScript, 'utf8');

        const wscriptExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
        const child = spawn(wscriptExe, ['//B', '//Nologo', vbsScriptPath], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true
        });
        child.unref();

        if (launcherWindow && !launcherWindow.isDestroyed()) {
            try { launcherWindow.hide(); } catch (_) { }
        }
        setTimeout(() => { app.exit(0); }, 150);
    } catch (e) {
        console.error('Error starting launcher updater:', e);
    }
});
ipcMain.on('minimize-app', () => {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
        launcherWindow.minimize();
    }
    // Also support minimizing controller if that sends it
    if (controllerWindow && !controllerWindow.isDestroyed() && !launcherWindow) {
        controllerWindow.minimize();
    }
});
ipcMain.on('fallback-to-launcher', () => {
    closeAllGameWindows();
    createLauncher();
});
let _lastUdOpen = 0;
ipcMain.on('open-userdata-folder', () => {
    const now = Date.now();
    if (now - _lastUdOpen < 1000) return;
    _lastUdOpen = now;
    const udPath = path.join(process.env.APPDATA || os.homedir(), 'idpk-palubni-pocitac', 'userdata');
    if (!fs.existsSync(udPath)) fs.mkdirSync(udPath, { recursive: true });
    require('electron').shell.openPath(udPath);
});

function getDataFilePath(filename) { return getUniversalPath('data', filename) || path.join(__dirname, 'data', filename); }

ipcMain.handle('get-link-files', async () => {
    try {
        const routeNameMap = new Map();
        try {
            await ensureGtfsCache();
            if (idpkDb) {
                let stmt = idpkDb.prepare("SELECT route_short_name, route_long_name FROM routes WHERE (route_type = '3' OR route_type = 3)");
                while (stmt.step()) {
                    let row = stmt.getAsObject();
                    let rShort = cleanStr(row.route_short_name);
                    let rLong = cleanStr(row.route_long_name);

                    if (rLong) {
                        rLong = rLong.trim().replace(/\s*-\s*/g, ' - ').replace(/,([^\s])/g, ', $1');
                        if (rLong === rLong.toUpperCase() && /[A-ZĚŠČŘŽÝÁÍÉÓÚŮĎŤŇ]{4,}/.test(rLong)) {
                            const lowerWords = new Set(['nad', 'pod', 'před', 'za', 'u', 'v', 've', 'na', 'k', 'ke', 's', 'se', 'z', 'ze', 'do', 'od', 'při', 'o', 'pro', 'žel.', 'st.', 'nem.', 'nám.', 'obú']);
                            rLong = rLong.toLowerCase().replace(/(^|[\s\-\/,.:;()]+)([a-zěščřžýáíéóúůďťň]+)/g, (m, sep, word, offset) => {
                                if (offset > 0 && lowerWords.has(word)) return sep + word;
                                return sep + word.charAt(0).toUpperCase() + word.slice(1);
                            });
                        } else {
                            rLong = rLong.charAt(0).toUpperCase() + rLong.slice(1);
                        }
                    }

                    if (rShort) {
                        let cleanNum = rShort.replace(/\D/g, '');
                        if (cleanNum) {
                            let unpadded = cleanNum.replace(/^0+/, '');
                            if (unpadded) routeNameMap.set(unpadded, rLong);
                            routeNameMap.set(cleanNum, rLong);
                            if (cleanNum.length > 3) {
                                let last3 = cleanNum.slice(-3).replace(/^0+/, '');
                                if (last3) routeNameMap.set(last3, rLong);
                            }
                        }
                        routeNameMap.set(rShort, rLong);
                    }
                }
                stmt.free();
            }
        } catch (e) { console.error(e); }

        let files = new Set();
        function processDir(dir) {
            if (!fs.existsSync(dir)) return;
            let fileList = fs.readdirSync(dir).filter(f => f.endsWith('.txt'));
            fileList.forEach(f => {
                let name = f.replace('.txt', '');
                let routeNum = name.replace(/\D/g, ''); // Extract just the number e.g. 739
                let dest = routeNameMap.get(routeNum) || routeNameMap.get(routeNum.replace(/^0+/, '')) || "";

                // Pokud ještě není cíl nalezen z GTFS mapy, zkusit přečíst metadata z JSON souboru nebo ze samotného .txt
                if (!dest) {
                    try {
                        const customDataDir = path.join(PATH_USERDATA, 'data');
                        const candidateJsonFiles = [
                            f.replace('.txt', '.json'),
                            `user_${routeNum}.json`,
                            `comm_${routeNum}.json`
                        ];
                        for (const cj of candidateJsonFiles) {
                            const jp = path.join(customDataDir, cj);
                            if (fs.existsSync(jp)) {
                                const parsed = JSON.parse(fs.readFileSync(jp, 'utf8'));
                                if (parsed && (parsed.name || parsed.nazev || parsed.smer)) {
                                    dest = parsed.name || parsed.nazev || parsed.smer;
                                    break;
                                }
                            }
                        }
                    } catch (_) { }
                }

                let sourceTag = '';
                const lowName = name.toLowerCase();
                if (lowName.startsWith('comm_')) sourceTag = 'KOMUNITA';
                else if (lowName.includes('_custom') || lowName.startsWith('user_')) sourceTag = 'VLASTNÍ';
                try {
                    const content = fs.readFileSync(path.join(dir, f), 'utf8');
                    const lines = content.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
                    let firstStop = '';
                    let lastStop = '';
                    let inStops = false;
                    for (const line of lines) {
                        if (/^Zdroj:/i.test(line)) {
                            const srcVal = line.replace(/^Zdroj:/i, '').trim().toUpperCase();
                            if (srcVal.includes('KOMUNIT')) sourceTag = 'KOMUNITA';
                            else if (srcVal.includes('VLASTN')) sourceTag = 'VLASTNÍ';
                        } else if (/^(Linka|Linkospoj):/i.test(line)) {
                            const lv = line.replace(/^(Linka|Linkospoj):/i, '').trim().toLowerCase();
                            if (lv.startsWith('comm_') && !sourceTag) sourceTag = 'KOMUNITA';
                            else if (lv.startsWith('user_') && !sourceTag) sourceTag = 'VLASTNÍ';
                        }
                        if (!dest && /^(směr|smer|trasa|název|nazev):/i.test(line)) {
                            dest = line.replace(/^(směr|smer|trasa|název|nazev):/i, '').trim();
                        }
                        if (line.toLowerCase().startsWith('spoje:')) {
                            inStops = false;
                            continue;
                        }
                        if (line.toLowerCase().startsWith('zastávky:') || line.toLowerCase().startsWith('zastavky:')) {
                            inStops = true;
                            continue;
                        }
                        if (!dest && inStops && line.includes('=')) {
                            const stopName = line.split('=')[0].trim();
                            if (!firstStop) firstStop = stopName;
                            lastStop = stopName;
                        }
                    }
                    if (!dest && firstStop) {
                        dest = (lastStop && lastStop !== firstStop) ? `${firstStop} → ${lastStop}` : firstStop;
                    }
                } catch (_) { }

                // Vždy přednostně zobrazit celou trasu odkud → kam
                if (firstStop && lastStop && firstStop !== lastStop) {
                    dest = `${firstStop} → ${lastStop}`;
                } else if (firstStop) {
                    dest = firstStop;
                }

                // Bezpečnostní pojistka: název nikdy nesmí zůstat prázdný
                if (!dest) {
                    const cleanBadge = name.replace(/_custom|_auto|-beta/gi, '').replace(/^comm_/i, '').trim();
                    dest = `Linka ${cleanBadge || routeNum || 'IDPK'}`;
                }

                files.add(sourceTag ? `${name} | ${dest} | ${sourceTag}` : `${name} | ${dest}`);
            });
        }
        processDir(path.join(PATH_USERDATA, 'linky'));
        processDir(path.join(PATH_EXE, 'linky'));
        processDir(path.join(PATH_DEV, 'linky'));
        processDir(path.join(process.resourcesPath, 'linky'));
        return Array.from(files).sort();
    } catch (error) { return []; }
});

ipcMain.handle('read-route-file', async (event, filename) => {
    let cleanName = _safeRouteFilenameBase(String(filename || '').split('|')[0].toLowerCase().replace('.txt', '').replace(/[\r\n]+/g, '').trim());
    if (!cleanName) return null;
    let p = getUniversalPath('linky', `${cleanName}.txt`); if (p) return fs.readFileSync(p, 'utf-8');
    let pCustom = getUniversalPath('linky', `${cleanName}_custom.txt`); if (pCustom) return fs.readFileSync(pCustom, 'utf-8');
    let pAuto = getUniversalPath('linky', `${cleanName}_auto.txt`); if (pAuto) return fs.readFileSync(pAuto, 'utf-8');
    let pOde = getUniversalPath('linky', `${cleanName}_ode.txt`); if (pOde) return fs.readFileSync(pOde, 'utf-8');
    let pBeta = getUniversalPath('linky', `${cleanName}_auto-beta.txt`); if (pBeta) return fs.readFileSync(pBeta, 'utf-8');

    const dirsToSearch = [
        path.join(PATH_USERDATA, 'linky'),
        path.join(PATH_EXE, 'linky'),
        path.join(PATH_DEV, 'linky')
    ];
    for (const d of dirsToSearch) {
        if (!fs.existsSync(d)) continue;
        const matched = fs.readdirSync(d).find(f => {
            const low = f.toLowerCase();
            return low === `${cleanName}.txt` || low.startsWith(`${cleanName}_`) || low.includes(`${cleanName}_custom`);
        });
        if (matched) return fs.readFileSync(path.join(d, matched), 'utf-8');
    }
    return null;
});

function cleanZones(zoneStr) { if (!zoneStr) return ""; let parts = String(zoneStr).split(/[ ,;]+/).map(x => x.trim().replace(/^P/i, '')).filter(x => x.length > 0); return [...new Set(parts)].join('<br>'); }

function parseCSV(str) {
    if (str.charCodeAt(0) === 0xFEFF) str = str.slice(1);
    const arr = []; let quote = false; let col = '';
    for (let c of str) {
        if (c === '"') { quote = !quote; continue; }
        if (c === ',' && !quote) { arr.push(col.replace(/[\r\n]+/g, '').trim()); col = ''; continue; }
        col += c;
    }
    arr.push(col.replace(/[\r\n]+/g, '').trim()); return arr;
}

// Universal Stop Display Formatter (standardized Czech transit abbreviations for panel & screen)
function formatStopForDisplay(name) {
    if (!name) return "";
    let s = name.trim();
    s = s.replace(/,+/g, ',');
    s = s.replace(/,\s*/g, ', ');

    // Specific transit abbreviations for display
    s = s.replace(/(?<!\p{L})(h[aá]jen[kc]\p{L}*|h[aá]jovn\p{L}*|h[aá]j)\.?(?!\p{L})/giu, 'háj.');
    s = s.replace(/\bautobusov[aá]\s+stanice\b/gi, 'aut. st.');
    s = s.replace(/\bautobusov[eé]\s+stanovi[sš]t[eě]\b/gi, 'aut. st.');
    s = s.replace(/\bautobusov[eé]\s+n[aá]dra[zž][ií]\b/gi, 'aut. nádr.');
    s = s.replace(/\b[zž]elezni[cč]n[ií]\s+stanice\b/gi, 'žel. st.');
    s = s.replace(/\brozcest[ií]\b/gi, 'rozc.');
    s = s.replace(/\brestaurace\b/gi, 'rest.');
    s = s.replace(/\bpr[uů]myslov[aá]\s+z[oó]na\b/gi, 'prům. zóna');
    s = s.replace(/\bn[aá]m[eě]st[ií]\b/gi, 'nám.');
    s = s.replace(/\bnemocnice\b/gi, 'nem.');
    s = s.replace(/\bz[aá]vod\b/gi, 'záv.');
    s = s.replace(/\bzdravotn[ií]\s+st[rř]edisko\b/gi, 'zdrav. stř.');
    s = s.replace(/\b(obecn[ií]\s+[uú][rř]ad|ob[uú])\b/gi, 'ObÚ');

    s = s.replace(/\.\.+/g, '.');
    s = s.replace(/\s+/g, ' ');
    return s.trim();
}

// Universal Stop Canonicalizer & Audio Resolution System
function canonicalizeStopName(str) {
    if (!str) return "";
    let s = str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

    // Normalize punctuation & decimal numbers (e.g. 2.0 / 2,0 -> 2)
    s = s.replace(/\b(\d+)[\.,]0+\b/g, "$1");
    s = s.replace(/[\/\\–—_\-.,;()]/g, " ");

    // Normalize Roman numerals
    s = s.replace(/\bviii\b/g, "8").replace(/\bvii\b/g, "7").replace(/\bvi\b/g, "6").replace(/\bv\b/g, "5").replace(/\biv\b/g, "4").replace(/\biii\b/g, "3").replace(/\bii\b/g, "2").replace(/\bi\b/g, "1");

    // Czech transit abbreviations & inflections (lemmatization)
    s = s.replace(/\b(autobusove\s+nadrazi|aut\s*nadr|aut\s*nadrazi)\b/g, "aut nadr");
    s = s.replace(/\b(autobusova\s+stanice|autobusove\s+stanoviste|aut\s*st|aut\s*stanice|aut\s*stanoviste)\b/g, "aut st");
    s = s.replace(/\b(zeleznicni\s+stanice|zel\s*st|zel\s*stanice)\b/g, "zel st");
    s = s.replace(/\b(nadrazi|nadr|nadraz)\b/g, "nadr");
    s = s.replace(/\b(rozcesti|rozc)\b/g, "rozc");
    s = s.replace(/\b(namesti|nam)\b/g, "nam");
    s = s.replace(/\b(nemocnice|nemocnici|nem)\b/g, "nem");
    s = s.replace(/\b(skola|skoly|skole|skolou|skolni|skol|sk|zs|zakladni\s+skola)\b/g, "skola");
    s = s.replace(/\b(hrbitov|hrbitove|hrb)\b/g, "hrbitov");
    s = s.replace(/\b(restaurace|restauraci|rest)\b/g, "rest");
    s = s.replace(/\b(prumyslova\s+zona|prum\s*zona|pz)\b/g, "prumyslova zona");
    s = s.replace(/\b(hajenk\w*|hajovn\w*|haj)\b/g, "haj");
    s = s.replace(/\b(hradiste|hrad)\b/g, "hrad");
    s = s.replace(/\b(zdravotni\s+stredisko|zdrav\s*str|zdrav)\b/g, "zdrav str");
    s = s.replace(/\b(predmesti|predm)\b/g, "predmesti");
    s = s.replace(/\b(stredisko|str)\b/g, "stredisko");
    s = s.replace(/\b(sidliste|sidl)\b/g, "sidliste");
    s = s.replace(/\b(krizovatka|kriz)\b/g, "krizovatka");
    s = s.replace(/\b(zavod|zav)\b/g, "zavod");
    s = s.replace(/\b(obecni\s+urad|ob\s*urad|obu)\b/g, "obu");
    s = s.replace(/\b(ulice|ul)\b/g, " ");
    s = s.replace(/\b(pod|p)\b/g, "pod");
    s = s.replace(/\b(city\s*servis)\b/g, "cityservis");
    // Strip Czech prepositions when canonicalizing stop identity
    s = s.replace(/\b(u|v|ve|na|nad|k|ke|ku|od|do)\b/g, " ");
    s = s.replace(/[^a-z0-9\s]/g, " ");
    return s.replace(/\s+/g, " ").trim();
}

function getStopTokens(str) {
    return str.split(" ").filter(t => t.length > 0);
}

function matchCanonicalStops(gtfsCanon, candCanon) {
    if (!gtfsCanon || !candCanon) return false;
    if (gtfsCanon === candCanon) return true;

    const t1 = getStopTokens(gtfsCanon);
    const t2 = getStopTokens(candCanon);
    if (t1.length === t2.length) {
        if ([...t1].sort().join(" ") === [...t2].sort().join(" ")) return true;
    }
    return false;
}

function normalizeName(str) {
    return canonicalizeStopName(str);
}

let _GLOBAL_STOP_CATALOG = null;
let _AUDIO_FILES_INDEX = null;

function getSearchDirectories(subFolder) {
    const dirs = [];
    if (typeof PATH_USERDATA !== 'undefined' && PATH_USERDATA) dirs.push(path.join(PATH_USERDATA, subFolder));
    if (typeof PATH_EXE !== 'undefined' && PATH_EXE) dirs.push(path.join(PATH_EXE, subFolder));
    if (typeof PATH_DEV !== 'undefined' && PATH_DEV) dirs.push(path.join(PATH_DEV, subFolder));
    if (process.resourcesPath) dirs.push(path.join(process.resourcesPath, subFolder));

    // V nainstalovaném Launcheru jsou herní složky (linky/, zvuky/) uvnitř stažených verzí hry (AppData/.../versions/*)
    try {
        if (typeof PATH_USERDATA !== 'undefined' && PATH_USERDATA) {
            const versionsRoot = path.join(path.dirname(PATH_USERDATA), 'versions');
            if (fs.existsSync(versionsRoot)) {
                const vDirs = fs.readdirSync(versionsRoot)
                    .map(v => {
                        const full = path.join(versionsRoot, v);
                        try { return { full, mtime: fs.statSync(full).mtimeMs || 0 }; } catch (_) { return null; }
                    })
                    .filter(x => x && fs.existsSync(x.full))
                    .sort((a, b) => b.mtime - a.mtime);
                for (const { full: vDir } of vDirs) {
                    dirs.push(
                        path.join(vDir, subFolder),
                        path.join(vDir, 'resources', subFolder),
                        path.join(vDir, 'resources', 'app.asar.unpacked', subFolder),
                        path.join(vDir, 'win-unpacked', 'resources', subFolder),
                        path.join(vDir, 'win-unpacked', subFolder)
                    );
                }
            }
        }
    } catch (_) { }

    return dirs.filter((d, i, self) => fs.existsSync(d) && self.indexOf(d) === i);
}

const _SUPPORTED_AUDIO_EXT_RE = /\.(wav|mp3|ogg|oga|m4a|aac|flac|opus|webm)$/i;
const _SUPPORTED_AUDIO_EXTS = ['.wav', '.mp3', '.ogg', '.oga', '.m4a', '.aac', '.flac', '.opus', '.webm'];

function findExistingAudioFilePath(fileName) {
    if (!fileName) return null;
    let raw = String(fileName).replace(/"/g, '').trim();
    if (!raw) return null;
    if (/^file:\/\//i.test(raw)) {
        const rawUnescaped = raw.replace(/^file:\/\/\/([a-zA-Z]:)/, '$1').replace(/^file:\/\//i, '');
        try { if (rawUnescaped && fs.existsSync(rawUnescaped)) return rawUnescaped; } catch (_) { }
        try { raw = require('url').fileURLToPath(raw); } catch (_) { raw = rawUnescaped; }
    } else if (/%[0-9a-f]{2}/i.test(raw)) {
        try { raw = decodeURIComponent(raw); } catch (_) { }
    }
    const baseName = path.basename(raw);
    if (!baseName) return null;
    const dirs = [
        ...getSearchDirectories(path.join('zvuky', 'zastavky')),
        ...getSearchDirectories(path.join('zvuky', 'hlaseni')),
        ...getSearchDirectories('zvuky'),
        ...getSearchDirectories('sounds')
    ];
    const hasExt = _SUPPORTED_AUDIO_EXT_RE.test(baseName);
    const candidates = [baseName];
    const strippedDouble = baseName.replace(/\.(mp3|m4a|ogg|oga|flac|aac|opus|webm)\.wav$/i, '.$1');
    if (strippedDouble !== baseName) candidates.push(strippedDouble);
    if (!hasExt) {
        for (const ext of _SUPPORTED_AUDIO_EXTS) candidates.push(baseName + ext);
    }
    for (const d of dirs) {
        for (const cand of candidates) {
            const p = path.join(d, cand);
            if (fs.existsSync(p)) return p;
        }
    }
    const candLowers = new Set(candidates.map(c => c.normalize('NFC').toLowerCase()));
    for (const d of dirs) {
        try {
            const entries = fs.readdirSync(d);
            const hit = entries.find(e => candLowers.has(e.normalize('NFC').toLowerCase()));
            if (hit) return path.join(d, hit);
        } catch (_) { }
    }
    return null;
}

function loadGlobalStopCatalog() {
    if (_GLOBAL_STOP_CATALOG) return _GLOBAL_STOP_CATALOG;
    _GLOBAL_STOP_CATALOG = new Map();
    const dirs = getSearchDirectories('linky');
    const collectedFiles = [];
    for (const dir of dirs) {
        try {
            const files = fs.readdirSync(dir).filter(f => f.endsWith('.txt'));
            for (const file of files) {
                const isCustomTxt = /_custom\.txt$/i.test(file) || /^(comm|user)_/i.test(file);
                collectedFiles.push({ dir, file, isOfficial: !isCustomTxt });
            }
        } catch (e) { }
    }
    // Oficiální originální linky (*_auto.txt apod.) vždy před uživatelskými (_custom.txt), aby je nerozbily
    collectedFiles.sort((a, b) => (a.isOfficial === b.isOfficial ? 0 : (a.isOfficial ? -1 : 1)));

    for (const { dir, file, isOfficial } of collectedFiles) {
        try {
            const content = fs.readFileSync(path.join(dir, file), 'utf8');
            for (const line of content.split('\n')) {
                if (!line.includes('=')) continue;
                const parts = line.split('=');
                const stopName = parts[0].trim();
                const right = parts[1].trim();
                const rParts = right.split('|');
                let rawAudio = rParts[0].trim().replace(/"/g, '');
                if (!rawAudio) continue;
                if (!_SUPPORTED_AUDIO_EXT_RE.test(rawAudio)) rawAudio += '.wav';

                const canon = canonicalizeStopName(stopName);
                if (!canon) continue;
                if (!_GLOBAL_STOP_CATALOG.has(canon)) {
                    _GLOBAL_STOP_CATALOG.set(canon, []);
                }
                const bucket = _GLOBAL_STOP_CATALOG.get(canon);
                if (!bucket.some(e => e.audio.toLowerCase() === rawAudio.toLowerCase())) {
                    bucket.push({ audio: rawAudio, rawName: stopName, lineData: right, isOfficial });
                }
            }
        } catch (e) { }
    }
    return _GLOBAL_STOP_CATALOG;
}

let _AUDIO_TOKEN_ENTRIES = null;
function loadAudioFilesIndex() {
    if (_AUDIO_FILES_INDEX && _AUDIO_TOKEN_ENTRIES) return _AUDIO_FILES_INDEX;
    _AUDIO_FILES_INDEX = new Map();
    _AUDIO_TOKEN_ENTRIES = [];
    const seenFiles = new Set();
    const dirs = [
        ...getSearchDirectories(path.join('zvuky', 'zastavky')),
        ...getSearchDirectories(path.join('zvuky', 'hlaseni')),
        ...getSearchDirectories('zvuky')
    ];
    for (const dir of dirs) {
        try {
            const files = fs.readdirSync(dir).filter(f => _SUPPORTED_AUDIO_EXT_RE.test(f));
            for (const file of files) {
                const base = file.replace(_SUPPORTED_AUDIO_EXT_RE, '');
                const canon = canonicalizeStopName(base.replace(/_/g, ' '));
                if (!_AUDIO_FILES_INDEX.has(canon)) _AUDIO_FILES_INDEX.set(canon, file);
                const noSpace = canon.replace(/\s+/g, '');
                if (!_AUDIO_FILES_INDEX.has(noSpace)) _AUDIO_FILES_INDEX.set(noSpace, file);
                const baseLower = base.toLowerCase();
                if (!_AUDIO_FILES_INDEX.has(baseLower)) _AUDIO_FILES_INDEX.set(baseLower, file);

                if (!seenFiles.has(baseLower)) {
                    seenFiles.add(baseLower);
                    const rawParts = base.split(/[_\s]+/).filter(Boolean).map(p => canonicalizeStopName(p));
                    const tokens = rawParts.join(' ').split(' ').filter(Boolean);
                    if (tokens.length >= 2) {
                        _AUDIO_TOKEN_ENTRIES.push({ file, tokens });
                    }
                }
            }
        } catch (e) { }
    }
    return _AUDIO_FILES_INDEX;
}

function findTokenPrefixAudio(testCanon) {
    loadAudioFilesIndex();
    if (!_AUDIO_TOKEN_ENTRIES || !_AUDIO_TOKEN_ENTRIES.length) return null;
    const stopTokens = getStopTokens(testCanon);
    if (stopTokens.length < 2) return null;
    const SHORT_ALLOW = new Set(['st', 'kr', 'ot', 'cs', 'ul', 'cz']);
    const scored = [];
    for (const entry of _AUDIO_TOKEN_ENTRIES) {
        if (entry.tokens.length !== stopTokens.length) continue;
        // První token musí mít alespoň 3 znaky (obec/základ), aby nevznikaly náhodné shody
        if (entry.tokens[0].length < 3 && !SHORT_ALLOW.has(entry.tokens[0])) continue;
        let ok = true;
        let score = 0;
        let longTokens = 0;
        for (let i = 0; i < stopTokens.length; i++) {
            const wt = entry.tokens[i];
            const st = stopTokens[i];
            if (!st.startsWith(wt)) { ok = false; break; }
            if (wt.length >= 3 || SHORT_ALLOW.has(wt)) longTokens++;
            score += wt.length + (wt === st ? 5 : 0);
        }
        const minLongRequired = stopTokens.length >= 3 ? 2 : 2;
        if (ok && longTokens >= minLongRequired) {
            scored.push({ file: entry.file, score });
        }
    }
    if (!scored.length) return null;
    scored.sort((a, b) => b.score - a.score);
    if (scored.length > 1 && scored[0].score === scored[1].score) {
        const tied = scored.filter(x => x.score === scored[0].score).map(x => x.file);
        return { ambiguous: true, candidates: tied.slice(0, 4) };
    }
    return { ambiguous: false, file: scored[0].file };
}

const STOP_KNOWN_ALIASES = {
    'kotovice rybnika': 'kotovice',
    'kotovice u rybnika': 'kotovice'
};

function resolveStopAudio(stopName, localStopMap = null, options = {}) {
    if (!stopName) return null;
    const canon = canonicalizeStopName(stopName);
    if (!canon) return null;
    const verifyExists = Boolean(options && options.verifyExists);
    const includeDiagnostics = Boolean(options && options.includeDiagnostics);
    const missingCatalogFiles = [];
    const ambiguousCandidates = [];

    const candidates = [canon];
    if (STOP_KNOWN_ALIASES[canon] && !candidates.includes(STOP_KNOWN_ALIASES[canon])) {
        candidates.push(STOP_KNOWN_ALIASES[canon]);
    }

    const pickCatalogEntry = (entries) => {
        if (!Array.isArray(entries) || !entries.length) return null;
        if (verifyExists) {
            const existing = entries.find(e => Boolean(findExistingAudioFilePath(e.audio)));
            if (existing) return existing;
            entries.forEach(e => {
                if (e && e.audio && !missingCatalogFiles.includes(e.audio)) {
                    missingCatalogFiles.push(e.audio);
                }
            });
            return null;
        }
        return entries[0];
    };

    for (const testCanon of candidates) {
        // 1. Zkontrolovat v lokální mapě načteného .txt souboru linky
        if (localStopMap) {
            if (localStopMap[testCanon]) {
                const val = localStopMap[testCanon];
                const audio = val.split('|')[0].trim().replace(/"/g, '');
                const finalAudio = _SUPPORTED_AUDIO_EXT_RE.test(audio) ? audio : audio + '.wav';
                if (!verifyExists || findExistingAudioFilePath(finalAudio)) {
                    return { source: 'local_exact', audio: finalAudio, lineData: val };
                }
            }
            for (const [k, v] of Object.entries(localStopMap)) {
                if (matchCanonicalStops(testCanon, canonicalizeStopName(k))) {
                    const audio = v.split('|')[0].trim().replace(/"/g, '');
                    const finalAudio = _SUPPORTED_AUDIO_EXT_RE.test(audio) ? audio : audio + '.wav';
                    if (!verifyExists || findExistingAudioFilePath(finalAudio)) {
                        return { source: 'local_canon', audio: finalAudio, lineData: v };
                    }
                }
            }
        }

        // 2. Prohledat globální katalog zastávek ze všech .txt souborů (oficiální mají přednost)
        const catalog = loadGlobalStopCatalog();
        if (catalog.has(testCanon)) {
            const entry = pickCatalogEntry(catalog.get(testCanon));
            if (entry) return { source: 'global_txt_exact', audio: entry.audio, lineData: entry.lineData };
        }
        for (const [cKey, entries] of catalog.entries()) {
            if (matchCanonicalStops(testCanon, cKey)) {
                const entry = pickCatalogEntry(entries);
                if (entry) return { source: 'global_txt_token', audio: entry.audio, lineData: entry.lineData };
            }
        }

        // 3. Prohledat fyzické zvukové soubory ve složkách zvuky/zastavky a zvuky/hlaseni
        const audioIdx = loadAudioFilesIndex();
        if (audioIdx.has(testCanon)) {
            return { source: 'direct_wav', audio: audioIdx.get(testCanon), lineData: "" };
        }
        const noSpace = testCanon.replace(/\s+/g, '');
        if (audioIdx.has(noSpace)) {
            return { source: 'direct_wav_nospace', audio: audioIdx.get(noSpace), lineData: "" };
        }
        const prefixHit = findTokenPrefixAudio(testCanon);
        if (prefixHit && !prefixHit.ambiguous && prefixHit.file) {
            return { source: 'direct_wav_prefix', audio: prefixHit.file, lineData: "" };
        }
        if (prefixHit && prefixHit.ambiguous && Array.isArray(prefixHit.candidates)) {
            prefixHit.candidates.forEach(c => {
                if (!ambiguousCandidates.includes(c)) ambiguousCandidates.push(c);
            });
        }
    }

    if (includeDiagnostics) {
        const idxSize = (_AUDIO_FILES_INDEX ? _AUDIO_FILES_INDEX.size : 0) + (_AUDIO_TOKEN_ENTRIES ? _AUDIO_TOKEN_ENTRIES.length : 0);
        if (idxSize === 0) {
            return { matched: false, reasonCode: 'no_sound_dirs', reasonText: 'Nebyla nalezena žádná složka se zvuky hry (zkontrolujte nainstalovanou verzi hry).' };
        }
        if (missingCatalogFiles.length > 0) {
            return {
                matched: false,
                reasonCode: 'catalog_file_missing',
                expectedAudio: missingCatalogFiles[0],
                reasonText: `V katalogu linek je „${missingCatalogFiles[0]}“, ale soubor na disku chybí.`
            };
        }
        if (ambiguousCandidates.length > 0) {
            return {
                matched: false,
                reasonCode: 'ambiguous',
                candidates: ambiguousCandidates,
                reasonText: `Více podobných souborů (${ambiguousCandidates.join(', ')}) – vyberte ručně.`
            };
        }
        return { matched: false, reasonCode: 'not_found', reasonText: 'Zvuk pro tuto zastávku v originálních linkách ani ve zvuky/zastavky neexistuje.' };
    }

    return null;
}

function cleanLineDisplay(val) {
    if (!val) return '';
    let s = String(val).trim();
    s = s.replace(/^(user|comm|ai)_+/i, '');
    s = s.replace(/_custom.*/i, '');
    s = s.replace(/_auto.*/i, '');
    if (s.includes('_')) {
        s = s.split('_')[0];
    }
    if (s.length >= 5 && !isNaN(parseInt(s, 10))) {
        s = s.slice(-3).replace(/^0+/, '');
    }
    return s;
}

function parseTextFileStopsToMap(lines) {
    let map = {};
    for (let line of lines) {
        if (line.includes('=')) {
            let parts = line.split('=');
            map[canonicalizeStopName(parts[0].trim())] = parts[1].trim();
        }
    }
    return map;
}

function findBestMatch(normGtfs, stopMap) {
    let res = resolveStopAudio(normGtfs, stopMap);
    return res && res.lineData ? res.lineData : (res && res.audio ? `${res.audio} | Display: ${normGtfs}` : null);
}

function normalizeJsonRouteTrips(rawJson, defaultRouteNum = '') {
    if (Array.isArray(rawJson)) {
        if (rawJson.length > 0 && rawJson[0] && Array.isArray(rawJson[0].zastavky)) {
            return rawJson;
        }
        if (rawJson.length > 0 && typeof rawJson[0] === 'object') {
            return [{
                spoj: 1,
                smer: rawJson[rawJson.length - 1].name || rawJson[rawJson.length - 1].n || 'Konečná',
                odjezd: rawJson[0].time || '08:00',
                zastavky: rawJson.map(s => ({
                    name: s.name || s.n || '',
                    zone: cleanZones(s.zone || s.z || '1'),
                    time: s.time || '',
                    type: s.req ? 'z' : 'n',
                    audio: (s.snd && s.snd.name) ? s.snd.name : (s.audio || '')
                }))
            }];
        }
        return [];
    }
    if (!rawJson || typeof rawJson !== 'object') return [];

    const stops = (Array.isArray(rawJson.stops) ? rawJson.stops : []).filter(Boolean);
    const stopMap = new Map();
    const stopNameMap = new Map();
    stops.forEach((s, idx) => {
        const sId = s.id != null ? String(s.id) : String(idx);
        const name = (s.n || s.name || s.orig || '').trim();
        const zone = cleanZones(s.z || s.zone || '1');
        const req = !!s.req;
        const audio = (s.snd && s.snd.name) ? s.snd.name : (s.audio_file || s.audio || '');
        const entry = { name, zone, req, audio };
        stopMap.set(sId, entry);
        if (name && !stopNameMap.has(name.toLowerCase())) {
            stopNameMap.set(name.toLowerCase(), entry);
        }
    });

    const routeNum = rawJson.num || defaultRouteNum || '';
    const trips = Array.isArray(rawJson.trips) ? rawJson.trips : [];
    const resultTrips = [];

    if (trips.length > 0) {
        trips.forEach((t, tIdx) => {
            const spojNum = parseInt(t.no) || (tIdx + 1);
            const items = Array.isArray(t.items) ? t.items : [];
            const tripStops = [];
            for (const item of items) {
                const key = String(item.s || '').trim();
                const sObj = stopMap.get(key) || stopNameMap.get(key.toLowerCase()) || { name: key, zone: '1', req: false, audio: '' };
                tripStops.push({
                    name: sObj.name,
                    zone: sObj.zone,
                    time: item.time || '',
                    type: sObj.req ? 'z' : 'n',
                    audio: sObj.audio
                });
            }
            if (tripStops.length > 0) {
                const firstStop = tripStops[0].name;
                const lastStop = tripStops[tripStops.length - 1].name;
                const smer = lastStop;
                const odjezd = tripStops[0].time || '08:00';
                resultTrips.push({
                    spoj: spojNum,
                    smer: smer,
                    odjezd: odjezd,
                    zastavky: tripStops
                });
            }
        });
    }

    // Pokud nejsou žádné explicitní spoje (nebo bylo vytvořeno z GTFS / AI bez spojů),
    // automaticky vygenerujeme základní spoje tam a zpět (pravidlo uživatele #2)!
    if (resultTrips.length === 0 && stops.length >= 2) {
        const forwardStops = stops.map((s, idx) => {
            const sName = (s.n || s.name || s.orig || '').trim();
            const sZone = cleanZones(s.z || s.zone || '1');
            const sReq = !!s.req;
            const sAudio = (s.snd && s.snd.name) ? s.snd.name : (s.audio_file || s.audio || '');
            const m = idx * 3;
            const hh = String(6 + Math.floor(m / 60)).padStart(2, '0');
            const mm = String(m % 60).padStart(2, '0');
            return {
                name: sName,
                zone: sZone,
                time: `${hh}:${mm}`,
                type: sReq ? 'z' : 'n',
                audio: sAudio
            };
        });
        resultTrips.push({
            spoj: 1,
            smer: forwardStops[forwardStops.length - 1].name,
            odjezd: forwardStops[0].time,
            zastavky: forwardStops
        });

        [3, 5, 7].forEach((spojNum, sIdx) => {
            const startHour = 8 + sIdx * 3;
            const tStops = forwardStops.map((st, idx) => {
                const m = idx * 3;
                const hh = String(startHour + Math.floor(m / 60)).padStart(2, '0');
                const mm = String(m % 60).padStart(2, '0');
                return { ...st, time: `${hh}:${mm}` };
            });
            resultTrips.push({
                spoj: spojNum,
                smer: tStops[tStops.length - 1].name,
                odjezd: tStops[0].time,
                zastavky: tStops
            });
        });

        const backwardStops = stops.slice().reverse().map((s, idx) => {
            const sName = (s.n || s.name || s.orig || '').trim();
            const sZone = cleanZones(s.z || s.zone || '1');
            const sReq = !!s.req;
            const sAudio = (s.snd && s.snd.name) ? s.snd.name : (s.audio_file || s.audio || '');
            const m = idx * 3;
            const hh = String(7 + Math.floor(m / 60)).padStart(2, '0');
            const mm = String(m % 60).padStart(2, '0');
            return {
                name: sName,
                zone: sZone,
                time: `${hh}:${mm}`,
                type: sReq ? 'z' : 'n',
                audio: sAudio
            };
        });
        resultTrips.push({
            spoj: 2,
            smer: backwardStops[backwardStops.length - 1].name,
            odjezd: backwardStops[0].time,
            zastavky: backwardStops
        });

        [4, 6, 8].forEach((spojNum, sIdx) => {
            const startHour = 9 + sIdx * 3;
            const tStops = backwardStops.map((st, idx) => {
                const m = idx * 3;
                const hh = String(startHour + Math.floor(m / 60)).padStart(2, '0');
                const mm = String(m % 60).padStart(2, '0');
                return { ...st, time: `${hh}:${mm}` };
            });
            resultTrips.push({
                spoj: spojNum,
                smer: tStops[tStops.length - 1].name,
                odjezd: tStops[0].time,
                zastavky: tStops
            });
        });
    }

    return resultTrips;
}

function interpolateMissingTimesSync(stops) {
    if (!Array.isArray(stops) || stops.length === 0) return stops;
    let lastTimeInMins = -1;
    for (let i = 0; i < stops.length; i++) {
        if (stops[i].time) {
            const parts = String(stops[i].time).split(':');
            lastTimeInMins = (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0);
        } else {
            let nextTimeInMins = null;
            let nextIndex = i;
            for (let j = i + 1; j < stops.length; j++) {
                if (stops[j].time) {
                    const parts = String(stops[j].time).split(':');
                    nextTimeInMins = (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0);
                    nextIndex = j;
                    break;
                }
            }
            if (nextTimeInMins !== null && lastTimeInMins >= 0) {
                let targetNext = nextTimeInMins;
                if (targetNext < lastTimeInMins) targetNext += 1440;
                const diff = targetNext - lastTimeInMins;
                const steps = nextIndex - i + 1;
                const currentMins = Math.round(lastTimeInMins + (diff / steps));
                lastTimeInMins = currentMins;
                const h = Math.floor(currentMins / 60) % 24;
                const m = ((currentMins % 60) + 60) % 60;
                stops[i].time = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
            } else if (lastTimeInMins >= 0) {
                lastTimeInMins += 2;
                const h = Math.floor(lastTimeInMins / 60) % 24;
                const m = ((lastTimeInMins % 60) + 60) % 60;
                stops[i].time = String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0');
            }
        }
    }
    return stops;
}

function extractGtfsTripsForRouteIds(dbInstance, routeIds) {
    const ids = (Array.isArray(routeIds) ? routeIds : [routeIds]).map(x => String(x || '').trim()).filter(Boolean);
    if (!dbInstance || ids.length === 0) return [];
    const ph = ids.map((_, idx) => `$r${idx}`).join(',');
    const bindObj = {};
    ids.forEach((id, idx) => { bindObj[`$r${idx}`] = id; });

    const rawTrips = [];
    try {
        const tStmt = dbInstance.prepare(`SELECT trip_id, route_id, COALESCE(spoj_cislo, '') as spoj_cislo, COALESCE(trip_headsign, '') as trip_headsign FROM trips WHERE route_id IN (${ph})`);
        tStmt.bind(bindObj);
        while (tStmt.step()) rawTrips.push(tStmt.getAsObject());
        tStmt.free();
    } catch (_) { return []; }
    if (rawTrips.length === 0) return [];

    const parsedTrips = [];
    const seenTripSig = new Set();
    const sStmt = dbInstance.prepare("SELECT s.name, COALESCE(s.zone_id, '') as zone_id, CASE WHEN st.pickup_type = '3' THEN 1 ELSE 0 END as req, COALESCE(NULLIF(st.departure_time, ''), st.arrival_time, '') as dep_time FROM stop_times st JOIN stops s ON st.stop_id = s.stop_id WHERE st.trip_id = $t ORDER BY st.stop_sequence ASC");

    for (const t of rawTrips) {
        const stopsList = [];
        try {
            sStmt.bind({ $t: t.trip_id });
            while (sStmt.step()) {
                const row = sStmt.getAsObject();
                const sName = cleanStr(row.name);
                if (!sName) continue;
                const rawZone = cleanStr(row.zone_id);
                const zClean = rawZone.split(/[,;]+/).map(z => z.trim().replace(/^P/i, '')).filter(z => z.length > 0).join(',') || '1';
                const timeHHMM = formatGtfsTimeHHMM(row.dep_time);
                stopsList.push({ name: sName, zone: zClean, req: Boolean(row.req), time: timeHHMM });
            }
            sStmt.reset();
        } catch (_) { }
        if (stopsList.length < 2) continue;
        interpolateMissingTimesSync(stopsList);

        const spojNum = parseInt(t.spoj_cislo, 10) || 0;
        const sig = `${spojNum}::${stopsList.map(x => `${x.name}@${x.time}`).join('>')}`;
        if (seenTripSig.has(sig)) continue;
        seenTripSig.add(sig);

        parsedTrips.push({
            no: spojNum,
            headsign: cleanStr(t.trip_headsign) || stopsList[stopsList.length - 1].name,
            firstTime: stopsList[0].time || '99:99',
            stops: stopsList
        });
    }
    sStmt.free();
    if (parsedTrips.length === 0) return [];

    parsedTrips.sort((a, b) => {
        if (a.no > 0 && b.no > 0 && a.no !== b.no) return a.no - b.no;
        return (a.firstTime || '').localeCompare(b.firstTime || '');
    });

    const usedNos = new Set();
    let autoNo = 1;
    parsedTrips.forEach(tr => {
        let n = tr.no;
        if (!n || n <= 0 || usedNos.has(n)) {
            while (usedNos.has(autoNo)) autoNo++;
            n = autoNo;
        }
        usedNos.add(n);
        tr.no = n;
    });
    return parsedTrips;
}

function buildCustomStopLookup(customStops) {
    const byExact = new Map();
    const byCanon = new Map();
    const list = [];
    for (const raw of (Array.isArray(customStops) ? customStops : [])) {
        if (!raw) continue;
        const name = String(Array.isArray(raw) ? raw[0] : (raw.n || raw.name || raw.orig || '')).trim();
        if (!name) continue;
        const audio = Array.isArray(raw) ? '' : ((raw.snd && raw.snd.name) ? raw.snd.name : (raw.audio_file || raw.audio || ''));
        const zone = Array.isArray(raw) ? cleanZones(raw[1] || '1') : cleanZones(raw.z || raw.zone || '1');
        const req = Array.isArray(raw) ? Boolean(raw[2]) : Boolean(raw.req || raw.type === 'z');
        const entry = { name, audio, zone, req, canon: canonicalizeStopName(name) };
        list.push(entry);
        const low = name.toLowerCase();
        if (!byExact.has(low)) byExact.set(low, entry);
        const sh = shortenStopName(name).toLowerCase();
        if (sh && !byExact.has(sh)) byExact.set(sh, entry);
        if (entry.canon && !byCanon.has(entry.canon)) byCanon.set(entry.canon, entry);
    }
    const match = (gtfsName) => {
        const low = String(gtfsName || '').trim().toLowerCase();
        if (byExact.has(low)) return byExact.get(low);
        const sh = shortenStopName(gtfsName).toLowerCase();
        if (byExact.has(sh)) return byExact.get(sh);
        const cn = canonicalizeStopName(gtfsName);
        if (byCanon.has(cn)) return byCanon.get(cn);
        for (const item of list) {
            if (item.canon && cn && matchCanonicalStops(item.canon, cn)) return item;
        }
        return null;
    };
    return { list, match };
}

async function resolveRealGtfsTripsForCustom(routeMeta = {}, customStops = []) {
    try {
        const rawType = String(routeMeta.type || '').trim().toLowerCase();
        if (rawType === 'fiktivni') return [];

        const rawNum = String(routeMeta.num || routeMeta.line || '').trim();
        const cleanNum = cleanLineDisplay(rawNum).replace(/\D/g, '').replace(/^0+/, '');
        const gtfsHint = String(routeMeta.gtfs_route_id || routeMeta.license || '').trim();
        if (!cleanNum && !gtfsHint) return [];

        await ensureGtfsCache();
        const dbs = [];
        if (idpkDb) dbs.push({ db: idpkDb, scope: 'idpk' });
        if (crDb || fs.existsSync(getCrDbPath())) {
            await ensureCrCache();
            if (crDb) dbs.push({ db: crDb, scope: 'cr' });
        }
        if (dbs.length === 0) return [];

        const stopLookup = buildCustomStopLookup(customStops);
        const routeNameLow = String(routeMeta.name || '').toLowerCase();
        let bestCandidate = null;
        let bestScore = -1;

        for (const { db } of dbs) {
            const groups = new Map();
            try {
                let rows = [];
                if (gtfsHint) {
                    const st1 = db.prepare("SELECT route_id, route_short_name, route_long_name FROM routes WHERE route_id = $h OR route_short_name = $h");
                    st1.bind({ $h: gtfsHint });
                    while (st1.step()) rows.push(st1.getAsObject());
                    st1.free();
                }
                if (rows.length === 0 && cleanNum) {
                    const st2 = db.prepare("SELECT route_id, route_short_name, route_long_name FROM routes WHERE (route_type = '3' OR route_type = 3) AND (route_short_name = $exact OR route_short_name LIKE $ends)");
                    st2.bind({ $exact: cleanNum, $ends: `%${cleanNum}` });
                    while (st2.step()) {
                        const r = st2.getAsObject();
                        const rShort = cleanStr(r.route_short_name);
                        const extracted = rShort.length >= 5 ? rShort.slice(-3).replace(/^0+/, '') : rShort.replace(/^0+/, '');
                        if (extracted === cleanNum || rShort === cleanNum) {
                            rows.push(r);
                        }
                    }
                    st2.free();
                }

                for (const r of rows) {
                    const key = `${cleanStr(r.route_short_name)}::${cleanStr(r.route_long_name)}`;
                    if (!groups.has(key)) {
                        groups.set(key, { shortName: cleanStr(r.route_short_name), longName: cleanStr(r.route_long_name), routeIds: [] });
                    }
                    groups.get(key).routeIds.push(r.route_id);
                }

                for (const grp of groups.values()) {
                    const trips = extractGtfsTripsForRouteIds(db, grp.routeIds);
                    if (trips.length === 0) continue;

                    const uniqueGtfsStops = new Set();
                    for (const tr of trips) {
                        for (const s of tr.stops) uniqueGtfsStops.add(s.name);
                    }
                    let overlap = 0;
                    for (const gs of uniqueGtfsStops) {
                        if (stopLookup.match(gs)) overlap++;
                    }
                    const minNeeded = stopLookup.list.length >= 3 ? 2 : (stopLookup.list.length > 0 ? 1 : 0);
                    if (stopLookup.list.length > 0 && overlap < minNeeded && groups.size > 1) continue;
                    if (stopLookup.list.length > 0 && overlap === 0 && !gtfsHint) continue;

                    let score = overlap * 100 + Math.min(trips.length, 50);
                    if (routeNameLow && grp.longName && routeNameLow.includes(grp.longName.toLowerCase().slice(0, 8))) score += 40;
                    if (score > bestScore) {
                        bestScore = score;
                        bestCandidate = trips;
                    }
                }
            } catch (e) {
                console.warn('[resolveRealGtfsTripsForCustom]', e.message);
            }
        }

        if (!bestCandidate || bestCandidate.length === 0) return [];

        return bestCandidate.map(tr => {
            const mappedStops = tr.stops.map(st => {
                const matchedCustom = stopLookup.match(st.name);
                return {
                    name: st.name,
                    zone: matchedCustom && matchedCustom.zone ? matchedCustom.zone : (st.zone || '1'),
                    time: st.time || '',
                    type: (st.req || (matchedCustom && matchedCustom.req)) ? 'z' : 'n',
                    audio: matchedCustom && matchedCustom.audio ? matchedCustom.audio : ''
                };
            });
            return {
                spoj: tr.no,
                smer: mappedStops[mappedStops.length - 1].name,
                odjezd: mappedStops[0].time || tr.firstTime || '08:00',
                zastavky: mappedStops
            };
        });
    } catch (e) {
        console.warn('[resolveRealGtfsTripsForCustom err]', e);
        return [];
    }
}

async function loadJsonDataAsync(jsonId) {
    try {
        let p = getUniversalPath('data', `${jsonId}.json`);
        if (!p) {
            const resolvedId = getJsonRouteId(jsonId);
            if (resolvedId) p = getUniversalPath('data', `${resolvedId}.json`);
        }
        if (p && fs.existsSync(p)) {
            const content = fs.readFileSync(p, 'utf-8');
            const parsed = JSON.parse(content);
            if (parsed && !Array.isArray(parsed) && Array.isArray(parsed.trips) && parsed.trips.length > 0) {
                return normalizeJsonRouteTrips(parsed, jsonId);
            }
            const cacheKey = `${p}::${fs.statSync(p).mtimeMs}`;
            if (_RESOLVED_GTFS_JSON_CACHE.has(cacheKey)) {
                return _RESOLVED_GTFS_JSON_CACHE.get(cacheKey);
            }
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && String(parsed.type || '').toLowerCase() !== 'fiktivni') {
                const resolved = await resolveRealGtfsTripsForCustom(parsed, parsed.stops || []);
                if (resolved.length > 0) {
                    _RESOLVED_GTFS_JSON_CACHE.set(cacheKey, resolved);
                    return resolved;
                }
            }
            return normalizeJsonRouteTrips(parsed, jsonId);
        }
    } catch (e) {
        console.error('[loadJsonDataAsync] Chyba:', e);
    }
    return [];
}

function loadJsonData(jsonId) {
    try {
        let p = getUniversalPath('data', `${jsonId}.json`);
        if (!p) {
            const resolvedId = getJsonRouteId(jsonId);
            if (resolvedId) p = getUniversalPath('data', `${resolvedId}.json`);
        }
        if (p && fs.existsSync(p)) {
            const content = fs.readFileSync(p, 'utf-8');
            const parsed = JSON.parse(content);
            return normalizeJsonRouteTrips(parsed, jsonId);
        }
    } catch (e) {
        console.error('[loadJsonData] Chyba:', e);
    }
    return [];
}

function extractGeneralSoundsFromJson(rawJson) {
    if (!rawJson || typeof rawJson !== 'object') return null;
    const obj = Array.isArray(rawJson) ? rawJson[0] : rawJson;
    if (!obj || typeof obj !== 'object') return null;
    const gs = (obj.general_sounds && typeof obj.general_sounds === 'object') ? obj.general_sounds : {};
    const pick = (gKey, legacyKey) => {
        const entry = gs[gKey];
        const raw = (entry && entry.snd && (entry.snd.name || entry.snd.file))
            || (obj[legacyKey] && (obj[legacyKey].name || obj[legacyKey].file))
            || '';
        return raw ? path.basename(String(raw).trim()) : '';
    };
    const next = pick('next', 'ann_next');
    const req = pick('req', 'ann_req');
    const terminus = pick('terminus', 'ann_term');
    return (next || req || terminus) ? { next, req, terminus } : null;
}

function parseGeneralSoundsFromTextLines(lines) {
    if (!Array.isArray(lines)) return null;
    const out = { next: '', req: '', terminus: '' };
    for (const rawLine of lines) {
        const line = String(rawLine || '').trim();
        if (line.startsWith('Zvuk_Pristi_Zastavka:')) {
            out.next = path.basename(line.replace('Zvuk_Pristi_Zastavka:', '').replace(/"/g, '').trim());
        } else if (line.startsWith('Zvuk_Zastavka_Na_Znameni:')) {
            out.req = path.basename(line.replace('Zvuk_Zastavka_Na_Znameni:', '').replace(/"/g, '').trim());
        } else if (line.startsWith('Zvuk_Konecna_Zastavka:')) {
            out.terminus = path.basename(line.replace('Zvuk_Konecna_Zastavka:', '').replace(/"/g, '').trim());
        }
    }
    return (out.next || out.req || out.terminus) ? out : null;
}

function mergeCustomGeneralSounds(baseGs, overrideGs) {
    const next = (overrideGs && overrideGs.next) || (baseGs && baseGs.next) || '';
    const req = (overrideGs && overrideGs.req) || (baseGs && baseGs.req) || '';
    const terminus = (overrideGs && overrideGs.terminus) || (baseGs && baseGs.terminus) || '';
    return (next || req || terminus) ? { next, req, terminus } : null;
}

function isCustomRouteKey(val) {
    const s = String(val || '').trim().toLowerCase();
    if (!s) return false;
    return s.startsWith('user_') || s.startsWith('comm_') || s.startsWith('custom_') || s.startsWith('custom:::') || s.includes('_custom');
}

function registerCustomGeneralSounds(customSounds, ...keys) {
    if (!customSounds) return;
    for (const k of keys) {
        if (k !== undefined && k !== null) {
            const ks = String(k).trim();
            if (ks && isCustomRouteKey(ks)) {
                _CUSTOM_GENERAL_SOUNDS_BY_ROUTE.set(ks, customSounds);
            }
        }
    }
}

function lookupCustomGeneralSounds(routeId, lineNum) {
    const explicitId = String(routeId || '').trim();
    const rawLine = String(lineNum || '').trim();
    const cands = [explicitId].filter(Boolean);
    if (!explicitId && isCustomRouteKey(rawLine)) {
        cands.push(rawLine, cleanLineDisplay(rawLine));
    }

    for (const c of cands) {
        if (_CUSTOM_GENERAL_SOUNDS_BY_ROUTE.has(c)) {
            return _CUSTOM_GENERAL_SOUNDS_BY_ROUTE.get(c);
        }
    }

    // Oficiální GTFS / vestavěná linka nesmí nikdy převzít obecné hlášení z fiktivní nebo komunitní linky se stejným číslem
    if (explicitId && !isCustomRouteKey(explicitId)) {
        const exactJson = getJsonRouteId(explicitId, false);
        if (exactJson && isCustomRouteKey(exactJson)) {
            const gs = extractGeneralSoundsFromJson(loadRawJsonRoute(exactJson));
            if (gs) {
                registerCustomGeneralSounds(gs, explicitId, exactJson);
                return gs;
            }
        }
        return null;
    }

    for (const c of cands) {
        if (!c) continue;
        const jId = getJsonRouteId(c, false);
        if (jId) {
            const gs = extractGeneralSoundsFromJson(loadRawJsonRoute(jId));
            if (gs) {
                registerCustomGeneralSounds(gs, c, jId);
                return gs;
            }
        }
        if (isCustomRouteKey(c)) {
            const safeNum = cleanLineDisplay(c).replace(/[^a-zA-Z0-9_-]/g, '_');
            for (const txtName of [`${c}.txt`, `${safeNum}_custom.txt`]) {
                const tp = getUniversalPath('linky', txtName);
                if (tp && fs.existsSync(tp)) {
                    try {
                        const txtLines = fs.readFileSync(tp, 'utf8').split(/\r?\n/);
                        const gsTxt = parseGeneralSoundsFromTextLines(txtLines);
                        if (gsTxt) {
                            registerCustomGeneralSounds(gsTxt, c);
                            return gsTxt;
                        }
                    } catch (_) { }
                }
            }
            const scanDirs = [path.join(PATH_USERDATA, 'data'), path.join(PATH_EXE, 'data'), path.join(PATH_DEV, 'data')].filter(Boolean);
            for (const dir of scanDirs) {
                if (!fs.existsSync(dir)) continue;
                try {
                    for (const f of fs.readdirSync(dir)) {
                        if (!f.endsWith('.json') || _JSON_IGNORED_FILES.has(f.replace('.json', '')) || f.startsWith('_')) continue;
                        const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
                        if (parsed && typeof parsed === 'object' && (String(parsed.id || '') === c || f.replace('.json', '') === c)) {
                            const gsMatch = extractGeneralSoundsFromJson(parsed);
                            if (gsMatch) {
                                registerCustomGeneralSounds(gsMatch, c, f.replace('.json', ''));
                                return gsMatch;
                            }
                        }
                    }
                } catch (_) { }
            }
        }
    }
    return null;
}

function loadRawJsonRoute(jsonId) {
    try {
        let p = getUniversalPath('data', `${jsonId}.json`);
        if (!p) {
            const resolvedId = getJsonRouteId(jsonId);
            if (resolvedId) p = getUniversalPath('data', `${resolvedId}.json`);
        }
        if (p && fs.existsSync(p)) {
            const content = fs.readFileSync(p, 'utf-8');
            return JSON.parse(content);
        }
    } catch (e) {
        console.error('[loadRawJsonRoute] Chyba:', e);
    }
    return null;
}
global.loadRawJsonRoute = loadRawJsonRoute;

function extractSpojNumber(tripId, routeId) {
    let cleanTrip = cleanStr(tripId);
    let routeNumeric = routeId.trim().replace(/\D/g, '');
    let parts = cleanTrip.split(/[-_]/);
    for (let i = 0; i < parts.length - 1; i++) {
        let pClean = parts[i].replace(/\D/g, '');
        if (pClean === routeNumeric || (routeNumeric.length >= 3 && pClean.endsWith(routeNumeric))) {
            let cand = parts[i + 1].replace(/\D/g, '').replace(/^0+/, '');
            if (cand) return cand;
        }
    }
    let numericTrip = cleanTrip.replace(/\D/g, '');
    if (routeNumeric.length > 0 && numericTrip.includes(routeNumeric)) {
        let splitParts = numericTrip.split(routeNumeric);
        let suffix = splitParts[splitParts.length - 1];
        if (suffix.length > 0) {
            if (suffix.length > 3 && (suffix.endsWith('1') || suffix.endsWith('2'))) { suffix = suffix.slice(0, -1); }
            let cleaned = suffix.replace(/^0+/, '');
            if (cleaned.length > 0) return cleaned;
        }
    }
    let match = cleanTrip.match(/_(\d+)$|-(\d+)$/);
    if (match) return match[1] ? match[1].replace(/^0+/, '') : match[2].replace(/^0+/, '');
    let last3 = numericTrip.slice(-3).replace(/^0+/, '');
    if (last3.length > 0) return last3;
    return numericTrip.slice(-1) || '1';
}

function getActiveServiceIds(db) {
    if (!db) return [];
    try {
        const today = new Date();
        const yyyymmdd = today.getFullYear() + String(today.getMonth() + 1).padStart(2, '0') + String(today.getDate()).padStart(2, '0');
        const dayOfWeekStr = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][today.getDay()];

        let query = `
            SELECT service_id FROM calendar 
            WHERE start_date <= ? AND end_date >= ? AND ${dayOfWeekStr} = 1
        `;
        let stmt = db.prepare(query);
        stmt.bind([yyyymmdd, yyyymmdd]);
        let active = new Set();
        while (stmt.step()) active.add(stmt.getAsObject().service_id);
        stmt.free();

        let exQuery = `SELECT service_id, exception_type FROM calendar_dates WHERE date = ?`;
        let stmt2 = db.prepare(exQuery);
        stmt2.bind([yyyymmdd]);
        while (stmt2.step()) {
            let row = stmt2.getAsObject();
            if (row.exception_type === 1) active.add(row.service_id);
            else if (row.exception_type === 2) active.delete(row.service_id);
        }
        stmt2.free();

        return Array.from(active);
    } catch (e) {
        return [];
    }
}

function parseJsonTripId(tripId) {
    if (!tripId) return null;
    if (tripId.startsWith('json:::')) {
        const parts = tripId.split(':::');
        return { jsonId: parts[1], spojNum: parseInt(parts[2], 10) || 1 };
    }
    if (tripId.startsWith('json_')) {
        const lastUnderscore = tripId.lastIndexOf('_');
        if (lastUnderscore > 5) {
            return {
                jsonId: tripId.substring(5, lastUnderscore),
                spojNum: parseInt(tripId.substring(lastUnderscore + 1), 10) || 1
            };
        }
        return { jsonId: tripId.replace('json_', ''), spojNum: 1 };
    }
    return null;
}

function getRouteIdsForShortName(routeId, db) {
    if (!db) return [routeId];
    try {
        let clean = String(routeId).trim();
        let rIds = new Set();
        let shortNames = new Set();

        let stmt1 = db.prepare("SELECT route_id, route_short_name FROM routes WHERE (route_type = '3' OR route_type = 3) AND (route_id = ? OR route_short_name = ?)");
        stmt1.bind([clean, clean]);
        while (stmt1.step()) {
            let row = stmt1.getAsObject();
            if (row.route_id) rIds.add(row.route_id);
            if (row.route_short_name && String(row.route_short_name).trim().length > 0) {
                shortNames.add(String(row.route_short_name).trim());
            }
        }
        stmt1.free();

        if (rIds.size === 0 && /^\d+$/.test(clean)) {
            let stmt2 = db.prepare("SELECT route_id, route_short_name FROM routes WHERE (route_type = '3' OR route_type = 3) AND (route_short_name LIKE ? OR route_id = ?)");
            stmt2.bind(['%' + clean, clean]);
            while (stmt2.step()) {
                let row = stmt2.getAsObject();
                let sn = String(row.route_short_name || '').trim();
                let rid = String(row.route_id || '').trim();
                if (sn === clean || sn.endsWith(clean) || rid === clean) {
                    if (row.route_id) rIds.add(row.route_id);
                    if (sn.length > 0) shortNames.add(sn);
                }
            }
            stmt2.free();
        }

        for (let sn of shortNames) {
            let stmt3 = db.prepare("SELECT route_id FROM routes WHERE (route_type = '3' OR route_type = 3) AND route_short_name = ?");
            stmt3.bind([sn]);
            while (stmt3.step()) {
                let row = stmt3.getAsObject();
                if (row.route_id) rIds.add(row.route_id);
            }
            stmt3.free();
        }

        if (!rIds.has(clean)) rIds.add(clean);
        return Array.from(rIds);
    } catch (e) {
        return [routeId];
    }
}

async function getDbTargetsForRoute(routeId) {
    await ensureGtfsCache();
    await ensureCrCache();
    const cleanId = String(routeId).trim();

    // 1. Prioritize IDPK database: if route has trips in IDPK, strictly use IDPK only!
    if (idpkDb) {
        const rIds = getRouteIdsForShortName(cleanId, idpkDb);
        let has = false;
        try {
            let stmt = idpkDb.prepare(`SELECT 1 FROM trips WHERE route_id IN (${rIds.map(() => '?').join(',')}) LIMIT 1`);
            stmt.bind(rIds);
            if (stmt.step()) has = true;
            stmt.free();
        } catch (_) { }
        if (has) {
            return [{ db: idpkDb, rIds, isCr: false }];
        }
    }

    // 2. Only if not in IDPK, query national CR database
    if (crDb) {
        const rIds = getRouteIdsForShortName(cleanId, crDb);
        let has = false;
        try {
            let stmt = crDb.prepare(`SELECT 1 FROM trips WHERE route_id IN (${rIds.map(() => '?').join(',')}) LIMIT 1`);
            stmt.bind(rIds);
            if (stmt.step()) has = true;
            stmt.free();
        } catch (_) { }
        if (has) {
            return [{ db: crDb, rIds, isCr: true }];
        }
    }

    if (idpkDb) return [{ db: idpkDb, rIds: getRouteIdsForShortName(cleanId, idpkDb), isCr: false }];
    if (crDb) return [{ db: crDb, rIds: getRouteIdsForShortName(cleanId, crDb), isCr: true }];
    return [];
}

async function findRouteId(shortName, exactRouteId = null) {
    await ensureGtfsCache();
    await ensureCrCache();
    let query = "SELECT route_id, route_short_name FROM routes WHERE (route_type = '3' OR route_type = 3)";

    const sClean = String(shortName || '').trim();
    const eClean = String(exactRouteId || '').trim();

    const scanDb = (db) => {
        if (!db) return null;
        let exactShort = null;
        let suffixShort = null;
        let exactIdMatch = null;
        try {
            let stmt = db.prepare(query);
            while (stmt.step()) {
                let row = stmt.getAsObject();
                const rId = row.route_id;
                const rIdClean = String(rId || '').trim();
                const rShortClean = String(row.route_short_name || '').trim();

                if (!exactShort && ((eClean && rShortClean === eClean) || (sClean && rShortClean === sClean))) {
                    exactShort = rId;
                    break;
                }
                if (!suffixShort && ((sClean.length >= 3 && rShortClean.endsWith(sClean)) || (eClean.length >= 3 && rShortClean.endsWith(eClean)))) {
                    suffixShort = rId;
                }
                if (!exactIdMatch && ((eClean && rIdClean === eClean) || (sClean && rIdClean === sClean))) {
                    exactIdMatch = rId;
                }
            }
            stmt.free();
        } catch (e) { console.error(e); }
        return exactShort || suffixShort || exactIdMatch || null;
    };

    let found = scanDb(idpkDb);
    if (!found && crDb) found = scanDb(crDb);
    if (found) return found;

    let jsonId = getJsonRouteId(shortName) || (exactRouteId ? getJsonRouteId(exactRouteId) : null);
    if (jsonId) return jsonId;

    return null;
}

ipcMain.handle('process-hybrid-file', async (event, fileContent) => {
    try {
        const lines = fileContent.split('\n').map(l => l.trim()).filter(l => l.length > 0);
        let targetLinkospoj = ""; let textFileStops = []; let textFileTrips = []; let section = '';
        const textGeneralSounds = parseGeneralSoundsFromTextLines(lines);
        for (let line of lines) {
            if (line.toUpperCase().includes('GTFS-DATA')) continue;
            if (line.startsWith('Linkospoj:') || line.startsWith('Linka:')) { targetLinkospoj = line.replace('Linkospoj:', '').replace('Linka:', '').replace(/"/g, '').trim(); }
            else if (line.startsWith('Zastávky:') || line.startsWith('Zastavky:')) { section = 'stops'; }
            else if (line.startsWith('Spoje:')) { section = 'trips'; }
            else if (section === 'stops') { if (line.includes('|')) textFileStops.push(line); }
            else if (section === 'trips') { if (line.includes('|')) textFileTrips.push(line); }
        }
        if (!targetLinkospoj || targetLinkospoj.length < 1) return { error: "Chybný formát Linky" };

        let rawRoutePart = targetLinkospoj.includes('/') ? targetLinkospoj.split('/')[0].trim() : targetLinkospoj.trim();
        let spojNum = targetLinkospoj.includes('/') ? targetLinkospoj.split('/')[1].trim().replace(/\D/g, '') : "";
        const isExplicitCustomInput = isCustomRouteKey(rawRoutePart) || Boolean(textGeneralSounds);
        let jsonMatchId = getJsonRouteId(rawRoutePart, isExplicitCustomInput);

        let exactRouteId = rawRoutePart;
        if (!jsonMatchId && !rawRoutePart.startsWith('user_') && !rawRoutePart.startsWith('comm_') && !rawRoutePart.includes('_custom')) {
            exactRouteId = rawRoutePart.replace(/\D/g, '');
        }

        let customRoutes = getUnlockedCustomRoutes();
        let linkaNum = exactRouteId;
        let forcedRouteId = null;

        if (exactRouteId.includes('|')) {
            let parts = exactRouteId.split('|');
            forcedRouteId = parts[2] ? parts[2].trim() : null;
            linkaNum = parts[0].trim();
        } else if (exactRouteId.length >= 5 && !customRoutes.has(exactRouteId) && !jsonMatchId) {
            linkaNum = exactRouteId.slice(-3).replace(/^0+/, '');
        } else if (!jsonMatchId) {
            linkaNum = exactRouteId.replace(/^0+/, '');
        }

        let isJsonMatch = false;
        let jsonId = jsonMatchId || (isExplicitCustomInput ? (getJsonRouteId(linkaNum, true) || getJsonRouteId(exactRouteId, true)) : getJsonRouteId(exactRouteId, false));
        let routeId = null;
        let routeName = "";
        let jsonGeneralSounds = null;

        if (jsonId) {
            const rawJson = typeof loadRawJsonRoute === 'function' ? loadRawJsonRoute(jsonId) : null;
            jsonGeneralSounds = extractGeneralSoundsFromJson(rawJson);
            if (rawJson && rawJson.name) routeName = rawJson.name;
            const hasExplicitTrips = Boolean(rawJson && Array.isArray(rawJson.trips) && rawJson.trips.length > 0);
            const isPureCustom = Boolean(rawJson && (rawJson.is_custom || rawJson.source === 'manual' || rawJson.source === 'comm' || rawJson.type === 'fiktivni' || rawJson.source === 'doc' || hasExplicitTrips));
            if (!isPureCustom && rawJson && (rawJson.source === 'gtfs' || rawJson.license || rawJson.gtfs_route_id)) {
                const cand = rawJson.license || rawJson.gtfs_route_id || rawJson.num || linkaNum;
                const foundGId = await findRouteId(rawJson.num || linkaNum, cand);
                if (foundGId && !foundGId.startsWith('user_') && !foundGId.startsWith('comm_')) {
                    routeId = foundGId;
                    linkaNum = cleanLineDisplay(rawJson.num || linkaNum);
                    isJsonMatch = false;
                } else {
                    linkaNum = cleanLineDisplay(rawJson.num || linkaNum);
                    isJsonMatch = true;
                    routeId = jsonId;
                }
            } else {
                linkaNum = cleanLineDisplay(rawJson ? (rawJson.num || linkaNum) : linkaNum);
                isJsonMatch = true;
                routeId = jsonId;
            }
        } else if (forcedRouteId) {
            routeId = forcedRouteId;
        } else {
            const isCustomTextFile = Boolean(
                rawRoutePart.startsWith('user_') ||
                rawRoutePart.startsWith('comm_') ||
                rawRoutePart.includes('_custom')
            );
            if (!isCustomTextFile) {
                routeId = await findRouteId(linkaNum, exactRouteId);
            }
            if (!routeId) {
                if (textFileStops.length > 0) {
                    const parsedStops = textFileStops.map(line => {
                        let parts = line.split('|');
                        let soundPart = parts[0].trim();
                        let stopName = soundPart.includes('=') ? soundPart.split('=')[0].trim() : soundPart;
                        let audio = (soundPart.includes('=') ? soundPart.split('=')[1].trim() : soundPart).replace(/"/g, '');
                        let display = stopName;
                        let zone = "1";
                        let time = "";
                        let type = "";
                        for (let p of parts) {
                            let pt = p.trim();
                            if (pt.startsWith('Display:')) display = pt.replace('Display:', '').trim();
                            else if (pt.startsWith('Tarifní zona:')) zone = cleanZones(pt.replace('Tarifní zona:', '').trim());
                            else if (pt.startsWith('Čas:')) time = pt.replace('Čas:', '').trim();
                            else if (pt.includes('ZZ') || pt.includes('KZ')) type = 'z';
                        }
                        return { audio, name: display || stopName, zone: cleanZones(zone), time, type };
                    });

                    const parsedStopsByName = new Map();
                    parsedStops.forEach(ps => {
                        if (ps && ps.name && !parsedStopsByName.has(ps.name.toLowerCase())) {
                            parsedStopsByName.set(ps.name.toLowerCase(), ps);
                        }
                    });

                    const customRouteKey = 'custom_' + cleanLineDisplay(linkaNum).toLowerCase().replace(/[^a-z0-9_-]/g, '_');
                    const cleanNum = cleanLineDisplay(linkaNum);
                    let start1 = parsedStops[0].name;
                    let start2 = parsedStops[parsedStops.length - 1].name;
                    let isBidirectional = parsedStops.length >= 2 && start1 !== start2;

                    const trips = [];
                    if (textFileTrips.length > 0) {
                        textFileTrips.forEach((tLine, tIdx) => {
                            const tParts = tLine.split('|').map(x => x.trim());
                            const sNo = parseInt(tParts[0], 10) || (tIdx + 1);
                            const seqRaw = tParts[2] || '';
                            const tStops = seqRaw.split(';').map(tok => tok.trim()).filter(Boolean).map(tok => {
                                const atIdx = tok.lastIndexOf('@');
                                const sName = atIdx > 0 ? tok.slice(0, atIdx).trim() : tok;
                                const sTime = atIdx > 0 ? tok.slice(atIdx + 1).trim() : '';
                                const base = parsedStopsByName.get(sName.toLowerCase()) || { name: sName, audio: sName, zone: '1', type: '' };
                                return { ...base, time: sTime || base.time || '08:00' };
                            });
                            if (tStops.length >= 2) {
                                trips.push({
                                    tripId: `custom:::${customRouteKey}:::${sNo}`,
                                    spojNum: sNo,
                                    start: tStops[0].name,
                                    dest: tStops[tStops.length - 1].name,
                                    time: tStops[0].time,
                                    stops: tStops
                                });
                            }
                        });
                    }

                    const resolvedCustomTrips = textFileTrips.length === 0
                        ? await resolveRealGtfsTripsForCustom({ num: cleanNum, name: routeName, type: 'realna', source: 'custom' }, parsedStops)
                        : [];

                    if (trips.length === 0 && resolvedCustomTrips.length > 0) {
                        resolvedCustomTrips.forEach(rt => {
                            const sNo = rt.spoj;
                            trips.push({
                                tripId: `custom:::${customRouteKey}:::${sNo}`,
                                spojNum: sNo,
                                start: rt.zastavky[0].name,
                                dest: rt.smer,
                                time: rt.odjezd,
                                stops: rt.zastavky
                            });
                        });
                    }

                    if (trips.length > 0) {
                        const startsSet = new Set();
                        const destsMap = {};
                        trips.forEach(tr => {
                            startsSet.add(tr.start);
                            if (!destsMap[tr.start]) destsMap[tr.start] = [];
                            if (!destsMap[tr.start].includes(tr.dest)) destsMap[tr.start].push(tr.dest);
                        });
                        CUSTOM_ROUTES_CACHE.set(customRouteKey, {
                            routeId: customRouteKey,
                            lineNum: cleanNum,
                            starts: Array.from(startsSet),
                            destsMap: destsMap,
                            trips: trips
                        });
                    } else {
                        const forwardStops = parsedStops.map((s, idx) => {
                            let t = s.time;
                            if (!t) {
                                let m = idx * 3;
                                let hh = String(6 + Math.floor(m / 60)).padStart(2, '0');
                                let mm = String(m % 60).padStart(2, '0');
                                t = `${hh}:${mm}`;
                            }
                            return { ...s, time: t };
                        });

                        const backwardStops = isBidirectional ? parsedStops.slice().reverse().map((s, idx) => {
                            let m = idx * 3;
                            let hh = String(7 + Math.floor(m / 60)).padStart(2, '0');
                            let mm = String(m % 60).padStart(2, '0');
                            return { ...s, time: `${hh}:${mm}` };
                        }) : [];

                        [1, 3, 5, 7].forEach((sNo, sIdx) => {
                            const startH = 6 + sIdx * 2;
                            const tStops = forwardStops.map((st, idx) => {
                                let m = idx * 3;
                                let hh = String(startH + Math.floor(m / 60)).padStart(2, '0');
                                let mm = String(m % 60).padStart(2, '0');
                                return { ...st, time: `${hh}:${mm}` };
                            });
                            trips.push({
                                tripId: `custom:::${customRouteKey}:::${sNo}`,
                                spojNum: sNo,
                                start: start1,
                                dest: start2,
                                time: tStops[0].time,
                                stops: tStops
                            });
                        });

                        if (isBidirectional) {
                            [2, 4, 6, 8].forEach((sNo, sIdx) => {
                                const startH = 7 + sIdx * 2;
                                const tStops = backwardStops.map((st, idx) => {
                                    let m = idx * 3;
                                    let hh = String(startH + Math.floor(m / 60)).padStart(2, '0');
                                    let mm = String(m % 60).padStart(2, '0');
                                    return { ...st, time: `${hh}:${mm}` };
                                });
                                trips.push({
                                    tripId: `custom:::${customRouteKey}:::${sNo}`,
                                    spojNum: sNo,
                                    start: start2,
                                    dest: start1,
                                    time: tStops[0].time,
                                    stops: tStops
                                });
                            });
                        }

                        CUSTOM_ROUTES_CACHE.set(customRouteKey, {
                            routeId: customRouteKey,
                            lineNum: cleanNum,
                            starts: isBidirectional ? [start1, start2] : [start1],
                            destsMap: isBidirectional ? {
                                [start1]: [start2],
                                [start2]: [start1]
                            } : {
                                [start1]: [start1]
                            },
                            trips: trips
                        });
                    }

                    const resolvedCustomSounds = mergeCustomGeneralSounds(jsonGeneralSounds, textGeneralSounds);
                    registerCustomGeneralSounds(resolvedCustomSounds, customRouteKey, routeId, jsonId, rawRoutePart);

                    if (spojNum) {
                        const sNumInt = parseInt(spojNum, 10) || 1;
                        const matchTrip = trips.find(t => t.spojNum === sNumInt) || trips[0];
                        return {
                            success: true,
                            line: cleanNum,
                            routeId: customRouteKey,
                            linkospoj: targetLinkospoj,
                            destination: matchTrip.dest,
                            stops: matchTrip.stops,
                            customSounds: resolvedCustomSounds,
                            isCustomRoute: true
                        };
                    }

                    return {
                        isTemplate: true,
                        lineNum: cleanNum,
                        routeId: customRouteKey,
                        routeName: routeName,
                        stopMap: parseTextFileStopsToMap(textFileStops),
                        customSounds: resolvedCustomSounds,
                        isCustomRoute: true
                    };
                }
                return { error: `Linka ${exactRouteId} nenalezena v GTFS` };
            }
        }

        const isHybridCustomFlag = Boolean(
            jsonId ||
            textGeneralSounds ||
            rawRoutePart.startsWith('user_') ||
            rawRoutePart.startsWith('comm_') ||
            rawRoutePart.includes('_custom') ||
            (routeId && (String(routeId).startsWith('user_') || String(routeId).startsWith('comm_') || String(routeId).startsWith('custom_')))
        );
        if (isHybridCustomFlag && !jsonGeneralSounds && linkaNum) {
            const fallbackJId = getJsonRouteId(routeId || rawRoutePart, false) || getJsonRouteId(linkaNum, true);
            if (fallbackJId) jsonGeneralSounds = extractGeneralSoundsFromJson(loadRawJsonRoute(fallbackJId));
        }
        const resolvedCustomSounds = isHybridCustomFlag ? mergeCustomGeneralSounds(jsonGeneralSounds, textGeneralSounds) : null;
        if (isHybridCustomFlag && resolvedCustomSounds) {
            registerCustomGeneralSounds(resolvedCustomSounds, routeId, jsonId, rawRoutePart);
        }

        if (!spojNum) return { isTemplate: true, lineNum: cleanLineDisplay(linkaNum), routeId: routeId, routeName: routeName, stopMap: parseTextFileStopsToMap(textFileStops), customSounds: resolvedCustomSounds, isCustomRoute: isHybridCustomFlag };

        let tripId = await findTripId(routeId, spojNum);
        if (!tripId) return { error: `Spoj ${spojNum} nenalezen` };

        let gtfsStops = await getGtfsStopsForTrip(tripId);
        if (gtfsStops.length === 0) return { error: `Spoj ${spojNum} nemá data.` };

        let finalStops = mergeStops(gtfsStops, textFileStops);
        return { success: true, line: linkaNum, routeId: routeId, linkospoj: targetLinkospoj, destination: await getHeadsign(tripId), stops: finalStops, customSounds: resolvedCustomSounds, isCustomRoute: isHybridCustomFlag };
    } catch (e) { return { error: "Chyba: " + e.message }; }
});

ipcMain.handle('hybrid-get-trip-data', async (event, { tripId, stopMapObj, routeId, lineNum } = {}) => {
    try {
        if (tripId && tripId.startsWith('custom:::')) {
            const parts = tripId.split(':::');
            const customRouteKey = parts[1];
            const spojNum = parseInt(parts[2], 10) || 1;
            const cRoute = CUSTOM_ROUTES_CACHE.get(customRouteKey);
            if (cRoute) {
                const trip = cRoute.trips.find(t => t.spojNum === spojNum) || cRoute.trips[0];
                if (trip) {
                    const finalStops = trip.stops.map(st => {
                        const explicitAudio = (st.audio || "").replace(/"/g, '').trim();
                        const explicitExists = explicitAudio && findExistingAudioFilePath(explicitAudio);
                        let res = resolveStopAudio(st.name, stopMapObj, { verifyExists: true });
                        if (!res && !explicitExists) {
                            res = resolveStopAudio(st.name, stopMapObj);
                        }
                        const chosenAudio = explicitExists
                            ? (res && res.source && res.source.startsWith('local_') ? res.audio : explicitAudio)
                            : (res ? res.audio : explicitAudio);
                        return {
                            audio: chosenAudio,
                            name: formatStopForDisplay(st.name),
                            zone: cleanZones(st.zone || "1"),
                            time: st.time || "",
                            type: st.type || "n"
                        };
                    });
                    return { stops: finalStops, destination: formatStopForDisplay(trip.dest), customSounds: lookupCustomGeneralSounds(customRouteKey, cRoute.lineNum) };
                }
            }
        }
        let gtfsStops = await getGtfsStopsForTrip(tripId);
        let finalStops = [];
        const stopMap = stopMapObj;
        for (let gStop of gtfsStops) {
            const explicitAudio = (gStop.audio || "").replace(/"/g, '').trim();
            const explicitExists = explicitAudio && findExistingAudioFilePath(explicitAudio);
            let res = resolveStopAudio(gStop.name, stopMap, { verifyExists: true });
            if (!res && !explicitExists) {
                res = resolveStopAudio(gStop.name, stopMap);
            }
            let finalName = formatStopForDisplay(gStop.name);
            let finalZone = gStop.zone;
            let finalTime = gStop.time;
            let finalType = gStop.type;
            let finalAudio = explicitExists
                ? (res && res.source && res.source.startsWith('local_') ? res.audio : explicitAudio)
                : (res ? res.audio : explicitAudio);
            if (res && res.lineData) {
                let parts = res.lineData.split('|');
                const checkAndGet = (key) => { let part = parts.find(p => p.trim().startsWith(key)); if (!part) return null; let colonIdx = part.indexOf(':'); if (colonIdx === -1) return null; let val = part.substring(colonIdx + 1).trim(); if (val === "") return null; return val.replace(/"/g, ''); };
                let tName = checkAndGet('Display'); if (tName) finalName = tName;
                let tZone = checkAndGet('Tarifní zona'); if (tZone) finalZone = tZone;
                let tTime = checkAndGet('Čas'); if (!finalTime && tTime) finalTime = tTime;
                let tOthers = checkAndGet('Další znaky'); if (tOthers && (tOthers.includes('ZZ') || tOthers.includes('KZ'))) finalType = 'z';
            }
            finalZone = cleanZones(finalZone);
            finalStops.push({ audio: finalAudio, name: finalName, zone: finalZone, time: finalTime, type: finalType });
        }
        return { stops: finalStops, destination: await getHeadsign(tripId), customSounds: (routeId || lineNum) ? lookupCustomGeneralSounds(routeId, lineNum) : null };
    } catch (e) { return { error: e.message }; }
});

function mergeStops(gtfsStops, textFileLines) {
    const localStopMap = parseTextFileStopsToMap(textFileLines);
    let finalStops = [];
    for (let i = 0; i < gtfsStops.length; i++) {
        let gStop = gtfsStops[i];
        let res = resolveStopAudio(gStop.name, localStopMap);
        let finalName = formatStopForDisplay(gStop.name);
        let finalZone = gStop.zone;
        let finalTime = gStop.time;
        let finalType = gStop.type;
        let finalAudio = res ? res.audio : (gStop.audio || "");
        if (res && res.lineData) {
            let parts = res.lineData.split('|');
            const checkAndGet = (key) => { let part = parts.find(p => p.trim().startsWith(key)); if (!part) return null; let colonIdx = part.indexOf(':'); if (colonIdx === -1) return null; let val = part.substring(colonIdx + 1).trim(); if (val === "") return null; return val.replace(/"/g, ''); };
            let tName = checkAndGet('Display'); if (tName) finalName = tName;
            let tZone = checkAndGet('Tarifní zona'); if (tZone) finalZone = tZone;
            let tTime = checkAndGet('Čas'); if (!finalTime && tTime) finalTime = tTime;
            let tOthers = checkAndGet('Další znaky'); if (tOthers && (tOthers.includes('ZZ') || tOthers.includes('KZ'))) finalType = 'z';
        }
        finalZone = cleanZones(finalZone);
        finalStops.push({ audio: finalAudio, name: finalName, zone: finalZone, time: finalTime, type: finalType });
    }
    return finalStops;
}

async function findTripId(routeId, cleanSpojNum) {
    if (CUSTOM_ROUTES_CACHE.has(routeId)) {
        return `custom:::${routeId}:::${cleanSpojNum}`;
    }
    let jsonId = getJsonRouteId(routeId);
    if (jsonId) return `json:::${jsonId}:::${cleanSpojNum}`;

    const targets = await getDbTargetsForRoute(routeId);
    let query = "SELECT trip_id FROM trips WHERE route_id = $r";
    let tidList = [];

    for (const { db, rIds } of targets) {
        if (!db) continue;
        for (const rid of rIds) {
            try {
                let stmt = db.prepare(query);
                stmt.bind({ $r: String(rid).trim() });
                while (stmt.step()) tidList.push(stmt.getAsObject().trip_id);
                stmt.free();
            } catch (e) { log.error(e); }
        }
    }

    for (let tid of tidList) {
        if (extractSpojNumber(tid, routeId) === cleanSpojNum) return tid;
    }

    return null;
}

async function getHeadsign(tripId) {
    if (tripId && tripId.startsWith('custom:::')) {
        const parts = tripId.split(':::');
        const customRouteKey = parts[1];
        const spojNum = parseInt(parts[2], 10) || 1;
        const cRoute = CUSTOM_ROUTES_CACHE.get(customRouteKey);
        if (cRoute) {
            const trip = cRoute.trips.find(t => t.spojNum === spojNum) || cRoute.trips[0];
            if (trip) return formatStopForDisplay(trip.dest);
        }
        return "";
    }
    const jsonInfo = parseJsonTripId(tripId);
    if (jsonInfo) {
        const data = await loadJsonDataAsync(jsonInfo.jsonId);
        const trip = data.find(t => t.spoj === jsonInfo.spojNum);
        return trip ? formatStopForDisplay(trip.smer) : "";
    }

    await ensureGtfsCache();
    await ensureCrCache();
    let query = "SELECT CASE WHEN trip_headsign = '' OR trip_headsign IS NULL THEN (SELECT s2.name FROM stop_times st2 JOIN stops s2 ON st2.stop_id = s2.stop_id WHERE st2.trip_id = trips.trip_id AND NOT (st2.pickup_type = '1' AND (st2.arrival_time = '' OR st2.arrival_time IS NULL)) ORDER BY st2.stop_sequence DESC LIMIT 1) ELSE trip_headsign END as headsign FROM trips WHERE trip_id = $t";

    const checkDbHeadsign = (db) => {
        if (!db) return null;
        try {
            let stmt = db.prepare(query);
            stmt.bind({ $t: tripId.trim() });
            if (stmt.step()) {
                let res = stmt.getAsObject().headsign;
                stmt.free();
                return formatStopForDisplay(res);
            }
            stmt.free();
        } catch (e) { console.error(e); }
        return null;
    };

    let hs = checkDbHeadsign(idpkDb);
    if (!hs && crDb) hs = checkDbHeadsign(crDb);
    return hs || "";
}

// ============================================================
// GTFS SQLITE (sql.js)
// ============================================================
const initSqlJs = require('sql.js');
let idpkDb = null;

let sqlJsPromise = null;
async function getSqlJs() {
    if (global.SQL) return global.SQL;
    if (sqlJsPromise) return sqlJsPromise;
    sqlJsPromise = (async () => {
        global.SQL = await initSqlJs({ locateFile: file => path.join(__dirname, 'node_modules', 'sql.js', 'dist', file) });
        return global.SQL;
    })();
    return sqlJsPromise;
}

let gtfsCachePromise = null;
async function ensureGtfsCache() {
    if (idpkDb) return idpkDb;
    if (gtfsCachePromise) return gtfsCachePromise;
    gtfsCachePromise = (async () => {
        try {
            log.info('[GTFS DB] Načítám IDPK DB do paměti...');
            const SQL = await getSqlJs();
            const dbPath = getDataFilePath('gtfs_stops_idpk.db');
            if (fs.existsSync(dbPath)) {
                const fileBuffer = fs.readFileSync(dbPath);
                idpkDb = new SQL.Database(fileBuffer);
            }
            return idpkDb;
        } finally {
            gtfsCachePromise = null;
        }
    })();
    return gtfsCachePromise;
}

function invalidateGtfsCache() {
    if (idpkDb) { idpkDb.close(); idpkDb = null; }
    if (crDb) { crDb.close(); crDb = null; }
    log.info('[GTFS Cache] DB invalidována.');
}

let crDb = null;
let crCachePromise = null;
function getCrDbPath() {
    let p0 = path.join(PATH_USERDATA, 'data', 'gtfs_stops_cr.db');
    if (fs.existsSync(p0) && fs.statSync(p0).size > 1000000) return p0;
    let p1 = getDataFilePath('gtfs_stops_cr.db');
    if (fs.existsSync(p1) && fs.statSync(p1).size > 1000000) return p1;
    let p2 = getDataFilePath('gtfs_stops_fallback.db');
    if (fs.existsSync(p2) && fs.statSync(p2).size > 1000000) return p2;
    return p0;
}
async function ensureCrCache() {
    if (crDb) return crDb;
    if (crCachePromise) return crCachePromise;
    crCachePromise = (async () => {
        try {
            const dbPath = getCrDbPath();
            if (fs.existsSync(dbPath)) {
                log.info('[GTFS DB] Načítám ČR DB do paměti (' + path.basename(dbPath) + ')...');
                const SQL = await getSqlJs();
                const fileBuffer = fs.readFileSync(dbPath);
                crDb = new SQL.Database(fileBuffer);
            }
            return crDb;
        } catch (e) {
            log.error('[ensureCrCache]', e);
            return null;
        } finally {
            crCachePromise = null;
        }
    })();
    return crCachePromise;
}

async function interpolateMissingTimes(stops) {
    let lastTimeInMins = 0;
    for (let i = 0; i < stops.length; i++) {
        if (stops[i].time) {
            let parts = stops[i].time.split(':');
            lastTimeInMins = parseInt(parts[0]) * 60 + parseInt(parts[1]);
        } else {
            let nextTimeInMins = null;
            let nextIndex = i;
            for (let j = i + 1; j < stops.length; j++) {
                if (stops[j].time) {
                    let parts = stops[j].time.split(':');
                    nextTimeInMins = parseInt(parts[0]) * 60 + parseInt(parts[1]);
                    nextIndex = j;
                    break;
                }
            }
            if (nextTimeInMins !== null && lastTimeInMins >= 0) {
                if (nextTimeInMins < lastTimeInMins) nextTimeInMins += 1440;
                let diff = nextTimeInMins - lastTimeInMins;
                let steps = nextIndex - i + 1;
                let stepSize = diff / steps;
                let currentMins = Math.round(lastTimeInMins + stepSize);
                lastTimeInMins = currentMins;
                let h = Math.floor(currentMins / 60) % 24;
                let m = ((currentMins % 60) + 60) % 60;
                stops[i].time = (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
            } else {
                lastTimeInMins += 2; // Arbitrary 2 mins if no data
                let h = Math.floor(lastTimeInMins / 60) % 24;
                let m = ((lastTimeInMins % 60) + 60) % 60;
                stops[i].time = (h < 10 ? '0' : '') + h + ':' + (m < 10 ? '0' : '') + m;
            }
        }
    }
}
async function getGtfsStopsForTrip(tripId, forceSilent = false) {
    if (tripId && tripId.startsWith('custom:::')) {
        const parts = tripId.split(':::');
        const customRouteKey = parts[1];
        const spojNum = parseInt(parts[2], 10) || 1;
        const cRoute = CUSTOM_ROUTES_CACHE.get(customRouteKey);
        if (cRoute) {
            const trip = cRoute.trips.find(t => t.spojNum === spojNum) || cRoute.trips[0];
            if (trip) {
                const sStops = trip.stops.map(st => ({
                    name: formatStopForDisplay(st.name),
                    zone: cleanZones(st.zone || "1"),
                    time: st.time || "",
                    type: st.type || "n",
                    seq: 0,
                    isPhoneDemand: false,
                    audio: forceSilent ? "" : (st.audio || "")
                }));
                if (forceSilent) sStops.isSilentRoute = true;
                return sStops;
            }
        }
        return [];
    }

    const jsonInfo = parseJsonTripId(tripId);
    if (jsonInfo) {
        const data = await loadJsonDataAsync(jsonInfo.jsonId);
        const trip = data.find(t => t.spoj === jsonInfo.spojNum);
        if (trip && Array.isArray(trip.zastavky)) {
            const sStops = trip.zastavky.map(z => {
                const sName = formatStopForDisplay(z.name || z.n || "");
                let zAudio = forceSilent ? "" : ((z.snd && z.snd.name) ? z.snd.name : (z.audio || ""));
                if (!forceSilent && !zAudio && sName) {
                    const fallbackRes = resolveStopAudio(sName, null, { verifyExists: true });
                    if (fallbackRes && fallbackRes.audio) zAudio = fallbackRes.audio;
                }
                return {
                    name: sName,
                    zone: cleanZones(z.zone || z.z || "1"),
                    time: z.time || "",
                    type: z.type || (z.req ? 'z' : 'n'),
                    seq: 0,
                    isPhoneDemand: false,
                    audio: zAudio
                };
            });
            await interpolateMissingTimes(sStops);
            if (forceSilent) sStops.isSilentRoute = true;
            return sStops;
        }
        return [];
    }

    await ensureGtfsCache();
    await ensureCrCache();
    let query = "SELECT st.arrival_time as time, st.pickup_type, s.name, st.stop_sequence as seq, s.zone_id, s.cisjr_id FROM stop_times st JOIN stops s ON st.stop_id = s.stop_id WHERE st.trip_id = $tripId AND NOT (st.pickup_type = '1' AND (st.arrival_time = '' OR st.arrival_time IS NULL)) ORDER BY st.stop_sequence";
    let fallbackQuery = "SELECT st.arrival_time as time, st.pickup_type, s.name, st.stop_sequence as seq, '' as zone_id, '' as cisjr_id FROM stop_times st JOIN stops s ON st.stop_id = s.stop_id WHERE st.trip_id = $tripId AND NOT (st.pickup_type = '1' AND (st.arrival_time = '' OR st.arrival_time IS NULL)) ORDER BY st.stop_sequence";
    let results = [];

    let zonesOverride = {};
    try {
        const overridePath = getUniversalPath('data', 'zones_override.json') || path.join(app.getPath('userData'), 'data', 'zones_override.json');
        if (overridePath && fs.existsSync(overridePath)) {
            zonesOverride = JSON.parse(fs.readFileSync(overridePath, 'utf8'));
        }
    } catch (e) { log.error("Failed to load zones_override.json: " + e); }

    const processRow = (row, isCr = false) => {
        if (row.pickup_type === '1' && (!row.time || row.time.trim() === '')) return;
        let type = (row.pickup_type === '2' || row.pickup_type === '3') ? 'z' : 'n';
        let timeStr = row.time ? row.time.substring(0, 5) : "";

        let stopName = formatStopForDisplay(row.name);

        let rawZone = row.zone_id || "";
        if (row.cisjr_id && zonesOverride[row.cisjr_id]) {
            rawZone = zonesOverride[row.cisjr_id];
        }

        let zonesList = rawZone.split(",").map(z => z.trim().replace(/^P/i, "")).filter(z => z !== "");
        let finalZone = zonesList.join("<br>");
        let isPhoneDemand = (row.pickup_type == 2 || row.pickup_type == 3);
        let finalAudio = "";
        // Databáze bez zvuku je VŽDY 100% bez zvuku, i kdyby existovala shoda názvu
        if (!isCr && !forceSilent) {
            let resAudio = resolveStopAudio(stopName);
            finalAudio = resAudio ? resAudio.audio : "";
        }
        results.push({ name: stopName, zone: finalZone, time: timeStr, type: type, seq: row.seq, isPhoneDemand: isPhoneDemand, audio: finalAudio });
    };

    const runStopsQuery = (db, isCr = false) => {
        if (!db) return false;
        let foundAny = false;
        try {
            let stmt = db.prepare(query);
            stmt.bind({ $tripId: tripId.trim() });
            while (stmt.step()) {
                processRow(stmt.getAsObject(), isCr);
                foundAny = true;
            }
            stmt.free();
        } catch (e) {
            try {
                let stmt = db.prepare(fallbackQuery);
                stmt.bind({ $tripId: tripId.trim() });
                while (stmt.step()) {
                    processRow(stmt.getAsObject(), isCr);
                    foundAny = true;
                }
                stmt.free();
            } catch (e2) {
                console.error("Fallback query also failed:", e2);
            }
        }
        return foundAny;
    };

    let hasStops = runStopsQuery(idpkDb, forceSilent);
    if (!hasStops && crDb) {
        runStopsQuery(crDb, true);
        results.isSilentRoute = true;
    }
    if (forceSilent) {
        results.isSilentRoute = true;
    }

    await interpolateMissingTimes(results);
    return results;
}

ipcMain.on('open-editor', () => {
    let editorWin = new BrowserWindow({
        width: 1000, height: 700, frame: true, title: "Editor vlastních linek",
        webPreferences: { nodeIntegration: true, contextIsolation: false },
        icon: path.join(__dirname, 'icon.ico'),
        backgroundColor: '#0f172a'
    });
    loadWindowFile(editorWin, 'editor.html');
});

ipcMain.on('open-community-routes', () => {
    closeAllGameWindows();
    CUSTOM_ROUTES_CACHE.clear();
    createLauncher({ mode: 'community' });
});

ipcMain.handle('editor-get-routes', () => {
    let routes = [];
    const customDataPath = path.join(PATH_USERDATA, 'data');
    if (fs.existsSync(customDataPath)) {
        fs.readdirSync(customDataPath).filter(f => f.endsWith('.json')).forEach(f => {
            try {
                const content = JSON.parse(fs.readFileSync(path.join(customDataPath, f), 'utf8'));
                routes.push({ id: f.replace('.json', ''), data: content });
            } catch (e) { }
        });
    }
    return routes;
});

ipcMain.handle('editor-save-route', (e, id, data) => {
    const safeId = _safeRouteFilenameBase(id);
    if (!safeId) return false;
    const customDataPath = path.join(PATH_USERDATA, 'data');
    if (!fs.existsSync(customDataPath)) fs.mkdirSync(customDataPath, { recursive: true });
    fs.writeFileSync(path.join(customDataPath, safeId + '.json'), JSON.stringify(data, null, 4));
    return true;
});

ipcMain.handle('editor-delete-route', (e, id) => {
    const safeId = _safeRouteFilenameBase(id);
    if (!safeId) return false;
    const p = path.join(PATH_USERDATA, 'data', safeId + '.json');
    if (fs.existsSync(p)) fs.unlinkSync(p);
    return true;
});

ipcMain.handle('editor-export-gtfs', async (e, routeId) => {
    await ensureGtfsCache();
    if (!idpkDb) return { success: false, msg: "Databáze není načtena" };

    // Získání spojů pro danou linku z tabulky trips, které jedou dnes
    const dz = idpkDb.prepare("SELECT trip_id FROM trips WHERE route_id = $r LIMIT 1");
    dz.bind({ $r: routeId });
    let trip = null;
    if (dz.step()) trip = dz.getAsObject().trip_id;
    dz.free();

    if (!trip) return { success: false, msg: "Nebyl nalezen žádný spoj pro export" };

    // Získat zastávky spojů
    let stops = [];
    try {
        let stmt = idpkDb.prepare("SELECT st.arrival_time as time, st.pickup_type, s.name, s.zone_id FROM stop_times st JOIN stops s ON st.stop_id = s.stop_id WHERE st.trip_id = $tripId AND NOT (st.pickup_type = '1' AND (st.arrival_time = '' OR st.arrival_time IS NULL)) ORDER BY st.stop_sequence");
        stmt.bind({ $tripId: trip });
        while (stmt.step()) {
            let row = stmt.getAsObject();
            let timeStr = row.time ? row.time.substring(0, 5) : "";
            stops.push({
                name: row.name,
                zone: row.zone_id || "",
                time: timeStr,
                na_znameni: (row.pickup_type == 2 || row.pickup_type == 3)
            });
        }
        stmt.free();
    } catch (err) { return { success: false, msg: "Chyba dotazu: " + err.message }; }

    const sablona = [{ "spoj": 1, "zastavky": stops }];

    const customDataPath = path.join(PATH_USERDATA, 'data');
    if (!fs.existsSync(customDataPath)) fs.mkdirSync(customDataPath, { recursive: true });
    fs.writeFileSync(path.join(customDataPath, routeId + '_export.json'), JSON.stringify(sablona, null, 4));

    return { success: true, id: routeId + '_export', msg: "Exportováno jako " + routeId + "_export.json" };
});

ipcMain.handle('gtfs-load-routes', async () => {
    const results = [];
    let customRoutes = getUnlockedCustomRoutes();

    // JSON linky ze složky data (komunitní, vytvořené přes GTFS, ručně nebo AI)
    try {
        let dirsToScan = [path.join(PATH_USERDATA, 'data'), path.join(PATH_EXE, 'data'), path.join(PATH_DEV, 'data'), path.join(process.resourcesPath || '', 'data')].filter(Boolean);
        const seenJsonRoutes = new Set();
        const IGNORED = _JSON_IGNORED_FILES;
        dirsToScan.forEach(dir => {
            if (fs.existsSync(dir)) {
                fs.readdirSync(dir).filter(f => f.endsWith('.json')).forEach(f => {
                    const base = f.replace('.json', '');
                    if (seenJsonRoutes.has(base) || IGNORED.has(base) || base.startsWith('_')) return;
                    seenJsonRoutes.add(base);
                    try {
                        const parsed = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
                        const lineNum = parsed.num || parsed.line || base;
                        const lineName = parsed.name || (`Linka ${lineNum}`);
                        const author = parsed.author_name || parsed.author || 'Uživatel';
                        const verTag = parsed.version ? ` (${parsed.version})` : '';
                        results.unshift(`${lineNum} | ${lineName}${verTag} · LINKA VYTVOŘENA: ${author} | ${base}`);
                    } catch (_) {
                        results.unshift(`${base} | Lokální JSON Linka ${base} | ${base}`);
                    }
                });
            }
        });
    } catch (e) { console.error('[gtfs-load-routes] scan error:', e); }

    await ensureGtfsCache();
    if (idpkDb) {
        try {
            let res = idpkDb.exec("SELECT route_id, route_short_name, route_long_name FROM routes WHERE (route_type = '3' OR route_type = 3)");
            if (res.length > 0) {
                let seenNames = new Set();
                res[0].values.forEach(v => {
                    let routeId = v[0].trim();
                    let routeShortOrig = v[1] ? v[1].trim() : "";
                    let routeLongOrig = v[2] ? v[2].trim() : "";

                    let routeShortClean = cleanStr(routeShortOrig);
                    let routeLongClean = cleanStr(routeLongOrig);

                    let key = `${routeShortClean} | ${routeLongClean}`;
                    if (seenNames.has(key)) return;
                    seenNames.add(key);

                    if (customRoutes.has(routeShortClean) || customRoutes.has(routeId)) {
                        results.push(`${routeShortOrig} | ${routeLongOrig} | ${routeId}`);
                        return;
                    }
                    const num = parseInt(routeShortClean);
                    if (!isNaN(num)) {
                        if (num === 440424 || num === 424) return;
                        const inRange = (num >= 400621 && num <= 405611) ||
                            (num >= 430432 && num <= 440649) ||
                            (num >= 450411 && num <= 475211) ||
                            (num >= 490722 && num <= 496711);
                        if (inRange) results.push(`${routeShortOrig} | ${routeLongOrig} | ${routeId}`);
                    }
                });
            }
        } catch (e) { console.error(e); }
    }
    return [...new Set(results)].sort();
});

ipcMain.handle('gtfs-get-start-stops', async (event, routeId) => {
    if (CUSTOM_ROUTES_CACHE.has(routeId)) {
        return CUSTOM_ROUTES_CACHE.get(routeId).starts;
    }
    let jsonId = getJsonRouteId(routeId);
    if (jsonId) {
        const data = await loadJsonDataAsync(jsonId);
        const starts = new Set();
        data.forEach(t => { if (t.zastavky && t.zastavky.length > 0) starts.add(shortenStopName(t.zastavky[0].name)); });
        return Array.from(starts).sort();
    }

    const targets = await getDbTargetsForRoute(routeId);
    let starts = new Set();

    for (const { db, rIds } of targets) {
        if (!db || !rIds.length) continue;
        let placeholders = rIds.map(() => '?').join(',');
        let query = `
            SELECT s.name 
            FROM trips t
            JOIN stop_times st ON t.trip_id = st.trip_id
            JOIN stops s ON st.stop_id = s.stop_id
            WHERE t.route_id IN (${placeholders})
            AND NOT (st.pickup_type = '1' AND (st.arrival_time = '' OR st.arrival_time IS NULL))
            AND st.stop_sequence = (
                SELECT MIN(stop_sequence) FROM stop_times WHERE trip_id = t.trip_id AND NOT (pickup_type = '1' AND (arrival_time = '' OR arrival_time IS NULL))
            )
        `;
        try {
            let stmt = db.prepare(query);
            stmt.bind(rIds);
            while (stmt.step()) starts.add(shortenStopName(stmt.getAsObject().name));
            stmt.free();
        } catch (e) { console.error('[gtfs-get-start-stops]', e); }
    }

    return Array.from(starts).sort();
});

ipcMain.handle('gtfs-get-destinations-from-start', async (event, { routeId, startStopName }) => {
    if (CUSTOM_ROUTES_CACHE.has(routeId)) {
        const cRoute = CUSTOM_ROUTES_CACHE.get(routeId);
        return cRoute.destsMap[startStopName] || cRoute.starts.filter(s => s !== startStopName);
    }
    let jsonId = getJsonRouteId(routeId);
    if (jsonId) {
        const data = await loadJsonDataAsync(jsonId);
        const dests = new Set();
        const canonStart = canonicalizeStopName(startStopName);
        data.forEach(t => {
            if (t.zastavky && t.zastavky.length > 0) {
                const s0 = t.zastavky[0].name;
                const matchStart = (s0 === startStopName || shortenStopName(s0) === startStopName || shortenStopName(s0) === shortenStopName(startStopName) || canonicalizeStopName(s0) === canonStart);
                if (matchStart && t.smer) {
                    dests.add(shortenStopName(t.smer));
                }
            }
        });
        return Array.from(dests).sort();
    }

    const targets = await getDbTargetsForRoute(routeId);
    let dests = new Set();
    const canonStart = canonicalizeStopName(startStopName);

    for (const { db, rIds } of targets) {
        if (!db || !rIds.length) continue;
        let placeholders = rIds.map(() => '?').join(',');
        let query = `
            SELECT DISTINCT s.name as start_name,
            CASE WHEN t.trip_headsign = '' OR t.trip_headsign IS NULL THEN 
                (SELECT s2.name FROM stop_times st2 JOIN stops s2 ON st2.stop_id = s2.stop_id WHERE st2.trip_id = t.trip_id AND NOT (st2.pickup_type = '1' AND (st2.arrival_time = '' OR st2.arrival_time IS NULL)) ORDER BY st2.stop_sequence DESC LIMIT 1)
            ELSE t.trip_headsign END as trip_headsign
            FROM trips t
            JOIN stop_times st ON t.trip_id = st.trip_id
            JOIN stops s ON st.stop_id = s.stop_id
            WHERE t.route_id IN (${placeholders})
            AND NOT (st.pickup_type = '1' AND (st.arrival_time = '' OR st.arrival_time IS NULL))
            AND st.stop_sequence = (
                SELECT MIN(stop_sequence) FROM stop_times WHERE trip_id = t.trip_id AND NOT (pickup_type = '1' AND (arrival_time = '' OR arrival_time IS NULL))
            )
        `;
        try {
            let stmt = db.prepare(query);
            stmt.bind(rIds);
            while (stmt.step()) {
                let row = stmt.getAsObject();
                let dbStart = row.start_name || "";
                let match = (dbStart === startStopName) ||
                    (shortenStopName(dbStart) === startStopName) ||
                    matchCanonicalStops(canonStart, canonicalizeStopName(dbStart));
                if (match && row.trip_headsign) {
                    dests.add(shortenStopName(row.trip_headsign));
                }
            }
            stmt.free();
        } catch (e) { console.error('[gtfs-get-destinations-from-start]', e); }
    }

    return Array.from(dests).sort();
});

ipcMain.handle('gtfs-get-final-trips', async (event, { routeId, startStopName, headsign }) => {
    console.log('gtfs-get-final-trips called with:', routeId, startStopName, headsign);
    if (CUSTOM_ROUTES_CACHE.has(routeId)) {
        const cRoute = CUSTOM_ROUTES_CACHE.get(routeId);
        const canonStart = canonicalizeStopName(startStopName);
        const canonHead = canonicalizeStopName(headsign);
        const matched = cRoute.trips.filter(t => {
            const cStart = canonicalizeStopName(t.start);
            const cDest = canonicalizeStopName(t.dest);
            return (t.start === startStopName || shortenStopName(t.start) === shortenStopName(startStopName) || cStart === canonStart) &&
                (t.dest === headsign || shortenStopName(t.dest) === shortenStopName(headsign) || cDest === canonHead);
        });
        return matched.map(t => ({
            tripId: t.tripId,
            time: t.time,
            formattedName: `${cRoute.lineNum}/${t.spojNum}`,
            spojNum: t.spojNum,
            headsign: t.dest,
            tripNumber: `${cRoute.lineNum}/${t.spojNum}`
        })).sort((a, b) => a.time.localeCompare(b.time));
    }
    let jsonId = getJsonRouteId(routeId);
    if (jsonId) {
        const rawJson = typeof loadRawJsonRoute === 'function' ? loadRawJsonRoute(jsonId) : null;
        const data = await loadJsonDataAsync(jsonId);
        const results = [];
        const cleanNum = cleanLineDisplay(rawJson ? (rawJson.num || jsonId) : jsonId);
        const canonStart = canonicalizeStopName(startStopName);
        const canonHead = canonicalizeStopName(headsign);
        data.forEach(t => {
            if (t.zastavky && t.zastavky.length > 0) {
                const s0 = t.zastavky[0].name;
                const matchStart = (s0 === startStopName || shortenStopName(s0) === startStopName || shortenStopName(s0) === shortenStopName(startStopName) || canonicalizeStopName(s0) === canonStart);
                const matchHead = (t.smer === headsign || shortenStopName(t.smer) === headsign || shortenStopName(t.smer) === shortenStopName(headsign) || canonicalizeStopName(t.smer) === canonHead);
                if (matchStart && matchHead) {
                    const tid = `json:::${jsonId}:::${t.spoj}`;
                    const dispCode = `${cleanNum}/${t.spoj}`;
                    results.push({
                        tripId: tid,
                        time: t.odjezd,
                        formattedName: dispCode,
                        spojNum: t.spoj,
                        headsign: shortenStopName(t.smer),
                        tripNumber: dispCode
                    });
                }
            }
        });
        return results.sort((a, b) => a.time.localeCompare(b.time));
    }

    const targets = await getDbTargetsForRoute(routeId);
    let customRoutes = getUnlockedCustomRoutes();
    let rIdStr = routeId.trim();

    let routeShortName = rIdStr;
    for (const { db } of targets) {
        if (!db) continue;
        try {
            let stmt = db.prepare("SELECT route_short_name FROM routes WHERE route_id = ? OR route_short_name = ?");
            stmt.bind([rIdStr, rIdStr]);
            if (stmt.step()) {
                routeShortName = stmt.getAsObject().route_short_name;
                stmt.free();
                break;
            }
            stmt.free();
        } catch (_) { }
    }

    let lineNumber = routeShortName;
    if (!customRoutes.has(rIdStr) && !customRoutes.has(routeShortName)) {
        lineNumber = routeShortName.replace(/\D/g, '').slice(-3) || routeShortName;
    }

    // Today's date in YYYYMMDD format for calendar filtering
    const todayDate = new Date();
    const todayStr = todayDate.getFullYear().toString() +
        (todayDate.getMonth() + 1).toString().padStart(2, '0') +
        todayDate.getDate().toString().padStart(2, '0');
    const todayDow = todayDate.getDay(); // 0=Sunday
    const dowMap = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    const todayDowCol = dowMap[todayDow];

    const finalResults = [];
    const seenCombos = new Set();
    const canonStart = canonicalizeStopName(startStopName);
    const canonHead = canonicalizeStopName(headsign);

    for (const { db, rIds } of targets) {
        if (!db || !rIds.length) continue;
        let placeholders = rIds.map(() => '?').join(',');
        try {
            let query = `
                SELECT t.trip_id, t.spoj_cislo, t.service_id, st.arrival_time as time,
                cal.start_date, cal.end_date,
                cal.monday, cal.tuesday, cal.wednesday, cal.thursday, cal.friday, cal.saturday, cal.sunday,
                s.name as start_stop,
                (
                    (
                        cal.start_date <= ? AND cal.end_date >= ?
                        AND cal.${todayDowCol} = 1
                        AND t.service_id NOT IN (
                            SELECT service_id FROM calendar_dates WHERE date = ? AND exception_type = 2
                        )
                    )
                    OR
                    t.service_id IN (
                        SELECT service_id FROM calendar_dates WHERE date = ? AND exception_type = 1
                    )
                ) as is_running_today,
                CASE WHEN t.trip_headsign = '' OR t.trip_headsign IS NULL THEN 
                    (SELECT s2.name FROM stop_times st2 JOIN stops s2 ON st2.stop_id = s2.stop_id WHERE st2.trip_id = t.trip_id AND NOT (st2.pickup_type = '1' AND (st2.arrival_time = '' OR st2.arrival_time IS NULL)) ORDER BY st2.stop_sequence DESC LIMIT 1)
                ELSE t.trip_headsign END as headsign
                FROM trips t
                JOIN stop_times st ON t.trip_id = st.trip_id
                JOIN stops s ON st.stop_id = s.stop_id
                LEFT JOIN calendar cal ON t.service_id = cal.service_id
                WHERE t.route_id IN (${placeholders})
                AND NOT (st.pickup_type = '1' AND (st.arrival_time = '' OR st.arrival_time IS NULL))
                AND st.stop_sequence = (
                    SELECT MIN(stop_sequence) FROM stop_times WHERE trip_id = t.trip_id AND NOT (pickup_type = '1' AND (arrival_time = '' OR arrival_time IS NULL))
                )
            `;
            let fullBVals = [todayStr, todayStr, todayStr, todayStr, ...rIds];
            let stmt = db.prepare(query);
            stmt.bind(fullBVals);
            while (stmt.step()) {
                let obj = stmt.getAsObject();
                let dbStart = obj.start_stop || "";
                let matchStart = (dbStart === startStopName) ||
                    (shortenStopName(dbStart) === startStopName) ||
                    matchCanonicalStops(canonStart, canonicalizeStopName(dbStart));
                if (!matchStart) continue;

                let dbHead = obj.headsign || "";
                let matchHead = (dbHead === headsign) ||
                    (shortenStopName(dbHead) === headsign) ||
                    matchCanonicalStops(canonHead, canonicalizeStopName(dbHead));
                if (!matchHead) continue;

                let tid = obj.trip_id;
                let dbHeadsign = obj.headsign ? obj.headsign : headsign;
                if (seenCombos.has(tid)) continue;
                seenCombos.add(tid);
                let spojNum = obj.spoj_cislo || 0;
                let cleanSpoj = spojNum.toString();
                const formattedName = `${lineNumber}/${cleanSpoj}`;
                let timeStr = obj.time ? obj.time.substring(0, 5) : "";
                const validFrom = obj.start_date ? `${obj.start_date.substring(6, 8)}.${obj.start_date.substring(4, 6)}.${obj.start_date.substring(0, 4)}` : "?";
                const validTo = obj.end_date ? `${obj.end_date.substring(6, 8)}.${obj.end_date.substring(4, 6)}.${obj.end_date.substring(0, 4)}` : "?";

                let isInSeason = false;
                if (obj.start_date && obj.end_date && todayStr >= obj.start_date && todayStr <= obj.end_date) {
                    isInSeason = true;
                }

                finalResults.push({
                    tripId: tid,
                    time: timeStr,
                    formattedName,
                    spojNum,
                    headsign: cleanStr(shortenStopName(dbHeadsign)),
                    tripNumber: formattedName,
                    serviceValidFrom: validFrom,
                    serviceValidTo: validTo,
                    isInSeason: isInSeason,
                    isRunningToday: (obj.is_running_today == 1),
                    dow: [obj.monday, obj.tuesday, obj.wednesday, obj.thursday, obj.friday, obj.saturday, obj.sunday],
                    rawStartDate: obj.start_date,
                    rawEndDate: obj.end_date
                });
            }
            stmt.free();
        } catch (e) { console.error('processTrips error:', e); }
    }

    console.log(`[GTFS] gtfs-get-final-trips: nalezeno ${finalResults.length} spojů pro dnešek (${todayStr})`);
    return finalResults.sort((a, b) => a.time.localeCompare(b.time));
});

ipcMain.handle('gtfs-get-stops', async (event, payload) => {
    let tripId = payload;
    let isSilent = false;
    if (typeof payload === 'object' && payload !== null) {
        tripId = payload.tripId;
        isSilent = Boolean(payload.isSilent);
    }
    return getGtfsStopsForTrip(tripId, isSilent);
});

ipcMain.handle('get-route-general-sounds', async (event, { routeId, lineNum } = {}) => {
    return lookupCustomGeneralSounds(routeId, lineNum);
});

app.whenReady().then(() => {
    if (app.isPackaged) {
        protocol.interceptFileProtocol('file', (request, callback) => {
            let url = request.url.replace(/^file:\/\//, '');
            if (process.platform === 'win32' && url.startsWith('/')) {
                url = url.substring(1);
            }
            url = decodeURIComponent(url);
            url = url.split('?')[0].split('#')[0];
            url = path.normalize(url);

            const externalFolders = ['obraz', 'zvuky', 'data', 'linky'];

            if (url.includes('..')) {
                return callback({ error: -10 });
            }
            if (fs.existsSync(url)) {
                return callback({ path: url });
            }
            for (let folder of externalFolders) {
                let search1 = `\\${folder}\\`;
                let search2 = `/${folder}/`;

                let idx = url.indexOf(search1);
                if (idx === -1) idx = url.indexOf(search2);

                if (idx !== -1) {
                    let relativePath = url.substring(idx).replace(/^[\\/]+/, '');
                    const roots = [PATH_USERDATA, path.dirname(process.execPath), process.resourcesPath || '', PATH_DEV].filter(Boolean);
                    for (const rootDir of roots) {
                        const externalPath = path.join(rootDir, relativePath);
                        if (fs.existsSync(externalPath)) {
                            return callback({ path: externalPath });
                        }
                    }
                }
            }
            callback({ path: url });
        });
    }
    initExternalFolders();
});

async function syncGtfsData() {
    return new Promise((resolve) => {
        log.info("Zahajuji kontrolu aktualizací GTFS dat (SQLite)...");
        const options = {
            hostname: 'api.github.com',
            path: '/repos/marek-1cz/DataCoreBot/releases/latest',
            method: 'GET',
            headers: { 'User-Agent': 'IDPK-Palubni-Pocitac' }
        };

        const dataDir = path.join(PATH_USERDATA, 'data');
        if (!fs.existsSync(dataDir)) {
            fs.mkdirSync(dataDir, { recursive: true });
        }

        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', async () => {
                if (res.statusCode !== 200) {
                    log.error("Nepodařilo se ověřit GTFS data na GitHubu: " + res.statusCode);
                    return resolve();
                }
                try {
                    const release = JSON.parse(data);

                    // Extrakce hashe z body
                    const bodyText = release.body || "";
                    const hashMatch = bodyText.match(/Hash:.*?([a-f0-9]{40,})/i);
                    const latestHash = hashMatch ? hashMatch[1] : null;

                    const validityMatch = bodyText.match(/Platnost dat:\s*(.*)/i);
                    const gtfsValidity = validityMatch ? validityMatch[1].trim() : "";

                    if (!latestHash) {
                        log.error("Nenalezen Hash v popisu releasu.");
                        return resolve();
                    }

                    const versionFile = path.join(dataDir, 'gtfs_version.json');
                    const dbFileIdpk = path.join(dataDir, 'gtfs_stops_idpk.db');

                    let currentHash = "";
                    let currentValidity = "";
                    if (fs.existsSync(versionFile)) {
                        try {
                            const verData = JSON.parse(fs.readFileSync(versionFile, 'utf-8'));
                            currentHash = verData.hash;
                            currentValidity = verData.validity || "";
                        } catch (e) { console.error(e); }
                    }

                    if (currentHash === latestHash && fs.existsSync(dbFileIdpk)) {
                        log.info("GTFS DB je aktuální (Hash: " + currentHash + ")");
                        if (controllerWindow) controllerWindow.webContents.send('gtfs-update-status', { status: 'ok', validity: currentValidity || gtfsValidity });
                        return resolve();
                    }

                    const assetIdpk = release.assets.find(a => a.name === 'gtfs_stops_idpk.db');
                    if (!assetIdpk) {
                        log.error("V releasu chybí asset gtfs_stops_idpk.db");
                        return resolve();
                    }

                    log.info("Nalezena nová verze GTFS DB. Stahuji z GitHubu...");
                    if (controllerWindow) controllerWindow.webContents.send('gtfs-update-status', { status: 'downloading' });

                    const downloadAsset = (asset, destFile) => {
                        return new Promise((dlResolve, dlReject) => {
                            const downloadOptions = {
                                hostname: 'api.github.com',
                                path: '/repos/marek-1cz/DataCoreBot/releases/assets/' + asset.id,
                                method: 'GET',
                                headers: {
                                    'User-Agent': 'IDPK-Palubni-Pocitac',
                                    'Accept': 'application/octet-stream'
                                }
                            };

                            const handleDownload = (resDl) => {
                                if (resDl.statusCode === 301 || resDl.statusCode === 302) {
                                    https.get(resDl.headers.location, handleDownload).on('error', dlReject);
                                    return;
                                }
                                if (resDl.statusCode !== 200) {
                                    return dlReject(new Error("HTTP status " + resDl.statusCode));
                                }

                                const file = fs.createWriteStream(destFile);
                                resDl.pipe(file);
                                file.on('finish', () => {
                                    file.close();
                                    dlResolve();
                                });
                            };
                            https.get(downloadOptions, handleDownload).on('error', dlReject);
                        });
                    };

                    try {
                        await downloadAsset(assetIdpk, dbFileIdpk);
                        fs.writeFileSync(versionFile, JSON.stringify({ hash: latestHash, validity: gtfsValidity }));
                        log.info("GTFS DB úspěšně aktualizována.");
                        invalidateGtfsCache();
                        if (controllerWindow) controllerWindow.webContents.send('gtfs-update-status', { status: 'done', validity: gtfsValidity });
                        resolve();
                    } catch (err) {
                        log.error("Chyba při stahování DB: " + err.message);
                        if (!fs.existsSync(dbFileIdpk)) {
                            log.error("Lokální kopie DB neexistuje!");
                        }
                        if (controllerWindow) controllerWindow.webContents.send('gtfs-update-status', { status: 'error' });
                        resolve();
                    }
                } catch (e) {
                    log.error("Chyba při zpracování verze z GitHubu: " + e.message);
                    resolve();
                }
            });
        });

        req.on('error', (e) => {
            log.error("Chyba spojení s GitHubem: " + e.message);
            const dbFileIdpk = path.join(dataDir, 'gtfs_stops_idpk.db');
            if (!fs.existsSync(dbFileIdpk)) {
                log.error("Lokální kopie GTFS DB chybí — aplikace nemusí fungovat správně!");
            } else {
                log.info("Bude použita poslední lokální kopie GTFS DB.");
            }
            resolve();
        });
        req.end();
    });
}
global.syncGtfsData = syncGtfsData;

const { autoUpdater } = require('electron-updater');

// Setup AutoUpdater (disabled: Launcher updates are managed exclusively by our custom DataCoreBot updater)
autoUpdater.autoDownload = false;
autoUpdater.autoInstallOnAppQuit = false;

autoUpdater.on('update-available', (info) => {
    log.info('Aktualizace nalezena: ' + info.version);
    // Pokud máme zobrazený launcher, můžeme mu to poslat
    // V budoucnu můžeme do launcher.html přidat naslouchátko na 'update-available'
});
autoUpdater.on('update-downloaded', (info) => {
    log.info('Aktualizace stažena, připravuji instalaci při ukončení aplikace.');
    // Můžeme natvrdo aplikaci zavřít a nainstalovat, ale autoInstallOnAppQuit=true to udělá při zavření Launcheru uživatelem.
});
autoUpdater.on('error', (err) => {
    log.error('Chyba AutoUpdateru: ' + err);
});

app.on('ready', async () => {
    // Launcher updates are handled via DataCoreBot API in launcher.html / logic-launcher.js
    // (autoUpdater disabled so closing the launcher never unexpectedly restarts it)
    if (process.argv.includes('--no-launcher')) {
        let allowGame = false;
        const userDataPath = process.env.APPDATA ? path.join(process.env.APPDATA, 'idpk-palubni-pocitac') : os.homedir();
        const configPath = path.join(userDataPath, 'config.json');
        const cachePath = path.join(userDataPath, 'cached_launcher_state.json');
        let config = null;
        try {
            if (fs.existsSync(configPath)) {
                config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
                let id_param = config.discord_id || (config.email ? ('email-' + config.email) : '');
                if (id_param) {
                    const controller = new AbortController();
                    const tOut = setTimeout(() => controller.abort(), 3500);
                    const response = await fetch(`https://datacorebot.koyeb.app/api/launcher/versions?discord_id=${encodeURIComponent(id_param)}`, { signal: controller.signal });
                    clearTimeout(tOut);
                    const data = await response.json();

                    if (data.status !== 'banned' && data.status !== 'locked' && data.status !== 'error' && data.versions) {
                        const myVer = "V" + app.getVersion();
                        const targetVer = data.versions.find(v => v.db_version === myVer || v.version_name === myVer || myVer.startsWith(v.db_version) || (config.last_version && v.db_version === config.last_version));
                        if (targetVer && targetVer.has_access && targetVer.can_launch) {
                            allowGame = true;
                        } else {
                            console.log(`Security check failed: No access or can_launch is false for version ${myVer}`);
                            allowGame = false;
                        }
                    }
                }
            }
        } catch (err) {
            console.warn("Offline fallback during --no-launcher check:", err.message || err);
            if (config && (config.discord_id || config.email)) {
                try {
                    if (fs.existsSync(cachePath)) {
                        const cState = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
                        const myVer = "V" + app.getVersion();
                        const cachedVer = Array.isArray(cState.versions) ? cState.versions.find(v => v.db_version === myVer || v.version_name === myVer || myVer.startsWith(v.db_version) || (config.last_version && v.db_version === config.last_version)) : null;
                        allowGame = cachedVer ? Boolean(cachedVer.has_access && cachedVer.can_launch) : true;
                    } else {
                        allowGame = true;
                    }
                } catch (_) { allowGame = true; }
            }
        }

        if (allowGame) {
            createController();
            await syncGtfsData();
        } else {
            createLauncher();
        }
    } else {
        const userDataPath = process.env.APPDATA ? path.join(process.env.APPDATA, 'idpk-palubni-pocitac') : os.homedir();
        const configPath = path.join(userDataPath, 'config.json');
        let autoLaunched = false;

        if (fs.existsSync(configPath)) {
            try {
                const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            } catch (e) { console.error("Chyba při čtení config.json", e); }
        }

        if (!autoLaunched) {
            createLauncher();
        }
    }
});

let launcherWindow;
function createLauncher(queryObj) {
    if (launcherWindow && !launcherWindow.isDestroyed()) {
        try { launcherWindow.removeAllListeners('closed'); } catch (_) {}
        try { launcherWindow.close(); } catch (_) {}
    }
    launcherWindow = new BrowserWindow({
        width: 1280,
        height: 720,
        useContentSize: true,
        center: true,
        resizable: false,
        maximizable: false,
        frame: false,
        title: "Lancher OIS IDPK",
        webPreferences: { nodeIntegration: true, contextIsolation: false, webSecurity: false, autoplayPolicy: 'no-user-gesture-required' },
        icon: path.join(__dirname, 'icon.ico'),
        backgroundColor: '#080d1a'
    });
    loadWindowFile(launcherWindow, 'launcher.html', queryObj ? { query: queryObj } : undefined);

    launcherWindow.on('closed', () => { app.quit(); });
}

ipcMain.on('window-minimize', (event) => {
    const senderWin = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    const targetWin = senderWin || launcherWindow;
    if (targetWin && !targetWin.isDestroyed()) {
        targetWin.minimize();
    }
});
ipcMain.on('window-close', (event) => {
    const senderWin = event && event.sender ? BrowserWindow.fromWebContents(event.sender) : null;
    if (senderWin && senderWin !== launcherWindow && !senderWin.isDestroyed()) {
        senderWin.close();
        return;
    }
    app.quit();
});
let _lastCrOpen = 0;
ipcMain.on('open-custom-routes-folder', () => {
    const now = Date.now();
    if (now - _lastCrOpen < 1000) return;
    _lastCrOpen = now;
    const crPath = path.join(process.env.APPDATA || os.homedir(), 'idpk-palubni-pocitac', 'userdata', 'linky');
    if (!fs.existsSync(crPath)) fs.mkdirSync(crPath, { recursive: true });
    require('electron').shell.openPath(crPath);
});

ipcMain.handle('save-text-file', async (event, { defaultName, content }) => {
    try {
        const win = BrowserWindow.fromWebContents(event.sender);
        const { canceled, filePath } = await dialog.showSaveDialog(win, {
            title: 'Uložit vzorový soubor linky (.txt)',
            defaultPath: defaultName || 'vzor-linka.txt',
            filters: [{ name: 'Textový soubor (*.txt)', extensions: ['txt'] }]
        });
        if (canceled || !filePath) return { success: false, canceled: true };
        fs.writeFileSync(filePath, content || '', 'utf8');
        return { success: true, path: filePath };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

ipcMain.handle('export-line-zip', async (event, line) => {
    if (!line) return { success: false, error: 'Chybí data linky k exportu.' };
    try {
        const win = BrowserWindow.fromWebContents(event.sender);
        const safeNum = String(line.num || 'custom').replace(/[^a-zA-Z0-9_-]/g, '');
        const defaultName = `linka_${safeNum}_zaloha.zip`;
        const { canceled, filePath } = await dialog.showSaveDialog(win, {
            title: 'Exportovat linku jako ZIP archiv',
            defaultPath: defaultName,
            filters: [{ name: 'ZIP archiv (*.zip)', extensions: ['zip'] }]
        });
        if (canceled || !filePath) return { success: false, canceled: true };

        try {
            const entries = [];
            const fileId = _safeRouteFilenameBase(line.id || `custom_${safeNum}`) || `custom_${safeNum}`;
            entries.push({ name: `${fileId}.json`, data: Buffer.from(JSON.stringify(line, null, 2), 'utf8') });

            const soundsDir = path.join(PATH_USERDATA, 'sounds');
            const zastDir = path.join(PATH_USERDATA, 'zvuky', 'zastavky');
            const includedSounds = new Set();
            (line.stops || []).forEach(st => {
                const rawSnd = (st && st.snd && st.snd.name) ? st.snd.name : (st && (st.audio_file || st.audio)) || null;
                if (!rawSnd) return;
                const sndName = path.basename(String(rawSnd));
                if (!includedSounds.has(sndName)) {
                    includedSounds.add(sndName);
                    const p1 = path.join(soundsDir, sndName);
                    const p2 = path.join(zastDir, sndName);
                    const foundPath = fs.existsSync(p1) ? p1 : (fs.existsSync(p2) ? p2 : null);
                    if (foundPath) {
                        entries.push({ name: `sounds/${sndName}`, data: fs.readFileSync(foundPath) });
                    }
                }
            });

            const zipBuf = _createZipBuffer(entries);
            fs.writeFileSync(filePath, zipBuf);
            return { success: true, path: filePath };
        } catch (e) {
            return { success: false, error: e.message };
        }
    } catch (err) {
        return { success: false, error: err.message };
    }
});

ipcMain.handle('admin-save-official-export', async (event, payload) => {
    if (!payload || !payload.base64Data) return { success: false, error: 'Chybí data k uložení.' };
    const win = BrowserWindow.fromWebContents(event.sender);
    const buf = Buffer.from(payload.base64Data, 'base64');
    const mode = payload.mode || 'zip';
    const safeName = path.basename(String(payload.defaultName || (mode === 'txt' ? 'linka_auto.txt' : 'linka_oficialni.zip')));
    try {
        if (mode === 'folder') {
            const { canceled, filePaths } = await dialog.showOpenDialog(win, {
                title: 'Vyberte cílovou složku hry / projektu (např. IDPK-OIS-RC-EDITION-V1.6)',
                properties: ['openDirectory', 'createDirectory']
            });
            if (canceled || !filePaths || !filePaths.length) return { success: false, canceled: true };
            const targetDir = filePaths[0];
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'idpk-official-export-'));
            const tmpZip = path.join(tmpDir, 'bundle.zip');
            const tmpExtract = path.join(tmpDir, 'out');
            fs.mkdirSync(tmpExtract, { recursive: true });
            fs.writeFileSync(tmpZip, buf);
            const extractZip = require('extract-zip');
            await extractZip(tmpZip, { dir: tmpExtract });
            const copySafeFiles = (subParts) => {
                const srcDir = path.join(tmpExtract, ...subParts);
                if (!fs.existsSync(srcDir)) return 0;
                const dstDir = path.join(targetDir, ...subParts);
                fs.mkdirSync(dstDir, { recursive: true });
                let cnt = 0;
                for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
                    if (!entry.isFile()) continue;
                    const safeBase = path.basename(entry.name);
                    fs.copyFileSync(path.join(srcDir, safeBase), path.join(dstDir, safeBase));
                    cnt++;
                }
                return cnt;
            };
            const txtCount = copySafeFiles(['linky']);
            const sndCount = copySafeFiles(['zvuky', 'zastavky']);
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { }
            return { success: true, path: targetDir, txtCount, sndCount };
        }
        const { canceled, filePath } = await dialog.showSaveDialog(win, {
            title: mode === 'txt' ? 'Uložit oficiální _auto.txt dokument' : 'Uložit originální balíček (ZIP)',
            defaultPath: safeName,
            filters: mode === 'txt'
                ? [{ name: 'Textový soubor (*.txt)', extensions: ['txt'] }]
                : [{ name: 'ZIP archiv (*.zip)', extensions: ['zip'] }]
        });
        if (canceled || !filePath) return { success: false, canceled: true };
        fs.writeFileSync(filePath, buf);
        return { success: true, path: filePath };
    } catch (err) {
        return { success: false, error: err.message };
    }
});

ipcMain.handle('auto-match-stops-audio', async (event, stops) => {
    if (!Array.isArray(stops)) return [];
    // Obnovit indexy, aby se vždy zohlednily nově stažené verze hry i nové zvuky
    _GLOBAL_STOP_CATALOG = null;
    _AUDIO_FILES_INDEX = null;
    _AUDIO_TOKEN_ENTRIES = null;

    const soundsDir = path.join(PATH_USERDATA, 'sounds');
    const zastavkyDir = path.join(PATH_USERDATA, 'zvuky', 'zastavky');
    try { if (!fs.existsSync(soundsDir)) fs.mkdirSync(soundsDir, { recursive: true }); } catch (_) { }
    try { if (!fs.existsSync(zastavkyDir)) fs.mkdirSync(zastavkyDir, { recursive: true }); } catch (_) { }

    const SOURCE_LABELS = {
        global_txt_exact: 'oficiální katalog linek (přesná shoda)',
        global_txt_token: 'oficiální katalog linek (shoda slov)',
        direct_wav: 'složka zvuky/zastavky (přesný název)',
        direct_wav_nospace: 'složka zvuky/zastavky (bez mezer)',
        direct_wav_prefix: 'chytrá zkratka názvu souboru'
    };

    return stops.map(s => {
        const name = typeof s === 'string' ? s : (s.n || s.name || '');
        if (!String(name).trim()) {
            return { name, matched: false, audio: null, reasonCode: 'empty_name', reasonText: 'Zastávka nemá vyplněný název.' };
        }
        const res = resolveStopAudio(name, null, { verifyExists: true, includeDiagnostics: true });
        if (res && res.audio) {
            const resolvedPath = findExistingAudioFilePath(res.audio);
            if (resolvedPath) {
                const baseAudio = path.basename(resolvedPath);
                let finalPath = resolvedPath;
                try {
                    const destSound = path.join(soundsDir, baseAudio);
                    if (path.resolve(resolvedPath) !== path.resolve(destSound)) {
                        const srcStat = fs.statSync(resolvedPath);
                        if (!fs.existsSync(destSound) || fs.statSync(destSound).size !== srcStat.size) {
                            fs.copyFileSync(resolvedPath, destSound);
                        }
                    }
                    finalPath = destSound;
                    const destZast = path.join(zastavkyDir, baseAudio);
                    if (path.resolve(resolvedPath) !== path.resolve(destZast) && !fs.existsSync(destZast)) {
                        fs.copyFileSync(resolvedPath, destZast);
                    }
                } catch (eCopy) {
                    console.warn('[auto-match-stops-audio] copy warning:', eCopy.message);
                }
                return {
                    name,
                    matched: true,
                    audio: baseAudio,
                    source: res.source,
                    matchedVia: SOURCE_LABELS[res.source] || res.source,
                    filePath: finalPath,
                    url: 'file:///' + finalPath.replace(/\\/g, '/')
                };
            }
            return {
                name,
                matched: false,
                audio: null,
                reasonCode: 'file_missing',
                reasonText: `Nalezen název „${res.audio}“, ale fyzický soubor na disku chybí.`
            };
        }
        return {
            name,
            matched: false,
            audio: null,
            reasonCode: (res && res.reasonCode) || 'not_found',
            reasonText: (res && res.reasonText) || 'Zvuk pro tuto zastávku nebyl nalezen.'
        };
    });
});

ipcMain.handle('gtfs-editor-get-all-stops', async () => {
    try {
        await ensureGtfsCache();
        if (idpkDb) {
            const res = idpkDb.exec("SELECT DISTINCT name, zone_id FROM stops WHERE name IS NOT NULL AND name != ''");
            if (res.length > 0 && res[0].values) {
                return res[0].values.map(v => ({ n: v[0], z: v[1] || '' }));
            }
        }
    } catch (e) { console.error('[gtfs-editor-get-all-stops]', e); }
    return [];
});
ipcMain.handle('gtfs-check-cr', async () => {
    try {
        const dbPath = getCrDbPath();
        return fs.existsSync(dbPath) && fs.statSync(dbPath).size > 1000000;
    } catch (e) {
        return false;
    }
});

ipcMain.handle('gtfs-download-cr', async () => {
    try {
        log.info('[GTFS ČR] Stahování databáze celé ČR (fallback DB z ověřeného zdroje CIS JŘ)...');
        const options = {
            hostname: 'api.github.com',
            path: '/repos/marek-1cz/DataCoreBot/releases/latest',
            method: 'GET',
            headers: { 'User-Agent': 'IDPK-Palubni-Pocitac' }
        };

        const release = await new Promise((res, rej) => {
            https.get(options, (resp) => {
                let d = '';
                resp.on('data', chunk => d += chunk);
                resp.on('end', () => {
                    if (resp.statusCode === 200) {
                        try { res(JSON.parse(d)); } catch (e) { rej(e); }
                    } else {
                        rej(new Error('GitHub HTTP ' + resp.statusCode));
                    }
                });
            }).on('error', rej);
        });

        const asset = (release.assets || []).find(a => a.name === 'gtfs_stops_fallback.db');
        if (!asset) {
            throw new Error('V releasu nebyl nalezen asset gtfs_stops_fallback.db');
        }

        const dataDir = path.join(PATH_USERDATA, 'data');
        if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
        const destFile = path.join(dataDir, 'gtfs_stops_cr.db');
        const tempFile = path.join(dataDir, 'gtfs_stops_cr.db.tmp');
        const totalSize = asset.size || 0;
        let downloaded = 0;

        await new Promise((dlResolve, dlReject) => {
            const dlOptions = {
                hostname: 'api.github.com',
                path: '/repos/marek-1cz/DataCoreBot/releases/assets/' + asset.id,
                method: 'GET',
                headers: {
                    'User-Agent': 'IDPK-Palubni-Pocitac',
                    'Accept': 'application/octet-stream'
                }
            };

            const handleDl = (resDl) => {
                if (resDl.statusCode === 301 || resDl.statusCode === 302) {
                    https.get(resDl.headers.location, handleDl).on('error', dlReject);
                    return;
                }
                if (resDl.statusCode !== 200) {
                    return dlReject(new Error('HTTP ' + resDl.statusCode));
                }
                const file = fs.createWriteStream(tempFile);
                resDl.on('data', (chunk) => {
                    downloaded += chunk.length;
                    if (totalSize > 0 && launcherWindow && !launcherWindow.isDestroyed()) {
                        const pct = Math.min(99, Math.round((downloaded / totalSize) * 100));
                        launcherWindow.webContents.send('gtfs-cr-progress', {
                            percent: pct,
                            text: `Stahování GTFS ČR (${(downloaded / (1024 * 1024)).toFixed(1)} MB / ${(totalSize / (1024 * 1024)).toFixed(1)} MB)…`
                        });
                    }
                });
                resDl.pipe(file);
                file.on('finish', () => {
                    file.close(() => {
                        try {
                            if (fs.existsSync(destFile)) fs.unlinkSync(destFile);
                            fs.renameSync(tempFile, destFile);
                            dlResolve();
                        } catch (e) { dlReject(e); }
                    });
                });
            };
            https.get(dlOptions, handleDl).on('error', dlReject);
        });

        invalidateGtfsCache();
        await ensureCrCache();
        log.info('[GTFS ČR] Stahování a inicializace databáze ČR dokončena.');
        if (launcherWindow && !launcherWindow.isDestroyed()) {
            launcherWindow.webContents.send('gtfs-cr-progress', { percent: 100, text: 'Hotovo! GTFS ČR načteno.' });
        }
        return { success: true };
    } catch (err) {
        log.error('[GTFS ČR] Selhání stahování:', err);
        return { success: false, error: err.message };
    }
});

ipcMain.handle('sync-gtfs-data', async () => {
    try {
        await syncGtfsData();
        return { success: true };
    } catch (err) {
        log.error('[sync-gtfs-data] Selhání synchronizace:', err);
        return { success: false, error: err.message };
    }
});

function getBuiltinLineNumbers() {
    const builtinLicenses = new Set();
    const builtinShorts = new Set();
    const dirs = [
        path.join(PATH_EXE, 'linky'),
        path.join(PATH_DEV, 'linky'),
        path.join(process.resourcesPath, 'linky'),
        path.join(__dirname, 'linky')
    ];
    for (const d of dirs) {
        if (!fs.existsSync(d)) continue;
        try {
            const files = fs.readdirSync(d);
            for (const f of files) {
                if (!f.endsWith('.txt')) continue;
                if (f.includes('_custom') || f.startsWith('comm_')) continue;
                const match = f.match(/^([0-9a-zA-Z]+)(?:_auto)?(?:\.txt)?$/i);
                if (match && match[1]) {
                    builtinShorts.add(match[1].toLowerCase());
                }
                try {
                    const content = fs.readFileSync(path.join(d, f), 'utf8');
                    const m = content.match(/Linka:\s*([^\r\n]+)/i);
                    if (m && m[1]) {
                        builtinLicenses.add(m[1].trim().toLowerCase());
                    }
                } catch (_) { }
            }
        } catch (e) { }
    }
    return { licenses: builtinLicenses, shorts: builtinShorts };
}

ipcMain.handle('gtfs-editor-search', async (event, query) => {
    try {
        await ensureGtfsCache();
        await ensureCrCache();
        if (!query) return [];
        const qClean = cleanStr(String(query).trim());
        const builtinInfo = getBuiltinLineNumbers();
        const builtinLicenses = builtinInfo.licenses;
        const builtinShorts = builtinInfo.shorts;

        const searchInDb = (dbInstance, scopeName) => {
            if (!dbInstance) return [];
            try {
                let stmt = dbInstance.prepare("SELECT route_id, route_short_name, route_long_name FROM routes WHERE (route_type = '3' OR route_type = 3) AND (route_short_name LIKE $q OR route_long_name LIKE $q OR route_id LIKE $q) ORDER BY CASE WHEN route_short_name = $exact OR route_id = $exact THEN 0 WHEN route_short_name LIKE $ends OR route_id LIKE $ends THEN 1 WHEN route_short_name LIKE $starts OR route_id LIKE $starts THEN 2 ELSE 3 END, LENGTH(route_short_name) ASC LIMIT 160");
                stmt.bind({ $q: `%${qClean}%`, $exact: qClean, $ends: `%${qClean}`, $starts: `${qClean}%` });
                let routes = [];
                while (stmt.step()) {
                    routes.push(stmt.getAsObject());
                }
                stmt.free();

                let results = [];
                let routesByKey = new Map();

                for (let r of routes) {
                    let rawShort = cleanStr(r.route_short_name);
                    let rawId = cleanStr(r.route_id);
                    let num = rawShort;
                    let license = rawShort.length >= 5 ? rawShort : (rawId.length >= 5 ? rawId : '');
                    if (num.length >= 5) {
                        num = num.slice(-3).replace(/^0+/, '') || num;
                    }

                    let dedupKey = `${num}_${license}`;
                    if (!routesByKey.has(dedupKey)) {
                        routesByKey.set(dedupKey, { num, license, name: cleanStr(r.route_long_name) || `Linka ${num}`, routeIds: [] });
                    }
                    routesByKey.get(dedupKey).routeIds.push(r.route_id);
                }

                for (let [dedupKey, group] of routesByKey) {
                    let bestTripId = null;
                    let maxStopCount = 0;
                    let bestRouteId = group.routeIds[0];

                    for (let rId of group.routeIds) {
                        try {
                            let tStmt = dbInstance.prepare("SELECT t.trip_id, COUNT(st.stop_sequence) as cnt FROM trips t JOIN stop_times st ON t.trip_id = st.trip_id WHERE t.route_id = $r GROUP BY t.trip_id ORDER BY cnt DESC, t.trip_id ASC LIMIT 1");
                            tStmt.bind({ $r: rId });
                            if (tStmt.step()) {
                                let row = tStmt.getAsObject();
                                if (row.cnt > maxStopCount) {
                                    maxStopCount = row.cnt;
                                    bestTripId = row.trip_id;
                                    bestRouteId = rId;
                                }
                            }
                            tStmt.free();
                        } catch (_) { }
                    }

                    let tripStops = [];
                    if (bestTripId) {
                        try {
                            let sStmt = dbInstance.prepare("SELECT s.name, COALESCE(s.zone_id, '') as zone_id, CASE WHEN st.pickup_type = '3' THEN 1 ELSE 0 END as req FROM stop_times st JOIN stops s ON st.stop_id = s.stop_id WHERE st.trip_id = $t ORDER BY st.stop_sequence ASC");
                            sStmt.bind({ $t: bestTripId });
                            while (sStmt.step()) {
                                let row = sStmt.getAsObject();
                                let rawZone = cleanStr(row.zone_id);
                                let zClean = rawZone.split(/[,;]+/).map(z => z.trim().replace(/^P/i, '')).filter(z => z.length > 0).join(',');
                                tripStops.push([cleanStr(row.name), zClean, row.req ? 1 : 0]);
                            }
                            sStmt.free();
                        } catch (_) { }
                    }

                    if (tripStops.length > 0) {
                        let isBuiltin = false;
                        if (scopeName === 'idpk') {
                            const licClean = (group.license || '').toLowerCase();
                            const numClean = (group.num || '').toLowerCase();
                            if (licClean && builtinLicenses.has(licClean)) {
                                isBuiltin = true;
                            } else if (!licClean && builtinShorts.has(numClean)) {
                                isBuiltin = true;
                            }
                        }
                        results.push({
                            num: group.num,
                            license: group.license,
                            gtfs_route_id: bestRouteId,
                            routeIds: group.routeIds,
                            name: group.name,
                            from: tripStops[0][0],
                            to: tripStops[tripStops.length - 1][0],
                            stops: tripStops,
                            scope: scopeName,
                            dir: 0,
                            alreadyExists: Boolean(isBuiltin)
                        });
                    }
                }

                // Inteligentní řazení: přesná shoda čísla nahoře, pak začínající na q, pak zbytek
                results.sort((a, b) => {
                    const qLow = qClean.toLowerCase();
                    const aExact = a.num.toLowerCase() === qLow || (a.license && a.license.toLowerCase() === qLow);
                    const bExact = b.num.toLowerCase() === qLow || (b.license && b.license.toLowerCase() === qLow);
                    if (aExact && !bExact) return -1;
                    if (!aExact && bExact) return 1;

                    const aEnds = a.num.toLowerCase().endsWith(qLow) || (a.license && a.license.toLowerCase().endsWith(qLow));
                    const bEnds = b.num.toLowerCase().endsWith(qLow) || (b.license && b.license.toLowerCase().endsWith(qLow));
                    if (aEnds && !bEnds) return -1;
                    if (!aEnds && bEnds) return 1;

                    const aStarts = a.num.toLowerCase().startsWith(qLow) || (a.license && a.license.toLowerCase().startsWith(qLow));
                    const bStarts = b.num.toLowerCase().startsWith(qLow) || (b.license && b.license.toLowerCase().startsWith(qLow));
                    if (aStarts && !bStarts) return -1;
                    if (!aStarts && bStarts) return 1;

                    return a.num.localeCompare(b.num, undefined, { numeric: true });
                });

                return results.slice(0, 60);
            } catch (e) {
                console.error(`[gtfs-editor-search][${scopeName}]`, e);
                return [];
            }
        };

        const idpkResults = searchInDb(idpkDb, 'idpk');
        const crResults = searchInDb(crDb, 'cr');
        return [...idpkResults, ...crResults];
    } catch (e) {
        console.error('[gtfs-editor-search]', e);
        return [];
    }
});

function formatGtfsTimeHHMM(rawTime) {
    const m = /^(\d{1,2}):(\d{2})/.exec(String(rawTime || '').trim());
    if (!m) return '';
    let hh = parseInt(m[1], 10) % 24;
    return String(hh).padStart(2, '0') + ':' + m[2];
}

ipcMain.handle('gtfs-editor-load-route', async (event, { routeIds, scope } = {}) => {
    try {
        await ensureGtfsCache();
        if (scope === 'cr') await ensureCrCache();
        const dbInstance = (scope === 'cr') ? crDb : idpkDb;
        const parsedTrips = extractGtfsTripsForRouteIds(dbInstance, routeIds);
        if (!parsedTrips || parsedTrips.length === 0) return null;

        // Vybudovat deduplikovaný seznam zastávek napříč všemi větvemi (začíná nejdelším spojem)
        const stopByName = new Map();
        const canonicalStops = [];
        const byLenDesc = parsedTrips.slice().sort((a, b) => b.stops.length - a.stops.length);
        for (const tr of byLenDesc) {
            for (const st of tr.stops) {
                const k = st.name.toLowerCase();
                if (!stopByName.has(k)) {
                    const obj = {
                        id: `gs_${canonicalStops.length + 1}`,
                        n: st.name,
                        orig: st.name,
                        z: st.zone || '1',
                        zOrig: st.zone || '1',
                        req: Boolean(st.req),
                        reqOrig: Boolean(st.req)
                    };
                    stopByName.set(k, obj);
                    canonicalStops.push(obj);
                } else {
                    const ex = stopByName.get(k);
                    if (st.req && !ex.req) ex.req = true;
                }
            }
        }

        const editorTrips = parsedTrips.map((tr, tIdx) => ({
            id: `gt_${tIdx + 1}_${tr.no}`,
            no: tr.no,
            headsign: tr.headsign,
            items: tr.stops.map((st, sIdx) => ({
                id: `gi_${tIdx + 1}_${sIdx + 1}`,
                s: stopByName.get(st.name.toLowerCase()).id,
                time: st.time || ''
            }))
        }));

        const mainTrip = byLenDesc[0];
        return {
            stops: canonicalStops,
            trips: editorTrips,
            from: mainTrip.stops[0].name,
            to: mainTrip.stops[mainTrip.stops.length - 1].name
        };
    } catch (e) {
        console.error('[gtfs-editor-load-route]', e);
        return null;
    }
});

let isLaunchingDevBuild = false;
ipcMain.on('launch-dev-build', async () => {
    if (isLaunchingDevBuild) return;
    isLaunchingDevBuild = true;
    try {
        if (launcherWindow && !launcherWindow.isDestroyed()) {
            launcherWindow.removeAllListeners('closed');
        }
        await syncGtfsData();
        if (launcherWindow && !launcherWindow.isDestroyed()) {
            launcherWindow.close();
            launcherWindow = null;
        }
        if (!controllerWindow || controllerWindow.isDestroyed()) {
            createController();
        }
    } finally {
        setTimeout(() => { isLaunchingDevBuild = false; }, 3000);
    }
});

function getHWIDForUpdater() {
    return _resolveWindowsHwidSilent('UNKNOWN-HWID-UPDATER-');
}

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });

let sseClients = [];

const server = http.createServer((req, res) => {

    if (req.url.startsWith('/client-state/')) {
        const state = req.url.split('/')[2];
        if (controllerWindow) {
            controllerWindow.webContents.send('update-client-state', state);
            if (state === 'active') {
                controllerWindow.webContents.send('force-sync-dom');
            }
        }
        res.writeHead(200); res.end('OK');
        return;
    }

    if (req.url === '/') {
        let htmlPath = getUniversalPath('', 'ovladac.html') || path.join(__dirname, 'ovladac.html');
        let cssContent = "";
        if (fs.existsSync(htmlPath)) {
            let htmlContent = fs.readFileSync(htmlPath, 'utf8');
            let styleMatch = htmlContent.match(/<style[^>]*>([\s\S]*?)<\/style>/i);
            if (styleMatch) { cssContent += "\n" + styleMatch[1]; }
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!DOCTYPE html>
<html lang="cs">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
    <title>IDPK Mobilní Zrcadlo</title>
    <style>
        ${cssContent}
        
        #mobile-conn-dot { display: none !important; }
        
        body { 
            margin: 0; padding: 0; 
            background-color: var(--idpk-blue); 
            font-family: sans-serif; 
            height: 100dvh;
            width: 100vw;
            display: flex; flex-direction: column; 
            overflow: hidden;
            position: relative;
        }

        #m-status { 
            position: fixed; top: 0; left: 0; width: 100%; 
            color: white; text-align: center; font-size: 11px; font-weight: bold; 
            padding: 4px; z-index: 9999999; text-transform: uppercase; 
            display: flex; justify-content: center; align-items: center; gap: 8px;
            backdrop-filter: blur(4px); pointer-events: none;
            box-sizing: border-box;
        }
        .st-yellow { background: rgba(241, 196, 15, 0.8); color: black !important; }
        .st-green { background: rgba(46, 204, 113, 0.8); }
        .st-orange { background: rgba(230, 126, 34, 0.8); }
        
        .loader {
            display: inline-block; box-sizing: border-box;
            border: 2px solid rgba(255,255,255,0.3); border-top: 2px solid white;
            border-radius: 50%; width: 12px; height: 12px; animation: spin 1s linear infinite;
        }
        .loader-dark { border-top: 2px solid black; border-color: rgba(0,0,0,0.3); }
        .static-dot {
            display: inline-block; box-sizing: border-box;
            width: 10px; height: 10px; border-radius: 50%; background-color: #27ae60; border: 1px solid white;
        }
        @keyframes spin { 0% { transform: rotate(0deg); } 100% { transform: rotate(360deg); } }
        
        #mirror-container {
            width: 100%;
            height: 100%;
            display: flex;
            justify-content: center;
            align-items: center;
            flex-direction: column;
            box-sizing: border-box;
            padding-top: 22px; 
        }
    </style>
    
    <script>
        let sse;
        
        function updateStatusUI(type) {
            let el = document.getElementById('m-status');
            if(!el) {
                el = document.createElement('div');
                el.id = 'm-status';
                document.body.appendChild(el);
            }
            if(type === 'conn') {
                el.className = 'st-yellow';
                el.innerHTML = '<div class="loader loader-dark"></div><span>PŘIPOJOVÁNÍ...</span>';
            } else if(type === 'ok') {
                el.className = 'st-green';
                el.innerHTML = '<div class="static-dot"></div><span>PŘIPOJENO K PC</span>';
            } else if(type === 're') {
                el.className = 'st-orange';
                el.innerHTML = '<div class="loader"></div><span>OBNOVA PŘIPOJENÍ...</span>';
            }
        }

        function connectSSE() {
            sse = new EventSource('/events');
            sse.onopen = () => { updateStatusUI('ok'); fetch('/client-state/active'); };
            sse.onerror = () => { updateStatusUI('re'); sse.close(); setTimeout(connectSSE, 2000); };
            
            sse.onmessage = function(event) {
                if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
                
                document.getElementById('mirror-container').innerHTML = JSON.parse(event.data);
                updateStatusUI(sse.readyState === EventSource.OPEN ? 'ok' : 're');
                
                document.querySelectorAll('[data-scroll]').forEach(el => {
                    el.scrollTop = el.getAttribute('data-scroll');
                });

                if(window.lastSliderVal !== undefined) { let s = document.getElementById('delay-slider'); if(s) s.value = window.lastSliderVal; }
                if(window.lastTimeVal !== undefined) { let t = document.getElementById('fictional-time-input'); if(t) t.value = window.lastTimeVal; }
            };
        }

        window.onload = () => {
            updateStatusUI('conn');
            connectSSE();
        };

        document.addEventListener("visibilitychange", () => {
            if (document.hidden) {
                fetch('/client-state/standby');
            } else {
                updateStatusUI('re');
                fetch('/client-state/active');
            }
        });

        document.addEventListener('input', function(e) {
            if(e.target.id === 'fictional-time-input') window.lastTimeVal = e.target.value;
            if(e.target.id === 'delay-slider') window.lastSliderVal = e.target.value;
        });

        const commands = ['pressKey','deleteChar','moveArrow','confirmSelection','handleEnterOrStop','smartButtonAction','handleLeftButton','handleTerminate','toggleSettings','backToLogin','manualResetStop','fullReset','toggleListMouse','switchToIdpkMode','backToManual','backToIdpkList','openFunkMenu','closeFunkMenu','toggleDelayMode','toggleRandomContinue','toggleTimeAuto','toggleDelayAuto','toggleAutoAnnounce','manualContinueTrip','autoStartRandomTrip','setFocus','selectListItem','selectStartStop','selectDestination','finalizeTripSelection','backToManualWithLoad','backToIdpkMode','reloadStartStops','closeErrorModal','forceEndRide', 'openStopWindow', 'softReset', 'submitPinNumber'];
        
        commands.forEach(cmd => {
            window[cmd] = function(...args) {
                let data = cmd;
                if (args.length > 0) data += ":::" + args.join(":::");
                fetch('/action/' + encodeURIComponent(data));
                if (navigator.vibrate) navigator.vibrate(30);
            }
        });

        window.updateDelayDisplay = function() {
            let val = document.getElementById('delay-slider').value;
            window.lastSliderVal = val;
            document.getElementById('delay-val').textContent = val + "s";
            fetch('/action/updateDelayDisplay:::' + val);
        }

        window.setFictionalTime = function() {
            let val = document.getElementById('fictional-time-input').value;
            window.lastTimeVal = val;
            fetch('/action/setFictionalTime:::' + val);
        }
    </script>
</head>
<body>
    <div id="m-status"></div>
    <div id="mirror-container">
        <div style="display: flex; justify-content: center; align-items: center; height: 100%; color: white;">
            NAČÍTÁNÍ ZRCADLA...
        </div>
    </div>
</body>
</html>`);
    } else if (req.url === '/events') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
        sseClients.push(res);

        if (controllerWindow) {
            controllerWindow.webContents.send('update-client-state', 'active');
            controllerWindow.webContents.send('force-sync-dom');
        }

        req.on('close', () => {
            sseClients = sseClients.filter(c => c !== res);
            if (sseClients.length === 0 && controllerWindow) {
                controllerWindow.webContents.send('update-client-state', 'disconnected');
            }
        });
    } else if (req.url.startsWith('/action/')) {
        const rawSeg = req.url.slice('/action/'.length);
        const actionStr = decodeURIComponent(rawSeg);
        const cmdName = actionStr.split(':::')[0];
        const ALLOWED_CMDS = new Set(['pressKey', 'deleteChar', 'moveArrow', 'confirmSelection', 'handleEnterOrStop', 'smartButtonAction', 'handleLeftButton', 'handleTerminate', 'toggleSettings', 'backToLogin', 'manualResetStop', 'fullReset', 'toggleListMouse', 'switchToIdpkMode', 'backToManual', 'backToIdpkList', 'openFunkMenu', 'closeFunkMenu', 'toggleDelayMode', 'toggleRandomContinue', 'toggleTimeAuto', 'toggleDelayAuto', 'toggleAutoAnnounce', 'manualContinueTrip', 'autoStartRandomTrip', 'setFocus', 'selectListItem', 'selectStartStop', 'selectDestination', 'finalizeTripSelection', 'backToManualWithLoad', 'backToIdpkMode', 'reloadStartStops', 'closeErrorModal', 'forceEndRide', 'openStopWindow', 'softReset', 'submitPinNumber', 'updateDelayDisplay', 'setFictionalTime']);
        if (!ALLOWED_CMDS.has(cmdName)) {
            res.writeHead(403); res.end('Forbidden command');
            return;
        }
        if (controllerWindow) controllerWindow.webContents.send('mobile-action', actionStr);
        res.writeHead(200); res.end('OK');
    } else {
        res.writeHead(404); res.end();
    }
});

if (process.argv.includes('--no-launcher')) {
    server.listen(5000, '127.0.0.1', () => { console.log("Lokální server běží pouze na 127.0.0.1:5000"); });
}

ipcMain.on('sync-dom', (event, html) => {
    sseClients.forEach(client => {
        try { client.write(`data: ${JSON.stringify(html)}\n\n`); } catch (e) { console.error(e); }
    });
});

ipcMain.handle('get-gtfs-version', async () => {
    try {
        // Prefer data/ folder (new system with hash+validity)
        let dataDir = path.join(PATH_USERDATA, 'data');
        const versionFileNew = path.join(dataDir, 'gtfs_version.json');
        if (fs.existsSync(versionFileNew)) {
            const d = JSON.parse(fs.readFileSync(versionFileNew, 'utf-8'));
            if (d.validity) {
                const stat = fs.statSync(versionFileNew);
                const dDate = new Date(stat.mtime);
                const dateStr = dDate.getDate().toString().padStart(2, '0') + "." + (dDate.getMonth() + 1).toString().padStart(2, '0') + "." + dDate.getFullYear() + " " + dDate.getHours().toString().padStart(2, '0') + ":" + dDate.getMinutes().toString().padStart(2, '0');
                return `Staženo ${dateStr} (Spoje: ${d.validity})`;
            }
        }
        // Fallback: old AppData system
        const versionFile = path.join(app.getPath('userData'), 'gtfs_version.json');
        if (fs.existsSync(versionFile)) {
            return JSON.parse(fs.readFileSync(versionFile, 'utf-8')).version || "Neznámá verze";
        }
    } catch (e) { console.error(e); }
    return "Neznámá verze";
});

ipcMain.handle('get-gtfs-validity', async () => {
    try {
        const versionFile = path.join(PATH_USERDATA, 'data', 'gtfs_version.json');
        const fallbackFile = path.join(app.getPath('userData'), 'data', 'gtfs_version.json');
        const vf = fs.existsSync(versionFile) ? versionFile : (fs.existsSync(fallbackFile) ? fallbackFile : getUniversalPath('data', 'gtfs_version.json'));
        if (vf && fs.existsSync(vf)) {
            const verData = JSON.parse(fs.readFileSync(vf, 'utf-8'));
            return verData.validity || "";
        }
    } catch (e) { console.error(e); }
    return "";
});
ipcMain.on('force-buse-window-fix', () => {
    if (panelWindow && !panelWindow.isDestroyed()) {
        panelWindow.setResizable(true);
        panelWindow.setSize(1400, 380);
        panelWindow.setTitle('BUSE_PANEL_FIX');
    }
});
