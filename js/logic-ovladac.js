window.onerror = function(message, source, lineno, colno, error) {
    if (typeof state !== 'undefined' && state.dom) {
        console.log("Current state.dom size:", state.dom.length, "bytes");
    }

    let errBox = document.getElementById('fatal-error-box');
    if (!errBox) {
        errBox = document.createElement('div');
        errBox.id = 'fatal-error-box';
        errBox.style.cssText = "position:fixed; top:0; left:0; width:100%; height:100%; background:#c0392b; color:white; z-index:9999999; padding:20px; font-weight:bold; overflow-y:auto; box-sizing:border-box;";
        document.body.appendChild(errBox);
    }
    
    let isCrit = errBox.innerHTML.includes('Kritická chyba');
    
    errBox.innerHTML = `
    <div style="display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid white; padding-bottom:10px; margin-bottom:10px;">
        <span style="font-size:20px;">Kritická chyba systému</span>
        <button onclick="document.getElementById('fatal-error-box').style.display='none'" style="background:black; color:white; border:1px solid white; padding:5px 15px; cursor:pointer; font-weight:bold;">ZAVŘÍT</button>
    </div>
    <p>${message}<br>Řádek: ${lineno}</p>
    ` + (isCrit ? errBox.innerHTML.split('</div>')[1] : '');
    
    errBox.style.display = 'block';
    console.error(`[IGNOROVANÝ ERROR] ${message} (Line ${lineno})`);

    // --- ODESLÁNÍ FATÁLNÍ CHYBY NA DISCORD ---
    let dId = localStorage.getItem('discordId') || "Neznámý";
    let nick = localStorage.getItem('discordNick') || window._resolvedDiscordNick || "Neznámý";
    fetchBlesk(`${API_BASE}/api/report_error`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ discord_id: dId, nick: nick, type: "SYSTÉMOVÝ ERROR", message: `${message} na řádku ${lineno}` })
    }, 3000).catch(()=>{});

    return true; 
};

process.on('unhandledRejection', (reason) => { 
    window.onerror("Unhandled Promise: " + reason, "", 0, 0, null); 
});

console.log("== PALUBNÍ SYSTÉM V1.6.2 - INICIALIZACE ==");

const { ipcRenderer } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const processCore = require('process');
const { pathToFileURL, fileURLToPath } = require('url');

const userDataPath = process.env.APPDATA ? path.join(process.env.APPDATA, 'idpk-palubni-pocitac') : os.homedir();
const PATH_USERDATA = path.join(userDataPath, 'userdata');
window.userDataPath = userDataPath;
window.PATH_USERDATA = PATH_USERDATA;

const API_BASE = 'https://datacorebot.koyeb.app';

// Dynamická detekce verze a buildu z build_info.json nebo package.json
function detectAppBuildInfo() {
    let version = "V1.6.3";
    let build = "V1.6.3.00";
    try {
        const fs = require('fs');
        const p = require('path');
        const candidatePaths = [
            p.join(p.dirname(process.execPath), 'build_info.json'),
            p.join(p.dirname(process.execPath), 'resources', 'build_info.json'),
            p.join(__dirname, 'build_info.json'),
            p.join(__dirname, '..', 'build_info.json'),
            p.join(process.cwd(), 'build_info.json')
        ];
        for (const cp of candidatePaths) {
            if (fs.existsSync(cp)) {
                const raw = JSON.parse(fs.readFileSync(cp, 'utf8'));
                if (raw.version) version = (raw.version.startsWith('V') ? raw.version : 'V' + raw.version).trim();
                if (raw.build || raw.current_build) {
                    const b = (raw.build || raw.current_build).trim();
                    build = b.startsWith('V') ? b : 'V' + b;
                }
                break;
            }
        }
    } catch (e) {}
    return { version, build };
}

function isCustomOrComm(raw) {
    if (!raw) return false;
    const s = String(raw).toLowerCase().trim();
    return s.includes('_custom') || s.startsWith('comm_') || s.startsWith('user_') || s.includes('komunit') || s.includes('fiktiv');
}

function cleanLineDisplay(val) {
    if (!val) return '';
    let s = String(val).trim();
    if (s.toLowerCase() === 'user' || s.toLowerCase() === 'comm' || s.toLowerCase() === 'ai') return '';
    s = s.replace(/^(user|comm|ai)[_-]*/i, '');
    s = s.replace(/_custom.*/i, '');
    s = s.replace(/_auto.*/i, '');
    s = s.replace(/-BETA.*/i, '');
    if (s.includes('_')) {
        s = s.split('_')[0];
    }
    if (s.length >= 5 && !isNaN(parseInt(s, 10))) {
        s = s.slice(-3).replace(/^0+/, '');
    }
    return s;
}

function formatTripCodeForDisplay(lkCode) {
    if (!lkCode) return '';
    let s = String(lkCode).trim();
    if (s.startsWith('json:::') || s.startsWith('json_')) {
        const sep = s.startsWith('json:::') ? ':::' : '_';
        const parts = s.split(sep);
        const spoj = parts[parts.length - 1];
        const rPart = parts.slice(1, -1).join(sep);
        const rId = cleanLineDisplay(rPart || parts[1] || '');
        return spoj ? `${rId}/${spoj}` : rId;
    }
    s = s.replace(/_auto-BETA/i, '').replace(/_auto/i, '').replace(/-BETA/i, '').replace(/_BETA/i, '');
    if (s.includes('/')) {
        const [l, sp] = s.split('/');
        return `${cleanLineDisplay(l)}/${sp}`;
    }
    return cleanLineDisplay(s);
}

const APP_BUILD_INFO = detectAppBuildInfo();
const APP_VERSION = APP_BUILD_INFO.version; 
const CURRENT_BUILD = APP_BUILD_INFO.build;
let isAppOfflineMode = false;

// Bezpečná detekce VSC (aby to nevadilo kompilátoru při buildu)
let isDevMode = false;
try {
    isDevMode = !__dirname.includes('app.asar');
} catch (e) {
    isDevMode = false;
}

// OPRAVA ZVUKŮ: Nasmerujeme cestu o slozku vys (pokud jsme ve slozce js), aby se spravne nasla slozka "zvuky"
function getBasePath() {
    const candidates = [];
    try {
        let devBase = __dirname;
        if (devBase.endsWith('js') || devBase.endsWith('js\\') || devBase.endsWith('js/')) {
            devBase = path.join(__dirname, '..');
        }
        candidates.push(devBase);
    } catch (_) {}
    try { candidates.push(path.dirname(process.execPath)); } catch (_) {}
    try { if (process.resourcesPath) candidates.push(process.resourcesPath); } catch (_) {}
    for (const c of candidates) {
        try {
            if (c && fs.existsSync(path.join(c, 'obraz'))) return c;
        } catch (_) {}
    }
    return candidates[0] || path.join(__dirname, '..');
}

function debugLog(msg) {
    console.log(msg);
    let dt = document.getElementById('debug-text');
    if (dt) { 
        dt.innerHTML += `<span style="color:#0f0;">[${new Date().toLocaleTimeString()}]</span> ${msg}\n`; 
        dt.scrollTop = dt.scrollHeight; 
    }
}

window.playClick = function() { 
    try {
        let clickEl = document.getElementById('sound-click');
        if (!clickEl) {
            clickEl = document.createElement('audio');
            clickEl.id = 'sound-click';
            clickEl.src = "file:///" + path.join(getBasePath(), 'zvuky', 'Click.wav').replace(/\\/g, '/');
            clickEl.onerror = () => {
                if (window._clickErrReported) return;
                window._clickErrReported = true;
                let dId = localStorage.getItem('discordId') || storedDiscordId || "Neznámý";
                let nick = localStorage.getItem('discordNick') || window._resolvedDiscordNick || "Neznámý";
                fetchBlesk(`${API_BASE}/api/report_error`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ discord_id: dId, nick: nick, type: 'SYSTÉMOVÝ ZVUK', is_system_sound: true, message: 'Chybí nebo nejde načíst systémový zvuk Click.wav (zvuky/Click.wav).' })
                }, 3000).catch(()=>{});
            };
            document.body.appendChild(clickEl);
        }
        clickEl.currentTime = 0; 
        let p = clickEl.play(); 
        if (p !== undefined) p.catch(e => {});
    } catch(e) {}
};

let appState = 'BOOT'; 
let linkospojFocus = 'input'; 
let isListOpen = false;

let inputValues = { discordId: "", pinSetup: "", pinEnter: "", linkospoj: "", idpk: "" };
let machineHWID = localStorage.getItem('device_hwid'); 
if (!machineHWID) {
    machineHWID = "UNKNOWN-HWID";
}

let storedDiscordId = ""; 
let storedAppId = ""; 
let currentSessionId = localStorage.getItem('currentSessionId') || "";
let discordPollInterval = null; 
let pingInterval = null;

let availableFiles = []; 
let filteredFiles = []; 
let databaseFiles = []; 
let selectedListIndex = -1; 
let selectedIdpkRouteId = ""; 
window.selectedIdpkRouteName = "";
let selectedStartStop = ""; 
let selectedDestination = "";

let currentHybridTemplate = null; 
let routeData = { 
    line: "", routeId: "", destination: "", stops: [], 
    realStopIndex: 0, previewStopIndex: 0, linkospojCode: "", nextTurnus: null, isMuted: false 
};
let drivePhase = 0; 
let stopSelectionBuffer = ""; 
let isAnnouncementPlaying = false; 
let isSystemLoading = true;

let stopPressed = false; 
let audioQueue = []; 
let isPlayingQueue = false; 
let pendingStopSound = false; 
let isStopCooldown = false;
let lastPlayedSequence = [];
window.currentAnnouncingStopName = ""; // Globální proměnná pro logování názvu zastávky

let isDelayMode = false; 
let isTimeBasedAuto = false; 
let isClassicAuto = false; 
let isDelayAuto = false; 
let isRandomContinue = false;
let classicAutoDelay = 5; 
let useFictionalTime = false; 
let fictionalTimeOffset = 0; 
let classicAutoTimer = null; 
let currentGlobalDelay = 0; 

let lockedAutoDelayMins = null; 
let lockedAutoStartTimeMins = null; 
let autoAnnounceCooldown = false; 
let routeStartupWait = false; 
let randomHistory = [];

let logoutConfirmStep = false; 

let currentAnnouncementId = null;
let currentAnnouncementIndex = 0;

const audioPlayer = new Audio();

// --- STATISTICKÉ PROMĚNNÉ ---
let statsStartTime = 0;
let statsAnnouncedStops = [];
let statsUniqueStopsCount = 0;
let lastAnnouncedStopIndex = -1;
let isStatsActive = false;

// ==========================================
// SYSTÉM PRO STATISTIKY LINEK A ZASTÁVEK
// ==========================================
window.initStatsTracking = function() {
    if (isStatsActive && statsAnnouncedStops.length > 0) {
        window.submitStats();
    }
    statsStartTime = Date.now();
    statsAnnouncedStops = [];
    statsUniqueStopsCount = 0;
    lastAnnouncedStopIndex = -1;
    isStatsActive = true;
    debugLog("Statistiky: Záznam linky zahájen.");
};

window.trackStopAnnouncement = function(stopName, stopIndex) {
    if (!isStatsActive || !stopName) return;
    let clean = String(stopName).trim();
    if (!clean) return;
    // Ochrana před opakovaným kliknutím na tlačítko hlášení u téže zastávky (na stejném indexu v trase)
    if (stopIndex !== undefined && stopIndex !== null && stopIndex === lastAnnouncedStopIndex) {
        return;
    }
    lastAnnouncedStopIndex = (stopIndex !== undefined && stopIndex !== null) ? stopIndex : -1;
    statsAnnouncedStops.push(clean);
    statsUniqueStopsCount = statsAnnouncedStops.length;
    debugLog(`Statistiky: Zaznamenána zastávka [${lastAnnouncedStopIndex}]: ${clean} (celkem na spoji: ${statsAnnouncedStops.length})`);
};

window.prepareStatsPayload = function() {
    if (!isStatsActive || (!routeData.line && !routeData.routeId)) return null;
    let lineToSend = String(routeData.line || "").trim();
    if (!lineToSend && routeData.routeId) {
        lineToSend = String(routeData.routeId).trim();
    }
    if (!lineToSend || statsAnnouncedStops.length === 0) return null;
    const lowLine = lineToSend.toLowerCase();
    const isCustomOrCommunity = Boolean(
        lowLine.startsWith('user_') ||
        lowLine.startsWith('comm_') ||
        lowLine.includes('_custom') ||
        lineToSend.includes(':::') ||
        routeData.isCustom ||
        routeData.isComm ||
        routeData.isCustomRoute ||
        routeData.isFictional
    );
    if (isCustomOrCommunity) {
        return null;
    }
    let dId = localStorage.getItem('discordId') || storedDiscordId || "";
    if (dId === 'OFFLINE-DRIVER' || dId === 'Neznámý') dId = "";
    let userEmail = "";
    try {
        const cfgFile = path.join(userDataPath, 'config.json');
        if (fs.existsSync(cfgFile)) {
            const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
            if (!dId && cfg.discord_id) dId = String(cfg.discord_id).trim();
            if (cfg.email) userEmail = String(cfg.email).trim().toLowerCase();
        }
    } catch (_) { }
    if (!dId && userEmail) dId = 'email-' + userEmail;
    return {
        line: lineToSend,
        stops: [...statsAnnouncedStops],
        discord_id: dId,
        email: userEmail
    };
};

window.submitStats = function(fromUnload = false) {
    let payload = window.prepareStatsPayload();
    if (!payload) {
        isStatsActive = false;
        statsAnnouncedStops = [];
        statsUniqueStopsCount = 0;
        lastAnnouncedStopIndex = -1;
        return;
    }
    
    // Unikátní identifikátor této jízdy pro spolehlivou deduplikaci na serveru
    payload.trip_uid = 'trip_' + Date.now() + '_' + Math.random().toString(36).substr(2, 7);
    
    debugLog(`Statistiky: Odesílám data pro linku ${payload.line} | Hráč ID: ${payload.discord_id} | Zastávek: ${payload.stops.length} | UID: ${payload.trip_uid}`);
    
    let dispatched = false;
    // 1. Prioritní spolehlivé odeslání přes IPC do Node.js Electronu (dokončí se na pozadí i při vypnutí okna)
    try {
        if (typeof ipcRenderer !== 'undefined' && ipcRenderer.send) {
            ipcRenderer.send('save-stats-on-close', payload);
            dispatched = true;
        }
    } catch(e) {}

    // 2. Při zavírání okna poslat současně i sendBeacon se stejným trip_uid (server deduplikuje),
    // aby se statistiky neztratily při závodě mezi beforeunload a uzavřením okna
    if (fromUnload || !dispatched) {
        try {
            if (typeof navigator !== 'undefined' && navigator.sendBeacon) {
                const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
                if (navigator.sendBeacon(`${API_BASE}/api/submit_stats`, blob)) {
                    dispatched = true;
                }
            }
        } catch(e) {}
    }

    // 3. Poslední záloha přes standardní fetch pokud ani jedno výše nebylo dostupné
    if (!dispatched) {
        try {
            fetchBlesk(`${API_BASE}/api/submit_stats`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
                keepalive: true
            }, 3000).catch(e => {});
        } catch(e) {}
    }
    
    isStatsActive = false; // Prevence proti dvojímu odeslání
    statsAnnouncedStops = [];
    statsUniqueStopsCount = 0;
    lastAnnouncedStopIndex = -1;
};

// ==========================================
// 100% BEZPEČNÝ PŘÍSTUP K INTERNETU (PROTI ZAMRZNUTÍ)
// ==========================================
async function fetchBlesk(url, options, msTimeout = 4000) {
    const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error("Timeout sítě")), msTimeout));
    return Promise.race([fetch(url, options), timeout]);
}

async function checkMandatoryPatch(isServerOnline) {
    if (!isServerOnline || !navigator.onLine) return { ok: true };
    try {
        const res = await fetchBlesk(`${API_BASE}/api/launcher/versions`, { method: 'GET' }, 3500);
        const data = await res.json();
        if (data.status === 'ok' && Array.isArray(data.versions)) {
            const cleanAppVer = APP_VERSION.trim().toUpperCase().replace(/^V/, '');
            const matchingV = data.versions.find(v => {
                const name = (v.db_version || v.name || '').trim().toUpperCase().replace(/^V/, '');
                return name === cleanAppVer;
            });
            if (matchingV && matchingV.current_build) {
                const srvBuild = matchingV.current_build.trim();
                const curBuild = CURRENT_BUILD.trim();
                if (srvBuild && curBuild && srvBuild.toUpperCase() !== curBuild.toUpperCase()) {
                    return { 
                        ok: false, 
                        localBuild: curBuild, 
                        serverBuild: srvBuild, 
                        version: matchingV.name || APP_VERSION 
                    };
                }
            }
        }
    } catch (e) {
        debugLog("[PATCH-CHECK] Kontrola buildu selhala (síť/timeout): " + e);
    }
    return { ok: true };
}

window.showMandatoryPatchScreen = function(localBuild, serverBuild, versionName) {
    let startEl = document.getElementById('startupScreen');
    if (startEl) startEl.style.display = 'none';
    let loadEl = document.getElementById('loadingScreen');
    if (loadEl) loadEl.style.display = 'none';

    let overlay = document.getElementById('mandatory-patch-overlay');
    let textEl = document.getElementById('patch-overlay-text');
    if (textEl) {
        textEl.innerHTML = `
            Pro spuštění verze <b>${versionName || APP_VERSION}</b> je vyžadován nejnovější opravný balíček aplikace.<br><br>
            <div style="background:rgba(0,0,0,0.35); padding:10px 14px; border-radius:6px; margin-bottom:12px; font-size:12px; text-align:left; line-height:1.6;">
                <div>Váš nainstalovaný build: <b style="color:#ef4444;">${localBuild}</b></div>
                <div>Nejnovější build na serveru: <b style="color:#2ecc71;">${serverBuild}</b></div>
            </div>
            Vstup do aplikace je zakázán. Spusťte prosím <b>IDPK Launcher</b> a klikněte na <b>AKTUALIZOVAT</b>.
        `;
    }

    const btnPatchLauncher = document.getElementById('btn-patch-to-launcher');
    if (btnPatchLauncher) {
        btnPatchLauncher.onclick = function() {
            window.playClick();
            try {
                const { ipcRenderer } = require('electron');
                ipcRenderer.send('fallback-to-launcher');
            } catch (_) {
                window.close();
            }
        };
    }
    const btnPatchQuit = document.getElementById('btn-patch-quit');
    if (btnPatchQuit) {
        btnPatchQuit.onclick = function() {
            window.closeApp();
        };
    }
    const devBtn = document.getElementById('btn-patch-dev-bypass');
    if (devBtn && isDevMode) {
        (async () => {
            try {
                const fs = require('fs');
                const p = require('path');
                const os = require('os');
                const cfgPath = p.join(process.env.APPDATA || os.homedir(), 'idpk-palubni-pocitac', 'config.json');
                let cfg = {};
                if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
                const isAdminRoleStr = (r) => {
                    const u = String(r || '').toUpperCase();
                    return u.includes('DEV') || u.includes('SA') || u.includes('ADMIN') || u.includes('SUPERADMIN');
                };
                let allowed = isAdminRoleStr(cfg.user_role);
                const lookupId = String(cfg.discord_id || (cfg.email ? 'email-' + cfg.email : '') || '').trim();
                if (navigator.onLine && lookupId) {
                    try {
                        const headers = { 'Content-Type': 'application/json' };
                        if (cfg.web_session_token) headers['Authorization'] = `Bearer ${cfg.web_session_token}`;
                        const res = await fetchBlesk(`${API_BASE}/api/launcher/session_refresh`, {
                            method: 'POST',
                            headers,
                            body: JSON.stringify({ discord_id: lookupId })
                        }, 3500);
                        if (res.ok) {
                            const rData = await res.json().catch(() => ({}));
                            if (rData && rData.status === 'success') {
                                allowed = Boolean(rData.is_admin || isAdminRoleStr(rData.role));
                            } else {
                                allowed = false;
                            }
                        }
                    } catch (_) {}
                }
                if (!allowed) return;
                devBtn.style.display = 'block';
                devBtn.onclick = function() {
                    if (overlay) overlay.style.display = 'none';
                    window.ensureTimeLoopStarted();
                    window.initAppFlow(true);
                };
            } catch (_) {}
        })();
    }

    if (overlay) {
        overlay.style.display = 'flex';
    } else {
        window.showErrorModal("VYŽADOVÁNA AKTUALIZACE", `Byl vydán nový opravný balíček (${serverBuild}). Váš build: ${localBuild}. Spusťte Launcher a proveďte aktualizaci.`, true, 'error');
    }
};

window.applyAppOfflineMode = function() {
    isAppOfflineMode = true;
    const banner = document.getElementById('app-offline-banner');
    if (banner) banner.style.display = 'block';
    debugLog("⚡ Aplikace přepnuta do OFFLINE režimu (žádné blokace ani dotazy do databáze).");
};

async function zanalyzujPripojeni() {
    if (!navigator.onLine) {
        return { 
            status: "WIFI_OFF", 
            zprava: "Nemáte zapnutou Wi-Fi nebo jste odpojeni od sítě.<br><br>Hrajete v <b>OFFLINE režimu</b>. Upozorňujeme, že v tomto režimu <b>nebudou fungovat</b> statistiky nahraných hodin, stahování nových verzí a automatické aktualizace zpráv." 
        };
    }

    try {
        let response = await fetchBlesk(`${API_BASE}/api/keepalive`, { method: 'GET' }, 4000);
        if (response.ok) {
            return { status: "OK", zprava: "OK" };
        } else {
            return { 
                status: "KOYEB_ERROR", 
                zprava: "Databáze aktuálně neodpovídá (Pravděpodobně probíhá údržba serveru).<br><br>Byli jste přepnuti do <b>OFFLINE režimu</b>." 
            };
        }
    } catch (error) {
        try {
            await fetchBlesk("https://1.1.1.1", { mode: 'no-cors' }, 3000);
            return { 
                status: "KOYEB_ERROR", 
                zprava: "Váš internet funguje, ale spojení na náš server selhalo. Server se buď restartuje (např. probíhá aktualizace), nebo jej něco blokuje.<br><br>Hrajete v <b>OFFLINE režimu</b>. Zkuste aplikaci restartovat za minutu." 
            };
        } catch (cloudflareError) {
            return { 
                status: "NO_INTERNET", 
                zprava: "Jste sice připojeni k Wi-Fi síti, ale váš počítač <b>nemá přístup k internetu</b>.<br><br>Hrajete v <b>OFFLINE režimu</b>. Statistiky a updaty jsou dočasně nedostupné." 
            };
        }
    }
}

window.showErrorModal = function(title, msg, isVersionBlock = false, type = 'error') {
    try {
        window.playClick();
        debugLog(`[MODAL: ${type}] ${title} - ${msg}`);
        
        let msgEl = document.getElementById('error-msg-text');
        let modalEl = document.getElementById('error-modal');
        let hwidBtn = document.getElementById('error-hwid-btn');
        
        let isGlobalShutdown = msg.includes('VYPNUT') || msg.includes('vypnut');
        // Detekce pádu databáze (Supabase limit / 402 / DB nedostupna)
        let isDbOutage = (msg.includes('402') || msg.includes('databáze') || msg.includes('limit') ||
                          msg.includes('databaze') || title.includes('DATABAZE') || title.includes('DATABÁZE'));

        // Pokud už jsme v offline režimu, ignoruj další hlášky o výpadku databáze (zabrání to vyskakování smyčky)
        let config = window.loadConfig ? window.loadConfig() : {};
        if (isDbOutage && config.offline_mode) {
            return;
        }

        let color = "#e74c3c"; 
        let icon = '<i class="fas fa-times-circle"></i>';
        
        if (type === 'info') {
            color = "#38bdf8"; 
            icon = '<i class="fas fa-info-circle"></i>';
        } else if (type === 'warning') {
            color = "#f59e0b"; 
            icon = '<i class="fas fa-shield-alt"></i>';
        }

        if (isDbOutage) {
            color = "#ef4444";
            icon = '<i class="fas fa-exclamation-triangle"></i>';
            title = "Systém je offline";
            msg = "O tom jestli systém běží nebo ne se informujete na našem discordu (server Projekt OIS IDPK).";
        }

        if (msgEl) {
            msgEl.innerHTML = `<span style="color:${color}; font-size:18px; font-weight:bold; text-transform:uppercase;">${icon} ${title}</span><br><br><span style="color:var(--text-main); font-size:14px; line-height:1.5;">${msg}</span>`;
        }
        
        if (modalEl) {
            let allBtns = modalEl.querySelectorAll('button');
            allBtns.forEach(b => {
                if (!b.hasAttribute('data-custom-btn') && b.id !== 'error-hwid-btn') {
                    b.style.display = (isVersionBlock || isGlobalShutdown) ? 'none' : 'block';
                }
            });
        }
        
        if (hwidBtn) {
            if (!isVersionBlock && !isGlobalShutdown && type === 'error' && (msg.includes('HWID') || msg.includes('IP adresa'))) {
                hwidBtn.style.display = 'block';
            } else {
                hwidBtn.style.display = 'none';
            }
        }
        
        if (isGlobalShutdown) {
            if (msgEl && !msgEl.innerHTML.includes('UKONČIT')) {
                msgEl.innerHTML += `
                <br><br>
                <div style="display:flex; gap:15px; justify-content:center; margin-top:20px; padding-top:15px; border-top:1px solid rgba(255,255,255,0.1);">
                    <button data-custom-btn="true" onclick="window.closeApp()" style="background:#c0392b; color:white; border:none; padding:12px 15px; cursor:pointer; font-weight:bold; border-radius:5px; flex:1; box-shadow:0 4px 6px rgba(0,0,0,0.3);"><i class="fas fa-power-off"></i> UKONČIT APLIKACI</button>
                </div>
                `;
            }
        } 
        else if (isVersionBlock) {
            if (msgEl && !msgEl.innerHTML.includes('ADMIN BYPASS')) {
                msgEl.innerHTML += `
                <br><br>
                <div style="display:flex; gap:15px; justify-content:center; margin-top:20px; padding-top:15px; border-top:1px solid rgba(255,255,255,0.1);">
                    <button data-custom-btn="true" onclick="window.closeApp()" style="background:#c0392b; color:white; border:none; padding:12px 15px; cursor:pointer; font-weight:bold; border-radius:5px; flex:1; box-shadow:0 4px 6px rgba(0,0,0,0.3);"><i class="fas fa-power-off"></i> UKONČIT</button>
                    <button data-custom-btn="true" onclick="window.requestAdminBypass()" style="background:#f59e0b; color:black; border:none; padding:12px 15px; cursor:pointer; font-weight:bold; border-radius:5px; flex:1; box-shadow:0 4px 6px rgba(0,0,0,0.3);"><i class="fas fa-unlock"></i> ADMIN BYPASS</button>
                </div>
                `;
            }
        }
        
        // ★ Noužové admin přihlášení - zobrazí se při výpadku databáze
        if (isDbOutage && msgEl && !msgEl.innerHTML.includes('NOUZOVÉ PŘIHLÁŠENÍ')) {
            // Aplikujeme "minimalistický" design přímo na inner-box
            let innerBox = modalEl.querySelector('.error-inner-box');
            if (innerBox) {
                innerBox.style.background = '#111';
                innerBox.style.border = '4px solid transparent';
                innerBox.style.borderImage = 'repeating-linear-gradient(45deg, #ef4444, #ef4444 10px, transparent 10px, transparent 20px) 1';
                innerBox.style.boxShadow = 'none';
                innerBox.style.position = 'relative';
                innerBox.style.fontFamily = 'sans-serif';
                
                // Odstraníme staré pruhy pokud existují
                let oldLeft = innerBox.querySelector('.stripes-left');
                if (oldLeft) oldLeft.remove();
                let oldRight = innerBox.querySelector('.stripes-right');
                if (oldRight) oldRight.remove();
            }

            msgEl.innerHTML += `
            <div style="margin-top:15px; padding-top:15px;">
                <button onclick="window.showOfflineLoginPanel()" style="background:transparent; border:1px solid rgba(255,255,255,0.1); color:#64748b; padding:3px 8px; cursor:pointer; font-size:9px; border-radius:3px; float:right;">DEV</button>
                <div style="clear:both;"></div>
            </div>
            `;
        }
        
        if (modalEl) modalEl.style.display = 'flex';
        let loadEl = document.getElementById('loadingScreen');
        if (loadEl) loadEl.style.display = 'none';
        window.syncDom();
    } catch(err) {}
};

// ★ NOUZOVÉ PŘIHLÁŠENÍ - handler
window.showOfflineLoginPanel = function() {
    let msgEl = document.getElementById('error-msg-text');
    if (!msgEl) return;
    
    // Skryjeme původní obsah modalu (ikonu atd.) abychom tam nacpali formulář čistě
    let iconEl = document.querySelector('.error-icon-triangle');
    if (iconEl) iconEl.style.display = 'none';

    msgEl.innerHTML = `
        <div style="text-align: left; border-top: 1px solid rgba(239,68,68,0.2); padding-top: 15px;">
            <p style="color: #ef4444; font-size: 11px; margin-bottom: 8px; font-weight: bold;"><i class="fas fa-shield-alt"></i> NOUZOVÝ REŽIM (ADMIN)</p>
            <input id="offline-username" type="text" placeholder="Uživatelské jméno" value=""
                style="width:100%; padding:8px; background:rgba(255,255,255,0.05); border:1px solid rgba(239,68,68,0.3); border-radius:4px; color:white; font-size:12px; box-sizing:border-box; margin-bottom:6px;">
            <input id="offline-password" type="password" placeholder="Heslo"
                style="width:100%; padding:8px; background:rgba(255,255,255,0.05); border:1px solid rgba(239,68,68,0.3); border-radius:4px; color:white; font-size:12px; box-sizing:border-box; margin-bottom:10px;">
            <button onclick="window.doOfflineLogin()" style="width:100%; background:rgba(239,68,68,0.15); color:#fca5a5; border:1px solid #ef4444; padding:8px; border-radius:4px; cursor:pointer; font-weight:bold; font-size:12px;">
                PŘIHLÁSIT SE
            </button>
            <p id="offline-err" style="color:#f87171; font-size:11px; margin-top:5px; min-height:14px; text-align: center;"></p>
        </div>
    `;
};

window.doOfflineLogin = async function() {
    let usernameEl = document.getElementById('offline-username');
    let passwordEl = document.getElementById('offline-password');
    let errEl = document.getElementById('offline-err');
    if (!usernameEl || !passwordEl) return;
    let username = usernameEl.value.trim();
    let password = passwordEl.value.trim();
    if (errEl) errEl.textContent = 'Přihlašuji...';
    try {
        const resp = await fetch(`${API_BASE}/api/auth/offline_login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username, password })
        });
        const data = await resp.json();
        if (data.status === 'ok') {
            // Uložit přihlášení stejně jako normální přihlášení
            let config = loadConfig ? loadConfig() : {};
            config.discord_id = data.discord_id;
            config.discord_nick = data.discord_nick;
            config.user_role = data.role;
            config.offline_mode = true;
            if (saveConfig) saveConfig(config);
            storedDiscordId = data.discord_id;
            isAppOfflineMode = true;
            localStorage.setItem('discordId', data.discord_id);
            localStorage.setItem('discordNick', data.discord_nick || data.discord_id);
            window.closeErrorModal && window.closeErrorModal();
            window.showNotification && window.showNotification(`Přihlášen nouzově jako ${data.discord_nick} (⧿ OFFLINE REŽIM)`, 'warning', 6000);
            if (typeof window.initAppFlow === 'function') window.initAppFlow(false);
        } else {
            if (errEl) errEl.textContent = data.message || 'Nesprávné jméno nebo heslo.';
        }
    } catch(e) {
        if (errEl) errEl.textContent = 'Chyba spojení se serverem.';
    }
};

window.closeErrorModal = function() {
    window.playClick(); 
    let modalEl = document.getElementById('error-modal');
    if (modalEl) modalEl.style.display = 'none'; 
    if (appState === 'LOGIN_WAITING') {
        window.resetLoginFlow();
    } else if (appState === 'LOGIN_DISCORD') {
        let inputEl = document.getElementById('login-identifier-input');
        if (inputEl) inputEl.focus();
    }
    window.syncDom();
};

window.padTime = function(t) { 
    if(!t) return t; 
    let str = t.toString();
    if(!str.includes(':')) return str; 
    let p = str.split(':'); 
    let res = (p[0].length === 1 ? '0'+p[0] : p[0]) + ':' + (p[1].length === 1 ? '0'+p[1] : p[1]); 
    if (p[2]) res += ':' + (p[2].length === 1 ? '0'+p[2] : p[2]); 
    return res; 
};

window.timeToMins = function(t) { 
    if(!t) return 0; 
    let str = t.toString();
    if(!str.includes(':')) return 0; 
    let p = str.split(':'); 
    return parseInt(p[0]) * 60 + parseInt(p[1]); 
};

window.minsToTime = function(m) { 
    let h = Math.floor(m / 60) % 24; 
    let mn = m % 60; 
    if (h < 0) h += 24; 
    if (mn < 0) mn += 60; 
    return (h < 10 ? '0'+h : h) + ':' + (mn < 10 ? '0'+mn : mn); 
};

window.isModalOpen = function() { 
    return document.getElementById('funk-modal').style.display === 'flex' || 
           document.getElementById('settings-modal').style.display === 'flex' || 
           document.getElementById('error-modal').style.display === 'flex' || 
           document.getElementById('supporters-modal').style.display === 'flex' ||
           document.getElementById('feedback-modal').style.display === 'flex' ||
           document.getElementById('debug-overlay').style.display === 'flex' ||
           document.getElementById('announcement-modal').style.display === 'flex'; 
};

window.setDelayMode = function(state) { 
    if (isDelayMode !== state) { 
        isDelayMode = state; 
        window.updateBtnState('btn-delay-mode', isDelayMode); 
    } 
};

function safeGetHWID() {
    return Promise.race([
        ipcRenderer.invoke('get-hwid'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout HWID')), 3000))
    ]);
}

window.addEventListener('beforeunload', () => {
    window.submitStats(true); // Záznam statistik při vypnutí (IPC + sendBeacon se stejným UID)
    if (!appState.startsWith('LOGIN') && appState !== 'LOCKED' && storedDiscordId) {
        fetchBlesk(`${API_BASE}/api/app_ping`, { 
            method: 'POST', 
            headers: { 'Content-Type': 'application/json' }, 
            body: JSON.stringify({ discord_id: storedDiscordId, action: 'stop', session_id: currentSessionId }),
            keepalive: true
        }, 3000).catch(e=>{});
    }
});

// --- AGRESIVNÍ SYSTÉM OZNÁMENÍ ---
window.checkAnnouncementsFromWeb = async function(discordId, appId) {
    try {
        if (!discordId) return;
        
        let loadEl = document.getElementById('loadingScreen');
        let msgEl = document.getElementById('loading-msg');
        if(loadEl && msgEl) {
            msgEl.textContent = "KONTROLA OZNÁMENÍ...";
            loadEl.style.zIndex = "999999"; 
            loadEl.style.display = 'flex';
            window.syncDom();
        }

        const response = await fetchBlesk(`${API_BASE}/api/get_messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ discord_id: discordId, app_id: appId })
        }, 5000);
        
        if(loadEl && msgEl) {
            loadEl.style.display = 'none';
            msgEl.textContent = "NAČÍTÁM DATA...";
            loadEl.style.zIndex = "50000";
            window.syncDom();
        }

        const resData = await response.json();
        
        if (resData.messages && resData.messages.length > 0) {
            window.announcementList = resData.messages;
            window.showAnnouncement(0);
        }
    } catch (e) {
        debugLog("Nepodařilo se zkontrolovat oznámení z webu.");
        let loadEl = document.getElementById('loadingScreen');
        if(loadEl) {
            loadEl.style.display = 'none';
            loadEl.style.zIndex = "50000";
        }
        window.syncDom();
    }
};

window.showAnnouncement = function(index) {
    if (!window.announcementList || index >= window.announcementList.length) return;
    const msg = window.announcementList[index];
    
    currentAnnouncementId = msg.id;
    currentAnnouncementIndex = index;
    
    let titleEl = document.getElementById('announcement-title');
    let textEl = document.getElementById('announcement-text');
    let btnEl = document.getElementById('announcement-link-btn');
    
    if (titleEl) titleEl.innerText = msg.title;
    if (textEl) textEl.innerHTML = msg.content;
    
    if (btnEl) {
        if (msg.link_url && msg.link_url.trim() !== '') {
            btnEl.style.display = 'block';
            btnEl.setAttribute('data-url', msg.link_url);
        } else {
            btnEl.style.display = 'none';
        }
    }
    
    document.getElementById('announcement-modal').style.display = 'flex';
    window.syncDom();
};

window.openAnnouncementLink = function() {
    window.playClick();
    let btnEl = document.getElementById('announcement-link-btn');
    if (btnEl && btnEl.getAttribute('data-url')) {
        require('electron').shell.openExternal(btnEl.getAttribute('data-url'));
    }
};

window.closeAnnouncement = function() {
    window.playClick();
    document.getElementById('announcement-modal').style.display = 'none';
    
    if (currentAnnouncementId && storedDiscordId) {
        fetchBlesk(`${API_BASE}/api/mark_message_read`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ discord_id: storedDiscordId, message_id: currentAnnouncementId })
        }, 4000).catch(() => {});
    }
    
    window.syncDom();
    window.showAnnouncement(currentAnnouncementIndex + 1);
};

window.openFeedback = function(type) {
    window.playClick();
    
    let errMod = document.getElementById('error-modal');
    if (errMod && errMod.style.display === 'flex') { errMod.style.display = 'none'; }
    
    let setMod = document.getElementById('settings-modal');
    if (setMod && setMod.style.display === 'flex') { setMod.style.display = 'none'; }

    let mod = document.getElementById('feedback-modal');
    if (mod) mod.style.display = 'flex';
    
    document.getElementById('fb-type').value = type;
    document.getElementById('fb-text').value = ''; 
    
    let dId = localStorage.getItem('discordId') || storedDiscordId || 'Není zadáno';
    let nick = localStorage.getItem('discordNick') || 'Neznámý Uživatel';
    
    let inEl = document.getElementById('login-identifier-input');
    if (dId === 'Není zadáno' && inEl && inEl.value) { dId = inEl.value; nick = inEl.value; }
    
    document.getElementById('fb-nick').textContent = nick;
    document.getElementById('fb-id').textContent = dId;
    
    if (type === 'HWID') {
        document.getElementById('fb-text').placeholder = "Žádám o reset HWID k tomuto účtu z důvodu: \n(Napište důvod - např. nový počítač, reinstalace Windows...)";
    } else {
        document.getElementById('fb-text').placeholder = "Napište svou zprávu, návrh na zlepšení nebo žádost zde...";
    }
    window.syncDom();
};

window.submitFeedback = async function() {
    window.playClick();
    let text = document.getElementById('fb-text').value.trim();
    let type = document.getElementById('fb-type').value;
    
    let dId = localStorage.getItem('discordId') || storedDiscordId;
    let nick = localStorage.getItem('discordNick') || 'Neznámý Uživatel';
    
    let inEl = document.getElementById('login-identifier-input');
    if (!dId && inEl && inEl.value) { dId = inEl.value; nick = inEl.value; }
    
    if (!dId || dId.toLowerCase() === "není zadáno" || dId.toLowerCase() === "none" || dId.trim() === "") {
        return window.showErrorModal("CHYBÍ ÚDAJE", "Systém ztratil vaše identifikační údaje (např. z důvodu nepodporovaných znaků v nicku).\n\nAbychom váš účet našli, musíte ZAVŘÍT toto okno, vrátit se k žádosti a NAPSAT SVÉ ČÍSELNÉ DISCORD ID přímo do textu zprávy!", false, 'warning');
    }

    if (!text) return window.showErrorModal("CHYBA", "Zpráva nemůže být prázdná.");

    let loadEl = document.getElementById('loadingScreen');
    if (loadEl) loadEl.style.display = 'flex';
    window.syncDom();

    try {
        let res = await fetchBlesk(`${API_BASE}/api/submit_feedback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ discord_id: dId, nick: nick, type: type, message: text })
        }, 6000);
        
        if (loadEl) loadEl.style.display = 'none';
        let data = await res.json();
        
        if (data.status === 'success') {
            document.getElementById('feedback-modal').style.display = 'none';
            window.syncDom();
            if (type === 'HWID') {
                let hwidScr = document.getElementById('hwid-success-screen');
                if (hwidScr) hwidScr.style.display = 'flex';
            } else {
                setTimeout(() => { 
                    alert("Úspěšně odesláno! Děkujeme za zpětnou vazbu."); 
                }, 100);
            }
        } else {
            window.showErrorModal("CHYBA", "Odeslání selhalo: " + data.message);
        }
    } catch(e) {
        if (loadEl) loadEl.style.display = 'none';
        window.showErrorModal("CHYBA SPOJENÍ", "Nelze se spojit se serverem. Zkontrolujte připojení.");
    }
};

window.closeApp = function() {
    window.playClick();
    window.submitStats(); // Záznam statistik při vypnutí
    try {
        ipcRenderer.send('quit-app');
    } catch(e) {}
    window.close();
};

window.requestAdminBypass = async function() {
    window.playClick();
    let dId = localStorage.getItem('discordId') || storedDiscordId;
    let nick = localStorage.getItem('discordNick') || 'Neznámý Uživatel';
    
    let inEl = document.getElementById('login-identifier-input');
    if (!dId && inEl && inEl.value) { 
        dId = inEl.value; 
        nick = inEl.value; 
    }
    
    if (!dId || dId.toLowerCase() === "není zadáno" || dId.toLowerCase() === "none") {
        alert("Nejprve prosím zadejte své číslo ID nebo jednoduchý Nick (bez emoji) do políčka, abychom věděli, pro koho žádost poslat.");
        window.closeErrorModal();
        return;
    }

    let loadEl = document.getElementById('loadingScreen');
    if (loadEl) { 
        loadEl.style.display = 'flex'; 
        window.syncDom(); 
    }

    try {
        let res = await fetchBlesk(`${API_BASE}/api/submit_feedback`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ discord_id: dId, nick: nick, type: 'ADMIN_BYPASS', message: 'Žádost o jednorázový Admin Bypass pro starou verzi.' })
        }, 6000);
        if (loadEl) loadEl.style.display = 'none';
        let data = await res.json();
        
        if (data.status === 'success') {
            alert("Žádost úspěšně odeslána! Jakmile ji administrátor na webu schválí, zkuste se přihlásit znovu. Bude vám povolen jednorázový vstup.");
            window.closeApp();
        } else {
            alert("Chyba při odesílání: " + data.message);
        }
    } catch(e) {
        if (loadEl) loadEl.style.display = 'none';
        alert("Nelze se spojit se serverem. Zkontrolujte připojení k internetu.");
    }
};

document.addEventListener('DOMContentLoaded', async () => {
    debugLog("DOM Načten, startuji IPC komunikaci a otevírám bootovací obrazovku.");

    try {
        if (typeof require !== 'undefined') {
            const { ipcRenderer } = require('electron');
            ipcRenderer.invoke('get-gtfs-version').then(version => {
                const el = document.getElementById('gtfs-update-date');
                if (el) el.innerText = version;
            }).catch(() => {
                const el = document.getElementById('gtfs-update-date');
                if (el) el.innerText = "Chyba načítání";
            });
        }
    } catch(e) {}
    
    // --- VIZUÁLNÍ INJEKCE PRO IDPK (BEZ ZVUKU) --- ODSTRANĚNA (TLAČÍTKO UŽ JE UPRAVENO V HTML)

    setTimeout(() => {
        // --- INJEKCE TLAČÍTKA NA KOPÍROVÁNÍ LOGU ---
        let debugWrap = document.getElementById('debug-overlay');
        if (debugWrap && !document.getElementById('copy-log-btn')) {
            let btn = document.createElement('button');
            btn.id = 'copy-log-btn';
            btn.innerHTML = '<i class="fas fa-copy"></i> Zkopírovat log';
            btn.style.cssText = "margin-top:10px; width:100%; padding:10px; background:#38bdf8; border:none; color:black; font-weight:bold; border-radius:5px; cursor:pointer;";
            btn.onclick = function() {
                let dt = document.getElementById('debug-text');
                if (dt) {
                    let text = dt.innerText;
                    navigator.clipboard.writeText(text);
                    btn.innerHTML = '<i class="fas fa-check"></i> Zkopírováno!';
                    setTimeout(() => btn.innerHTML = '<i class="fas fa-copy"></i> Zkopírovat log', 2000);
                }
            };
            
            // Přidáme to dovnitř debug okna, pod samotný text logu
            let dt = document.getElementById('debug-text');
            if (dt && dt.parentNode) {
                dt.parentNode.insertBefore(btn, dt.nextSibling);
            }
        }
    }, 500);

    window.openCommunityRoutes = function() {
        window.playClick();
        if (typeof ipcRenderer !== 'undefined' && ipcRenderer) {
            ipcRenderer.send('open-community-routes');
        }
    };

    if (typeof ipcRenderer !== 'undefined' && ipcRenderer && ipcRenderer.on) {
        ipcRenderer.on('refresh-link-files', () => {
            ipcRenderer.invoke('get-link-files').then(files => {
                if (Array.isArray(files)) {
                    files.sort((a, b) => {
                        const aComm = a.toLowerCase().includes('_custom') || a.toLowerCase().includes('comm_');
                        const bComm = b.toLowerCase().includes('_custom') || b.toLowerCase().includes('comm_');
                        if (aComm && !bComm) return -1;
                        if (!aComm && bComm) return 1;
                        return a.localeCompare(b, undefined, { numeric: true });
                    });
                    availableFiles = files;
                    if (typeof listMode !== 'undefined' && listMode === 'JSON') {
                        filteredFiles = files;
                        renderLinesList();
                    }
                }
            }).catch(() => {});
        });
    }

    window.renderLinesList = function() {
        if (typeof window.renderLinkList === 'function') {
            window.renderLinkList();
        }
    };
    const renderLinesList = window.renderLinesList;

    if (isDevMode) {
        debugLog("⚠️ DETEKOVÁN VSC (VÝVOJÁŘSKÝ REŽIM) - BLOKACE IGNOROVÁNY!");
    }

    ipcRenderer.invoke('get-link-files').then(files => { 
        if (Array.isArray(files)) {
            files.sort((a, b) => {
                const aComm = a.toLowerCase().includes('_custom') || a.toLowerCase().includes('comm_');
                const bComm = b.toLowerCase().includes('_custom') || b.toLowerCase().includes('comm_');
                if (aComm && !bComm) return -1;
                if (!aComm && bComm) return 1;
                return a.localeCompare(b, undefined, { numeric: true });
            });
        }
        availableFiles = files; 
        if (typeof listMode !== 'undefined' && listMode === 'JSON') { filteredFiles = files; renderLinesList(); } 
        if (Array.isArray(files) && files.some(f => !f.includes('|'))) {
            setTimeout(() => {
                ipcRenderer.invoke('get-link-files').then(refreshed => {
                    if (Array.isArray(refreshed) && refreshed.length) {
                        availableFiles = refreshed;
                        if (typeof listMode !== 'undefined' && listMode === 'JSON') { filteredFiles = refreshed; renderLinesList(); }
                    }
                }).catch(()=>{});
            }, 800);
        } 
    }).catch(()=>{});
    
    ipcRenderer.invoke('gtfs-load-routes').then(db => { 
        databaseFiles = db; if (typeof listMode === 'undefined' || listMode === 'IDPK') { filteredFiles = db; renderLinesList(); } 
    }).catch(()=>{});

    ipcRenderer.on('trigger-key-action', (event, payload) => {
        let k = typeof payload === 'string' ? payload : payload.key;
        let c = typeof payload === 'object' ? payload.code : '';
        window.handleKeyInput(k, c);
    });

    ipcRenderer.on('update-client-state', (event, state) => {
        let dot = document.getElementById('mobile-conn-dot');
        if (state === 'disconnected' && dot) { 
            dot.style.display = 'none'; 
        } else if (dot) {
            dot.style.display = 'block';
            dot.style.backgroundColor = state === 'active' ? '#2ecc71' : '#f1c40f'; 
        }
        window.syncDom();
    });

    ipcRenderer.on('force-sync-dom', () => { 
        window.syncDom(); 
    });

    ipcRenderer.on('gtfs-update-status', (event, data) => {
        if (data.status === 'downloading') {
            window.showNotification && window.showNotification("Stahuji aktualizaci JŘ (GTFS)...", "info", 5000);
        } else if (data.status === 'done') {
            window.showNotification && window.showNotification("GTFS JŘ úspěšně aktualizován!", "success", 5000);
            window.gtfsValidity = data.validity;
            // Reload routes now that DB is ready
            ipcRenderer.invoke('gtfs-load-routes').then(db => {
                databaseFiles = db; 
                if (typeof listMode === 'undefined' || listMode === 'IDPK') { 
                    filteredFiles = db; 
                    if(typeof renderLinesList === 'function') renderLinesList(); 
                }
            }).catch(()=>{});
        } else if (data.status === 'ok') {
            window.gtfsValidity = data.validity;
        } else if (data.status === 'error') {
            window.showNotification && window.showNotification("Chyba při stahování aktualizace JŘ.", "error", 5000);
        }
    });

    document.addEventListener('click', (e) => {
        if (appState === 'LOGIN_DISCORD' && e.target.tagName !== 'INPUT' && e.target.tagName !== 'BUTTON' && e.target.tagName !== 'TEXTAREA') {
            let i = document.getElementById('login-identifier-input');
            if (i && !i.disabled && !window.isModalOpen()) {
                i.focus();
            }
        }
    });

    if (machineHWID === "UNKNOWN-HWID" || machineHWID === "PENDING" || !machineHWID.startsWith("PC-")) {
        try {
            let hw = await safeGetHWID();
            if (hw && hw !== "" && !hw.includes("UNKNOWN") && hw.startsWith("PC-")) {
                machineHWID = hw;
            } else {
                machineHWID = "PC-" + Math.random().toString(36).substring(2, 12).toUpperCase();
            }
        } catch(e) {
            machineHWID = "PC-" + Math.random().toString(36).substring(2, 12).toUpperCase();
        }
        localStorage.setItem('device_hwid', machineHWID);
    }
    
    debugLog("Unikátní HWID tohoto PC je: " + machineHWID);

    let startEl = document.getElementById('startupScreen');
    if (startEl) startEl.style.display = 'flex';
    ipcRenderer.send('panel-boot');

    let pripojeni = await zanalyzujPripojeni();
    let isServerOnline = (pripojeni.status === "OK");
    let ksStatus = 'enabled';

    if (isServerOnline) {
        try {
            const res = await fetchBlesk(`${API_BASE}/api/status`, { method: 'GET' }, 4000);
            const data = await res.json();
            ksStatus = data.status;
            localStorage.setItem('lastKillSwitchState', ksStatus);
            let userFriendlyStatus = (ksStatus === 'enabled') ? 'V pořádku (Aplikace povolena)' : 'UZAMČENO (Aplikace blokována)';
            debugLog("Server je online. Kill-Switch stav: " + userFriendlyStatus);
        } catch (e) {
            isServerOnline = false;
        }

        // KONTROLA POVINNÉHO PATCHE (BUILDU) PŘED VSTUPEM DO HRY
        if (isServerOnline) {
            const patchCheck = await checkMandatoryPatch(isServerOnline);
            if (!patchCheck.ok) {
                window.showMandatoryPatchScreen(patchCheck.localBuild, patchCheck.serverBuild, patchCheck.version);
                return; // STOP BOOT COMPLETELY!
            }
        }
    }

    if (!isServerOnline) {
        window.applyAppOfflineMode();
        ksStatus = localStorage.getItem('lastKillSwitchState') || 'enabled';
        debugLog("Server nedostupný (offline). Poslední známý stav KS: " + ksStatus);
        
        if (pripojeni.status === "BLOCKED_BY_FIREWALL") {
            window.showErrorModal("ZABLOKOVÁNO ANTIVIREM", pripojeni.zprava, false, 'warning');
        }
    }

    if (ksStatus === 'disabled') {
        if (isDevMode) {
            debugLog("⚠️ VSC REŽIM: Ignoruji Globální Kill-Switch!");
        } else {
            if (startEl) startEl.style.display = 'none';
            appState = 'LOCKED';
            sessionStorage.removeItem('softResetState'); 
            
            if (!isServerOnline) {
                window.showErrorModal("SYSTÉM UZAMČEN", "Při posledním připojení byl software GLOBÁLNĚ VYPNUT. Pro odemčení se musíte připojit k internetu.", true, 'error');
            } else {
                window.showErrorModal("SYSTÉM UZAMČEN", "SOFTWARE JE NYNÍ GLOBÁLNĚ VYPNUT (ÚDRŽBA).", true, 'error');
            }
            return; 
        }
    }

    const savedStateStr = sessionStorage.getItem('softResetState');
    if (savedStateStr) {
        sessionStorage.removeItem('softResetState'); 
        const state = JSON.parse(savedStateStr);
        
        appState = state.appState; 
        inputValues = state.inputValues;
        linkospojFocus = state.linkospojFocus; 
        isListOpen = state.isListOpen; 
        selectedIdpkRouteId = state.selectedIdpkRouteId;
        selectedStartStop = state.selectedStartStop; 
        selectedDestination = state.selectedDestination;
        currentHybridTemplate = state.currentHybridTemplate; 
        routeData = state.routeData;
        drivePhase = state.drivePhase; 
        stopSelectionBuffer = state.stopSelectionBuffer; 
        stopPressed = state.stopPressed;
        isDelayMode = state.isDelayMode; 
        isTimeBasedAuto = state.isTimeBasedAuto; 
        isClassicAuto = state.isClassicAuto;
        isDelayAuto = state.isDelayAuto; 
        isRandomContinue = state.isRandomContinue; 
        classicAutoDelay = state.classicAutoDelay;
        useFictionalTime = state.useFictionalTime; 
        fictionalTimeOffset = state.fictionalTimeOffset;
        currentGlobalDelay = state.currentGlobalDelay; 
        lockedAutoDelayMins = state.lockedAutoDelayMins;
        lockedAutoStartTimeMins = state.lockedAutoStartTimeMins;
        storedDiscordId = localStorage.getItem('discordId') || "";
        storedAppId = localStorage.getItem('appId') || "";

        if (startEl) {
            startEl.style.display = 'none';
        }
        
        document.querySelectorAll('.login-view').forEach(v => { 
            v.style.display = 'none'; 
        });

        ipcRenderer.send('open-panel-window');

        if (appState === 'DRIVE') {
            window.switchToDriveScreen();
            setTimeout(() => window.sendDataToPanel(drivePhase === 1), 1000);
        } else if (appState === 'LINKOSPOJ') {
            window.switchToLinkospojScreen();
            ipcRenderer.send('panel-idle');
        } else {
            window.switchToIdpkMode();
            ipcRenderer.send('panel-idle');
        }
        window.startPingLoop();
        
        if (storedDiscordId && isServerOnline) {
            let loadEl = document.getElementById('loadingScreen');
            let msgEl = document.getElementById('loading-msg');
            if(loadEl && msgEl) {
                msgEl.textContent = "OBNOVA SYSTÉMU...";
                loadEl.style.zIndex = "999999"; 
                loadEl.style.display = 'flex';
            }
            setTimeout(() => {
                window.checkAnnouncementsFromWeb(storedDiscordId, storedAppId);
            }, 4000);
        }
    } else {
        window.initAppFlow(isServerOnline);
    }

    window.ensureTimeLoopStarted();
});

window.toggleSettings = function() { 
    window.playClick(); 
    let el = document.getElementById('settings-modal');
    let authOnly = document.getElementById('auth-only-settings');

    if (el) { 
        if (el.style.display === 'flex') {
            el.style.display = 'none';
        } else {
            if (authOnly) {
                if (appState.startsWith('LOGIN') || appState === 'BOOT' || appState === 'LOCKED') {
                    authOnly.style.display = 'none';
                } else {
                    authOnly.style.display = 'flex';
                }
            }
            el.style.display = 'flex';
        }
    }
    window.syncDom(); 
};

window.fullReset = function() { 
    window.playClick(); 
    location.reload(); 
};

window.softReset = function() {
    if (appState === 'LOCKED') return; 
    window.playClick();
    window.submitStats(); // Záznam statistik při restartu
    
    const stateToSave = {
        appState, inputValues, linkospojFocus, isListOpen, selectedIdpkRouteId,
        selectedStartStop, selectedDestination, currentHybridTemplate, routeData,
        drivePhase, stopSelectionBuffer, stopPressed, isDelayMode, isTimeBasedAuto, isClassicAuto,
        isDelayAuto, isRandomContinue, classicAutoDelay, useFictionalTime, fictionalTimeOffset,
        currentGlobalDelay, lockedAutoDelayMins, lockedAutoStartTimeMins
    };
    sessionStorage.setItem('softResetState', JSON.stringify(stateToSave));
    localStorage.setItem('currentSessionId', currentSessionId);
    location.reload(); 
};

window.refreshPanel = function() { 
    window.playClick(); 
    ipcRenderer.send('reload-panel-window'); 
    setTimeout(() => { 
        if(appState === 'DRIVE') {
            window.sendDataToPanel(drivePhase === 1); 
        } else {
            ipcRenderer.send('reset-panel'); 
        }
    }, 2000); 
};

// --- PŮVODNÍ OKNO ZASTÁVEK STOP ---
window.openStopWindow = function() { 
    window.playClick(); 
    if (!window.isPremiumUser) {
        window.showErrorModal('PŘÍSTUP ODEPŘEN', 'Tato funkce je dostupná pouze pro předplatitele (role BT a vyšší).<br><br>Pokud chcete tuto funkci získat, můžete si ji předplatit na:<br><br><a href="#" onclick="require(\'electron\').shell.openExternal(\'https://buymeacoffee.com/marekk_czz\')" style="color:var(--idpk-yellow); font-weight:bold; font-size:14px; text-decoration:none;">buymeacoffee.com/marekk_czz</a>', false, 'error');
        return;
    }
    ipcRenderer.send('open-stop-window'); 
};

// ==========================================
// BUSE PANEL LOGIKA (PŘIDÁNO PRO V1.6 RC-EDITION)
// ==========================================

// Nová funkce pro otevření okna s BUSE panelem (z menu ozubeného kolečka)
window.openBusePanel = function() {
    window.playClick();
    window.open('buse.html', 'BUSE_PANEL', 'width=1200,height=300,menubar=no,toolbar=no,location=no,status=no');
};


// ==========================================
// POKRAČOVÁNÍ PŮVODNÍHO KÓDU...
// ==========================================

window.openSupporters = async function() {
    window.playClick();
    let mod = document.getElementById('supporters-modal');
    if(mod) mod.style.display = 'flex';
    
    let list = document.getElementById('supporters-list');
    if(list) list.innerHTML = '<div style="color:#aaa; text-align:center; padding-top:20px;">Stahuji data z databáze...<div class="spinner" style="margin:20px auto; width:20px; height:20px; border-width:3px;"></div></div>';
    
    window.syncDom();

    try {
        let res = await fetchBlesk(`${API_BASE}/api/supporters`, { method: 'GET' }, 8000);
        if (!res.ok) throw new Error("Chyba spojení");
        
        let data = await res.json();
        let sups = data.supporters || data.data || data; 
        
        if (Array.isArray(sups) && sups.length > 0) {
            let htmlStr = "";
            sups.forEach(sup => {
                let name = sup.name || "Anonymní podpora";
                let tier = sup.tier || 1;
                let cardBaseStyle = "box-sizing: border-box; max-width: 100%; word-wrap: break-word; overflow-wrap: break-word; width: 100%; ";
                let cardStyle, nameStyle, titleBadge, amtStyle;

                if (tier === 3) {
                    cardStyle = cardBaseStyle + "border: 2px solid #ff3333; box-shadow: 0 0 30px rgba(255, 51, 51, 0.8); background: linear-gradient(135deg, #330000, #660000); animation: pulseExtreme 1.5s infinite alternate; padding: 20px;";
                    nameStyle = "color: #fff; text-shadow: 0 0 15px #ff3333, 0 0 30px #ff3333; font-size: 22px; font-weight: 900; text-transform: uppercase;";
                    titleBadge = "<div style='color:#ff3333; font-size:10px; font-weight:bold; letter-spacing:2px; margin-bottom:5px; text-shadow:0 0 5px #ff3333;'>MEGA PODPOROVATEL</div>";
                    amtStyle = "background:#ff3333; color:#fff; padding:6px 12px; border-radius:15px; font-weight:bold; font-size:15px; box-shadow:0 0 15px #ff3333; border: 1px solid #fff;";
                } else if (tier === 2) {
                    cardStyle = cardBaseStyle + "border: 1px solid #f59e0b; box-shadow: 0 0 15px rgba(245, 158, 11, 0.5); background: linear-gradient(135deg, #0f172a, #332200); padding: 15px; animation: pulseMedium 2s infinite alternate;";
                    nameStyle = "color: #fcd34d; font-size: 18px; font-weight: bold; text-shadow: 0 0 8px rgba(245, 158, 11, 0.8);";
                    titleBadge = "<div style='color:#f59e0b; font-size:9px; font-weight:bold; letter-spacing:1px; margin-bottom:5px;'>VELKÝ PODPOROVATEL</div>";
                    amtStyle = "background:rgba(245, 158, 11, 0.2); color:#fcd34d; padding:4px 10px; border-radius:12px; font-weight:bold; font-size:14px; border:1px solid #f59e0b; box-shadow:0 0 10px rgba(245, 158, 11, 0.4);";
                } else {
                    cardStyle = cardBaseStyle + "border: 1px solid #38bdf8; background: rgba(15, 23, 42, 0.8); border-left: 4px solid #38bdf8; padding: 12px;";
                    nameStyle = "color: #e0f2fe; font-size: 15px; font-weight: bold; text-shadow: 0 0 5px rgba(56, 189, 248, 0.5);";
                    titleBadge = "<div style='color:#38bdf8; font-size:8px; font-weight:bold; margin-bottom:3px;'>PODPOROVATEL</div>";
                    amtStyle = "background:rgba(56, 189, 248, 0.1); color:#38bdf8; padding:3px 8px; border-radius:10px; font-weight:bold; font-size:12px; border:1px solid #38bdf8;";
                }

                htmlStr += `
                <div style="margin-bottom:20px; border-radius:10px; transition:0.3s; display:flex; flex-direction:column; align-items:center; text-align:center; ${cardStyle}">
                    ${titleBadge}
                    <div style="${nameStyle}; margin-bottom:10px;">${name}</div>
                    <div style="${amtStyle}">${sup.amount}</div>
                    ${sup.message ? `<div style="color:white; font-size:13px; font-style:italic; line-height:1.5; background:rgba(0,0,0,0.3); padding:10px; margin-top:10px; border-radius:6px; border-left:2px solid rgba(255,255,255,0.2); width:100%; box-sizing:border-box; word-wrap:break-word;">"${sup.message}"</div>` : ''}
                    <div style="color:#aaa; font-size:10px; text-align:center; margin-top:10px; padding-top:5px; border-top:1px solid rgba(255,255,255,0.05); width:100%;">${sup.created_at || ''}</div>
                </div>`;
            });
            list.innerHTML = htmlStr;
        } else {
            list.innerHTML = '<div style="color:#aaa; text-align:center; padding-top:20px;">Zatím žádní podporovatelé. Buďte první!</div>';
        }
    } catch(e) {
        if(list) {
            list.innerHTML = `<div style="color:#e74c3c; text-align:center; padding-top:20px; font-weight:bold;">Chyba načítání dat.<br><br><span style="font-size:10px; color:#aaa;">Data ze serveru se zatím nepodařilo získat.</span></div>`;
        }
    }
    window.syncDom();
};

window.closeSupporters = function() {
    window.playClick();
    let mod = document.getElementById('supporters-modal');
    if(mod) mod.style.display = 'none';
    window.syncDom();
};

window.switchLoginView = function(viewId) {
    try {
        document.querySelectorAll('.login-view').forEach(v => { 
            v.style.display = 'none'; 
        });
        
        let viewEl = document.getElementById(viewId);
        if (viewEl) viewEl.style.display = 'flex';
        
        let keypad = document.getElementById('main-keypad');
        
        if (viewId === 'login-pin-view') {
            if (keypad) keypad.style.display = 'grid';
            let delKey = document.getElementById('key-del');
            if (delKey) delKey.style.display = 'flex';
            let funkKey = document.getElementById('key-funk');
            if (funkKey) funkKey.style.display = 'none';
            
            let hwidPin = document.getElementById('hwid-display-pin');
            if (hwidPin) hwidPin.textContent = "HWID: " + machineHWID;

        } else if (viewId === 'login-discord-view') {
            if (keypad) keypad.style.display = 'none';
            setTimeout(() => {
                let inputEl = document.getElementById('login-identifier-input');
                if (inputEl) {
                    inputEl.disabled = false;
                    inputEl.focus();
                }
            }, 100);
        } else if (viewId === 'login-auto-view') {
            if (keypad) keypad.style.display = 'none';
            let hwidAuto = document.getElementById('hwid-display-auto');
            if (hwidAuto) hwidAuto.textContent = "HWID: " + machineHWID;
        } else {
            if (keypad) keypad.style.display = 'none';
        }
        window.syncDom();
    } catch(err) {
        window.onerror("Chyba přepínání pohledů: " + err.message, "", 0, 0, err);
    }
}

window.initAppFlow = async function(isServerOnline = true) {
    let startEl = document.getElementById('startupScreen');
    if (startEl) startEl.style.display = 'none';

    // Přečíst config.json z AppData (kam ho uložil Launcher)
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const userDataPath = process.env.APPDATA ? path.join(process.env.APPDATA, 'idpk-palubni-pocitac') : os.homedir();
    const configPath = path.join(userDataPath, 'config.json');

    let config = {};
    if (fs.existsSync(configPath)) {
        try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch(e){}
    }
    
    storedDiscordId = config.discord_id || localStorage.getItem('discordId') || "";
    let storedNick = config.discord_nick || localStorage.getItem('discordNick') || "Řidič";
    
    if (!storedDiscordId || !config.discord_nick) {
        try {
            const cachePath = path.join(userDataPath, 'cached_launcher_state.json');
            if (fs.existsSync(cachePath)) {
                const cState = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
                if (!storedDiscordId && cState.discord_id) storedDiscordId = cState.discord_id;
                if (cState.discord_nick && (!config.discord_nick || storedNick === "Řidič")) storedNick = cState.discord_nick;
            }
        } catch(_) {}
    }
    if (storedDiscordId && storedDiscordId !== "OFFLINE-DRIVER") {
        localStorage.setItem('discordId', storedDiscordId);
    }
    if (storedNick && storedNick !== "Řidič" && storedNick !== "Řidič (Offline)") {
        window._resolvedDiscordNick = storedNick;
        localStorage.setItem('discordNick', storedNick);
    }

    /* Přihlášení se vždy čte z config.json nebo offline cache bez VSC bypassu */

    if (!storedDiscordId) {
        if (!isServerOnline || isAppOfflineMode) {
            storedDiscordId = "OFFLINE-DRIVER";
            storedNick = config.discord_nick || "Řidič (Offline)";
        } else {
            alert("CHYBA: Přihlášení vypršelo nebo chybí data.\n\nSpouštím IDPK Launcher pro nové přihlášení...");
            const { ipcRenderer } = require('electron');
            ipcRenderer.send('fallback-to-launcher');
            return;
        }
    }

    if (!isServerOnline || isAppOfflineMode) {
        window.applyAppOfflineMode();
    }

    // === PREMIUM BADGE – zobrazit pro BT / DEV / SA ===
    try {
        const userRole = config.user_role || "";
        const isPremium = userRole.includes('BT') || userRole.includes('DEV') || userRole.includes('SA') || isDevMode;
        window.isPremiumUser = isPremium;
        if (isPremium) {
            const pwEl = document.getElementById('premium-watermark');
            if (pwEl) {
                pwEl.style.display = 'block';
                // Po 10 secách se zmenshí na hvhzdičku
                setTimeout(() => {
                    pwEl.classList.add('pw-collapsed');
                }, 10000);
            }
        }
    } catch(e) {}
    // =====================================================


    debugLog("Nahrávání grafiky na druhý monitor...");
    let loadEl = document.getElementById('loadingScreen');
    let msgEl = document.getElementById('loading-msg');
    if(loadEl && msgEl) {
        if (isDevMode) {
            msgEl.innerHTML = "<span style='color:#f1c40f; font-weight:bold;'>VSC MODE AKTIVNÍ</span><br><br>Přeskakuji ověření a administrátorské zámky...";
        } else {
            msgEl.textContent = "NAHRÁVÁNÍ GRAFIKY NA DRUHÝ MONITOR...";
        }
        loadEl.style.zIndex = "999999"; 
        loadEl.style.display = 'flex';
    }
    window.syncDom();

    ipcRenderer.send('reload-panel-window');
    
    let bootDelay = isDevMode ? 2000 : 0;
    
    setTimeout(() => {
        ipcRenderer.send('open-panel-window');
        ipcRenderer.send('panel-idle');
        
        setTimeout(() => {
            if(loadEl) loadEl.style.display = 'none';
            window.switchToLinkospojScreen();
            
            // Ping na server s action: start
            if (storedDiscordId && isServerOnline) {
                if (!isDevMode || (isDevMode && storedDiscordId !== "VSC-DEV")) {
                    debugLog("✅ Přihlašovací data z Launcheru byla úspěšně nalezena a použita.");
                }
                
                fetch(`${API_BASE}/api/app_ping`, { 
                    method: 'POST', 
                    headers: { 'Content-Type': 'application/json' }, 
                    body: JSON.stringify({ discord_id: storedDiscordId, action: 'start', app_version: APP_VERSION }) 
                }).then(r => r.json()).then(data => {
                    if (data.status === 'error' && !isDevMode) {
                        if (data.reason === 'db_error') {
                            console.error('DB error na serveru, zustavam prihlasen v offline/degradovanem rezimu.');
                            return;
                        }
                        alert("CHYBA: Přihlášení vypršelo nebo server účet nerozpoznal.\n\nSpouštím IDPK Launcher pro nové přihlášení...");
                        
                        // Smazat data, aby Launcher zobrazil přihlašovací obrazovku
                        const fs = require('fs');
                        const os = require('os');
                        const path = require('path');
                        const userDataPath = process.env.APPDATA ? path.join(process.env.APPDATA, 'idpk-palubni-pocitac') : os.homedir();
                        const configPath = path.join(userDataPath, 'config.json');
                        let config = {};
                        if (fs.existsSync(configPath)) {
                            try { config = JSON.parse(fs.readFileSync(configPath, 'utf8')); } catch(e){}
                        }
                        config.discord_id = "";
                        config.discord_nick = "";
                        config.email = "";
                        fs.writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');

                        const { ipcRenderer } = require('electron');
                        ipcRenderer.send('fallback-to-launcher');
                        return;
                    }
                    
                    if (data.nick && String(data.nick).trim()) {
                        window._resolvedDiscordNick = String(data.nick).trim();
                        localStorage.setItem('discordNick', window._resolvedDiscordNick);
                    }
                    if (data.roles) {
                        localStorage.setItem('userRoles', JSON.stringify(data.roles));
                    }
                    if(data.session_id) {
                        currentSessionId = data.session_id;
                        localStorage.setItem('currentSessionId', currentSessionId);
                        window.startPingLoop(); 
                    } else {
                        window.startPingLoop(); 
                    }
                }).catch(e => {
                    debugLog("Chyba při startu session ping: " + e);
                    window.startPingLoop(); 
                });
            } else {
                window.startPingLoop(); 
            }
            
            setTimeout(() => {
                if (storedDiscordId && isServerOnline) {
                    window.checkAnnouncementsFromWeb(storedDiscordId, storedAppId);
                }
            }, 3000);
            
        }, 100);
    }, bootDelay);
}

window.resetLoginFlow = function() {
    window.playClick();
    if(discordPollInterval) clearInterval(discordPollInterval);
    appState = 'LOGIN_DISCORD';
    inputValues.discordId = "";
    let el = document.getElementById('login-identifier-input');
    if(el) { 
        el.value = ""; 
        el.disabled = false; 
    }
    window.switchLoginView('login-discord-view');
}

window.startDiscordAuth = async function() {
    try {
        debugLog("Odesílám ověření pro HWID: " + machineHWID);
        const inputEl = document.getElementById('login-identifier-input');
        if (!inputEl) return;
        
        const val = inputEl.value.trim();
        if (!val || val === "") {
            window.showErrorModal("CHYBÍ ÚDAJE", "Zadejte prosím své ID nebo Nick.", false, 'warning');
            return;
        }

        let pripojeni = await zanalyzujPripojeni();
        if (pripojeni.status !== "OK") {
            if (pripojeni.status === "BLOCKED_BY_FIREWALL") {
                window.showErrorModal("ZABLOKOVÁNO ANTIVIREM", "Pro první přihlášení přes Discord je vyžadováno spojení se serverem, ale to je <b>blokováno vaším Antivirem nebo Firewallem!</b><br><br>Prosím, přidejte aplikaci do výjimek a zkuste to znovu.", false, 'warning');
            } else {
                window.showErrorModal("CHYBÍ PŘIPOJENÍ", "Pro první přihlášení (spárování účtu) je <b>vyžadován funkční internet</b>.<br><br>" + pripojeni.zprava, false, 'info');
            }
            window.resetLoginFlow();
            return;
        }
        
        appState = 'LOGIN_WAITING';
        window.switchLoginView('login-waiting-view');

        const res = await fetchBlesk(`${API_BASE}/api/app_login`, {
            method: 'POST', 
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ identifier: val, hwid: machineHWID, app_version: APP_VERSION })
        }, 6000);
        
        const textData = await res.text();
        let data;
        try {
            const fixedText = textData.replace(/"discord_id":\s*(\d+)/g, '"discord_id": "$1"');
            data = JSON.parse(fixedText);
        } catch(parseErr) {
            window.showErrorModal("CHYBA SERVERU", "Aplikace nemůže přečíst API. Zkuste zadat přímo číslo ID.", false, 'error');
            return;
        }

        if (data.status === 'success') {
            storedDiscordId = data.discord_id;
            storedNick = data.discord_nick || data.discord_id;
            localStorage.setItem('discordId', storedDiscordId);
            localStorage.setItem('discordNick', storedNick);
            window.playClick();
            appState = 'LOGIN_SETUP_CHOICE';
            window.switchLoginView('login-setup-view');
        } else if (data.status === 'waiting') {
            storedDiscordId = data.discord_id;
            discordPollInterval = setInterval(() => window.pollDiscordAuth(), 8000);
        } else if (data.status === 'error') {
            let isVerError = data.message && (data.message.toLowerCase().includes('verz') || data.message.toLowerCase().includes('podporována') || data.message.includes('VYPNUT'));
            window.showErrorModal("PŘÍSTUP ODEPŘEN", data.message, isVerError, 'error');
            window.resetLoginFlow();
        } else {
            window.showErrorModal("PŘÍSTUP ODEPŘEN", data.message || "Chybné jméno nebo HWID.", false, 'error');
            window.resetLoginFlow();
        }
    } catch(e) {
        window.showErrorModal("CHYBA SPOJENÍ", "Při pokusu o přihlášení došlo k výpadku sítě.", false, 'error');
        window.resetLoginFlow();
    }
}

window.pollDiscordAuth = async function() {
    try {
        const res = await fetchBlesk(`${API_BASE}/api/app_check`, {
            method: 'POST', 
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ discord_id: storedDiscordId, hwid: machineHWID })
        }, 4000);
        const data = await res.json();
        
        if (data.status === 'success') {
            clearInterval(discordPollInterval);
            localStorage.setItem('discordId', storedDiscordId);
            localStorage.setItem('discordNick', data.display_name || "VSC_DEV");
            if (data.app_id) {
                storedAppId = data.app_id;
                localStorage.setItem('appId', storedAppId);
            }
            appState = 'LOGIN_SETUP_CHOICE';
            window.switchLoginView('login-setup-view');
        } else if (data.status === 'error') {
            clearInterval(discordPollInterval);
            window.showErrorModal("OVĚŘENÍ SELHALO", data.message || "Zamítnuto v aplikaci Discord.", false, 'error');
        }
    } catch(e) {
        console.error('[POLL NETWORK ERROR]', e);
    } finally {
        isKoyebSyncing = false;
    }
}

window.selectLoginMethod = function(mode) {
    window.playClick();
    if (mode === 'AUTO') {
        localStorage.setItem('loginMode', 'AUTO');
        window.finalizeLogin();
    } else {
        appState = 'LOGIN_PIN_SETUP';
        inputValues.pinSetup = "";
        window.updatePinVisuals('pinSetup');
        let txt = document.getElementById('pin-header-text');
        if(txt) txt.textContent = "VYTVOŘTE NOVÝ PIN";
        let cancelBtn = document.getElementById('pin-cancel-btn');
        if(cancelBtn) cancelBtn.style.display = 'none'; 
        window.switchLoginView('login-pin-view');
    }
}

window.updatePinVisuals = function(target) {
    const val = inputValues[target];
    for(let i=1; i<=4; i++) {
        let dot = document.getElementById('pin-'+i);
        if (!dot) continue;
        if (i <= val.length) {
            dot.classList.add('active');
        } else {
            dot.classList.remove('active');
        }
    }
}

window.submitPinNumber = function(numStr) {
    if (appState === 'LOGIN_PIN_SETUP') {
        if (inputValues.pinSetup.length < 4) { 
            inputValues.pinSetup += numStr; 
        }
        window.updatePinVisuals('pinSetup');
        
        if (inputValues.pinSetup.length === 4) {
            localStorage.setItem('loginMode', 'PIN');
            localStorage.setItem('savedPin', inputValues.pinSetup);
            window.finalizeLogin();
        }
    } else if (appState === 'LOGIN_PIN_ENTER') {
        if (inputValues.pinEnter.length < 4) { 
            inputValues.pinEnter += numStr; 
        }
        window.updatePinVisuals('pinEnter');
        
        if (inputValues.pinEnter.length === 4) {
            if (inputValues.pinEnter === localStorage.getItem('savedPin')) {
                window.finalizeLogin();
            } else {
                inputValues.pinEnter = "";
                let hdr = document.getElementById('pin-header-text');
                if(hdr) { 
                    hdr.textContent = "NESPRÁVNÝ PIN!"; 
                    hdr.style.color = "#e74c3c"; 
                }
                window.updatePinVisuals('pinEnter');
                setTimeout(() => {
                    if(hdr) { 
                        hdr.textContent = "ZADEJTE PIN"; 
                        hdr.style.color = "white"; 
                    }
                }, 1500);
            }
        }
    }
}

window.finalizeLogin = function() {
    window.playClick();
    debugLog("Přihlášení úspěšné. Otevírám druhý monitor.");
    
    let loadEl = document.getElementById('loadingScreen');
    let msgEl = document.getElementById('loading-msg');
    if(loadEl && msgEl) {
        msgEl.textContent = "NAHRÁVÁNÍ GRAFIKY NA DRUHÝ MONITOR...";
        loadEl.style.zIndex = "999999"; 
        loadEl.style.display = 'flex';
    }
    window.syncDom();

    ipcRenderer.send('reload-panel-window');
    
    setTimeout(() => {
        ipcRenderer.send('open-panel-window');
        ipcRenderer.send('panel-idle');
        
        setTimeout(() => {
            document.querySelectorAll('.login-view').forEach(v => { 
                v.style.display = 'none'; 
            });
            
            window.switchToLinkospojScreen();
            
            fetch(`${API_BASE}/api/app_ping`, { 
                method: 'POST', 
                headers: { 'Content-Type': 'application/json' }, 
                body: JSON.stringify({ discord_id: storedDiscordId, action: 'start', app_version: APP_VERSION }) 
            }).then(r => r.json()).then(data => {
                
                    if (data.nick && String(data.nick).trim()) {
                        window._resolvedDiscordNick = String(data.nick).trim();
                        localStorage.setItem('discordNick', window._resolvedDiscordNick);
                    }
                    if (data.roles) {
                        localStorage.setItem('userRoles', JSON.stringify(data.roles));
                    }
                    if(data.session_id) {
                    currentSessionId = data.session_id;
                    localStorage.setItem('currentSessionId', currentSessionId);
                    window.startPingLoop(); 
                }
            }).catch(e=>{});

            if (storedDiscordId) {
                window.checkAnnouncementsFromWeb(storedDiscordId, storedAppId);
            } else {
                if(loadEl) loadEl.style.display = 'none';
                window.syncDom();
            }
        }, 2000);
    }, 1000);
}

window.backToLauncher = function() {
    window.playClick();
    
    window.submitStats(); // Záznam statistik
    
    fetch(`${API_BASE}/api/app_ping`, { 
        method: 'POST', 
        headers: { 'Content-Type': 'application/json' }, 
        body: JSON.stringify({ discord_id: storedDiscordId, action: 'stop', session_id: currentSessionId, app_version: APP_VERSION }) 
    }).catch(e=>{});
    
    setTimeout(() => {
        ipcRenderer.send('fallback-to-launcher');
    }, 500);
}

window.startPingLoop = function() {
    if(pingInterval) clearInterval(pingInterval);
    if (isAppOfflineMode || !navigator.onLine) return;
    pingInterval = setInterval(() => {
        if (!appState.startsWith('LOGIN') && appState !== 'LOCKED' && storedDiscordId && !isAppOfflineMode && navigator.onLine) {
            fetch(`${API_BASE}/api/app_ping`, { 
                method: 'POST', 
                headers: { 'Content-Type': 'application/json' }, 
                body: JSON.stringify({ discord_id: storedDiscordId, action: 'ping', session_id: currentSessionId, app_version: APP_VERSION, build: CURRENT_BUILD }) 
            }).catch(e=>{});
        }
    }, 60000);
}

window.updateAHIndicator = function() {
    const ind = document.getElementById('ah-indicator');
    if (ind) {
        if (isClassicAuto || isTimeBasedAuto || isDelayAuto) {
            ind.style.display = 'block';
        } else {
            ind.style.display = 'none';
        }
    }
    window.syncDom();
};

window.syncTimeWithCurrentStop = function() {
    if (!isClassicAuto || !routeData.stops || routeData.stops.length === 0) return;
    let currentStop = routeData.stops[routeData.realStopIndex];
    if (currentStop && currentStop.time) {
        let targetMins = window.timeToMins(currentStop.time);
        let now = new Date();
        let targetDate = new Date();
        targetDate.setHours(Math.floor(targetMins / 60) % 24, targetMins % 60, 0, 0);
        fictionalTimeOffset = targetDate.getTime() - now.getTime();
        useFictionalTime = true;
        window.timeLoop();
    }
};

const DOM = {};
window.getEl = function(id) {
    if (!DOM[id]) DOM[id] = document.getElementById(id);
    return DOM[id];
};

let _timeLoopTimer = null;
window.ensureTimeLoopStarted = function() {
    if (typeof window.timeLoop === 'function') {
        try { window.timeLoop(); } catch (_) {}
    }
    if (!_timeLoopTimer) {
        _timeLoopTimer = setInterval(window.timeLoop, 1000);
    }
};

window.timeLoop = function() {
    let now = new Date();
    if (useFictionalTime) { 
        now = new Date(now.getTime() + fictionalTimeOffset); 
    }
    
    let timeStr = window.padTime(now.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' }));
    let timeStrSec = window.padTime(now.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
    
    let liveClockEl = window.getEl('live-clock-display');
    if(liveClockEl) {
        liveClockEl.textContent = timeStrSec;
    }

    if (appState !== 'DRIVE') {
        ipcRenderer.send('update-time-delay', { timeOnly: true, timeStr: " " });
        return;
    } else {
        ipcRenderer.send('update-time-delay', { timeOnly: true, timeStr: timeStr });
    }

    let s1 = routeData.stops[routeData.realStopIndex];
    currentGlobalDelay = 0;
    
    if (s1 && s1.time && s1.time.includes(':')) {
        let currentMins = now.getHours() * 60 + now.getMinutes();
        let s1Mins = window.timeToMins(s1.time);
        currentGlobalDelay = currentMins - s1Mins;
        if (currentGlobalDelay < -720) currentGlobalDelay += 1440; 
        if (currentGlobalDelay > 720) currentGlobalDelay -= 1440;
    }

    if (window.stopFlashInterval && window.stopFlashState !== undefined) {
        window.sendDataToPanel(window.stopFlashState);
    } else {
        window.sendDataToPanel(drivePhase === 1); 
    }    
    if (!routeStartupWait) {
        window.checkAutoAnnounce(now, s1);
    }
};

window.sendDataToPanel = function(showBig = false) {
    const idx = routeData.realStopIndex; 
    let s1 = routeData.stops[idx] ? { ...routeData.stops[idx] } : null; 
    let s2 = routeData.stops[idx+1] ? { ...routeData.stops[idx+1] } : null; 
    let s3 = routeData.stops[idx+2] ? { ...routeData.stops[idx+2] } : null; 
    
    if (s1 && s1.time) s1.time = window.padTime(s1.time);
    if (s2 && s2.time) s2.time = window.padTime(s2.time);
    if (s3 && s3.time) s3.time = window.padTime(s3.time);

    let est1 = null, est2 = null, est3 = null;
    let visualDelay = currentGlobalDelay;
    
    if (isDelayAuto && lockedAutoDelayMins !== null) {
        visualDelay = lockedAutoDelayMins;
    }

    if (isDelayMode && visualDelay >= 3 && s1 && s1.time) {
        if (isDelayAuto) {
            est1 = window.padTime(window.minsToTime(window.timeToMins(s1.time) + visualDelay));
        } else {
            let now = new Date();
            if (useFictionalTime) now = new Date(now.getTime() + fictionalTimeOffset);
            est1 = window.padTime(now.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' }));
        }
        if (s2 && s2.time) est2 = window.padTime(window.minsToTime(window.timeToMins(s2.time) + visualDelay));
        if (s3 && s3.time) est3 = window.padTime(window.minsToTime(window.timeToMins(s3.time) + visualDelay));
    }
    let isDriving = (typeof appState !== 'undefined' && appState === 'DRIVE');
    if (isDriving) {
        ipcRenderer.send('update-panel-data', { 
            line: cleanLineDisplay(routeData.line), 
            destination: routeData.destination, 
            stop1: s1, 
            stop2: s2, 
            stop3: s3, 
            est1: est1, 
            est2: est2, 
            est3: est3,
            showBigStop: showBig, 
            isMuted: routeData.isMuted, 
            stopPressed: stopPressed 
        });
    }
    // --- Zápis do lokálního úložiště pro BUSE Panel ---
    try {
        let displayLine = cleanLineDisplay(routeData.line);

        let buseDest = routeData.destination;
        let viaStops = [];
        let isLastStop = false;

        if (routeData.stops && routeData.stops.length > 0) {
            isLastStop = routeData.realStopIndex >= routeData.stops.length;

            if (isLastStop) {
                buseDest = 'KONEČNÁ';
            } else {
                let candidates = [];
                for (let i = routeData.realStopIndex + 1; i < routeData.stops.length - 1; i++) {
                    let st = routeData.stops[i];
                    if (!st) continue;
                    let n = st.name.toLowerCase();
                    let isX = n.includes(' x ') || n.includes(' x,') || n.endsWith(' x') || n === 'x';
                    if (isX) continue;

                    let score = 0;
                    // Keyword scoring
                    if (n.includes('aut. st.') || n.includes('aut.st') || n.includes('aut.nádr') || n.includes('aut. nádr')) score += 100;
                    if (n.includes('žel. st.') || n.includes('žel.st') || n.includes('nádraží')) score += 90;
                    if (n.includes('nám.') || n.includes('náměstí')) score += 80;
                    if (n.includes('nemocnice') || n.includes('poliklinika')) score += 70;
                    if (n.includes('škola') || n.includes('zš')) score += 60;
                    if (n.includes('rozcestí') || n.includes('rozc.')) score -= 10;
                    // Special stops
                    if (n.includes('tachov, u rybeny')) score += 100;
                    if (n.includes('kladruby, zadní')) score += 100;
                    if (n.includes('plzeň, can') || n.includes('plzeň can')) score += 100;
                    if (n.includes('plzeň, slovany')) score += 100;
                    // GTFS importance score (normalize: ~2340 max -> ~90 bonus)
                    if (window._stopImportance) {
                        let imp = window._stopImportance[n];
                        if (imp) score += Math.round(imp.score / 26);
                    }

                    let shortName = st.name.trim();
                    if (!candidates.find(c => c.name === shortName)) {
                        candidates.push({name: shortName, score: score, index: i});
                    }
                }

                candidates.sort((a, b) => b.score - a.score);
                // Only stops with significant score (>=50), in route order, max 10
                let positiveStops = candidates.filter(c => c.score >= 50);
                positiveStops.sort((a, b) => a.index - b.index);
                let topStops = positiveStops.slice(0, 10);
                viaStops = topStops.map(c => c.name);
            }
        }

        let isDriving = (typeof appState !== 'undefined' && appState === 'DRIVE');
        if (!isDriving) {
            displayLine = 'INV_X';
            buseDest = 'SLUŽEBNÍ JÍZDA';
            viaStops = [];
            isLastStop = true;
        }
        while (viaStops.length < 10) viaStops.push('');

        localStorage.setItem('buse_data', JSON.stringify({
            pm: 'side',
            lineNum: displayLine,
            row1: buseDest,
            row2: (isLastStop && isDriving) ? 'NENASTUPOVAT' : '',
            via: !isLastStop && viaStops.some(s => s.trim().length > 0),
            viaStops: viaStops,
            isLastStop: isLastStop,
            delay: currentGlobalDelay
        }));
    } catch(e) {}
};

window.checkAutoAnnounce = function(now, s1) {
    if (appState !== 'DRIVE' || isAnnouncementPlaying || pendingStopSound || autoAnnounceCooldown || window.isAtEndOfRoute() || !s1 || !s1.time) return;

    let schedMins = window.timeToMins(s1.time);
    let currentMins = now.getHours() * 60 + now.getMinutes();
    let currentSecs = now.getSeconds();

    const _circDelta = (cur, target) => {
        let d = cur - target;
        if (d < -720) d += 1440;
        if (d > 720) d -= 1440;
        return d;
    };
    const minSec = (drivePhase === 1) ? 30 : 0;

    if (isTimeBasedAuto) {
        const d = _circDelta(currentMins, schedMins);
        if (d > 0 || (d === 0 && currentSecs >= minSec)) window.triggerAutoRapid();
    }
    else if (isDelayAuto && lockedAutoDelayMins !== null && lockedAutoStartTimeMins !== null) {
        const sinceStart = _circDelta(currentMins, lockedAutoStartTimeMins % 1440);
        if (sinceStart >= 0) {
            const d = _circDelta(currentMins, (schedMins + lockedAutoDelayMins + 1440) % 1440);
            if (d > 0 || (d === 0 && currentSecs >= minSec)) window.triggerAutoRapid();
        }
    }
};

window.triggerAutoRapid = function() {
    window.smartButtonAction();
    autoAnnounceCooldown = true;
    setTimeout(() => { autoAnnounceCooldown = false; }, 5000); 
};

window.openFunkMenu = function() { 
    window.playClick(); 
    let el = document.getElementById('funk-modal'); 
    if(el) el.style.display = 'flex'; 
    window.syncDom(); 
};

window.closeFunkMenu = function() { 
    window.playClick(); 
    let el = document.getElementById('funk-modal'); 
    if(el) el.style.display = 'none'; 
    window.syncDom(); 
};

window.toggleDelayMode = function() { 
    window.playClick(); 
    setDelayMode(!isDelayMode); 
    window.timeLoop(); 
    window.syncDom(); 
};

window.toggleRandomContinue = function() { 
    window.playClick(); 
    isRandomContinue = !isRandomContinue; 
    window.updateBtnState('btn-random-continue', isRandomContinue); 
    window.syncDom(); 
};

window.toggleTimeAuto = function() { 
    window.playClick();
    isTimeBasedAuto = !isTimeBasedAuto; 
    window.updateBtnState('btn-auto-time', isTimeBasedAuto); 
    if(isTimeBasedAuto) { 
        isClassicAuto = false; 
        window.updateBtnState('btn-auto-announce', false); 
        clearTimeout(classicAutoTimer); 
        isDelayAuto = false; 
        window.updateBtnState('btn-delay-auto', false);
        
        if (appState === 'DRIVE' && !routeStartupWait) {
            setTimeout(() => {
                let now = new Date();
                if (useFictionalTime) now = new Date(now.getTime() + fictionalTimeOffset);
                let currentStop = routeData.stops[routeData.realStopIndex];
                if(currentStop) window.checkAutoAnnounce(now, currentStop);
            }, 3000);
        }
    }
    window.updateAHIndicator();
};

window.toggleDelayAuto = function() { 
    window.playClick();
    if (!isDelayMode) {
        debugLog("<span style='color:red;'>Nejprve zapněte funkci ZPOŽDĚNÍ!</span>");
        window.syncDom();
        return;
    }
    isDelayAuto = !isDelayAuto; 
    window.updateBtnState('btn-delay-auto', isDelayAuto); 
    
    if(isDelayAuto) { 
        isClassicAuto = false; 
        window.updateBtnState('btn-auto-announce', false); 
        clearTimeout(classicAutoTimer); 
        isTimeBasedAuto = false; 
        window.updateBtnState('btn-auto-time', false);
        
        let now = new Date();
        if (useFictionalTime) { 
            now = new Date(now.getTime() + fictionalTimeOffset); 
        }
        
        let currentMins = now.getHours() * 60 + now.getMinutes();
        let startStop = routeData.stops[routeData.realStopIndex];
        
        if (startStop && startStop.time) {
            let sMins = window.timeToMins(startStop.time);
            lockedAutoDelayMins = (currentMins - sMins);
            if (now.getSeconds() > 30 && lockedAutoDelayMins >= 0) {
                lockedAutoDelayMins += 1;
            }
            if (lockedAutoDelayMins < -720) lockedAutoDelayMins += 1440;
            if (lockedAutoDelayMins > 720) lockedAutoDelayMins -= 1440;
            lockedAutoStartTimeMins = sMins + lockedAutoDelayMins;
        } else {
            lockedAutoDelayMins = 0; 
            lockedAutoStartTimeMins = currentMins;
        }

        if (appState === 'DRIVE' && !routeStartupWait) {
            setTimeout(() => {
                let checkNow = new Date();
                if (useFictionalTime) checkNow = new Date(checkNow.getTime() + fictionalTimeOffset);
                let currentStopCheck = routeData.stops[routeData.realStopIndex];
                if(currentStopCheck) window.checkAutoAnnounce(checkNow, currentStopCheck);
            }, 3000);
        }
    } else {
        lockedAutoDelayMins = null; 
        lockedAutoStartTimeMins = null;
    }
    window.updateAHIndicator();
    window.timeLoop();
};

window.toggleAutoAnnounce = function() {
    window.playClick();
    isClassicAuto = !isClassicAuto; 
    window.updateBtnState('btn-auto-announce', isClassicAuto);
    
    if(isClassicAuto) { 
        setDelayMode(false); 
        isTimeBasedAuto = false; 
        window.updateBtnState('btn-auto-time', false); 
        isDelayAuto = false; 
        window.updateBtnState('btn-delay-auto', false); 
        clearTimeout(classicAutoTimer); 
        
        if (appState === 'DRIVE' && !routeStartupWait) {
            setTimeout(() => {
                window.syncTimeWithCurrentStop();
                window.scheduleClassicAuto(); 
            }, 3000);
        }
    } else { 
        clearTimeout(classicAutoTimer); 
    }
    window.updateAHIndicator();
};

window.updateDelayDisplay = function() { 
    let slider = document.getElementById('delay-slider');
    if (slider) {
        classicAutoDelay = parseInt(slider.value); 
        slider.setAttribute('value', classicAutoDelay); 
        let dVal = document.getElementById('delay-val');
        if (dVal) {
            dVal.textContent = classicAutoDelay + "s"; 
        }
        window.syncDom();
    }
};

window.updateBtnState = function(id, state) { 
    const btn = document.getElementById(id); 
    if(btn) { 
        if(state) { 
            btn.textContent = "ZAPNUTO"; 
            btn.classList.add('on'); 
        } else { 
            btn.textContent = "VYPNUTO"; 
            btn.classList.remove('on'); 
        } 
    } 
};

window.setFictionalTime = function() {
    window.playClick();
    const inputEl = document.getElementById('fictional-time-input');
    if(!inputEl) return;
    const input = inputEl.value;
    inputEl.setAttribute('value', input); 
    if (!input) { 
        useFictionalTime = false; 
        window.timeLoop(); 
        window.syncDom(); 
        return; 
    }
    
    useFictionalTime = true;
    let parts = input.split(':'); 
    let now = new Date(); 
    let target = new Date();
    target.setHours(parseInt(parts[0]), parseInt(parts[1]), 0, 0);
    fictionalTimeOffset = target.getTime() - now.getTime();
    
    autoAnnounceCooldown = true;
    setTimeout(() => { 
        autoAnnounceCooldown = false; 
    }, 3000);

    window.timeLoop(); 
    window.closeFunkMenu();
};

window.scheduleClassicAuto = function() {
    if (!isClassicAuto || appState !== 'DRIVE' || routeStartupWait) return;
    clearTimeout(classicAutoTimer);
    classicAutoTimer = setTimeout(() => {
        if (!isClassicAuto || appState !== 'DRIVE' || routeStartupWait) return;
        if (!isAnnouncementPlaying && !window.isAtEndOfRoute()) { 
            window.smartButtonAction(); 
        } else { 
            window.scheduleClassicAuto(); 
        }
    }, classicAutoDelay * 1000);
};

window.manualContinueTrip = function() {
    window.playClick();
    window.submitStats(); // Záznam statistik
    currentHybridTemplate = null;
    if (routeData) routeData.customSounds = null;
    
    if(window.autoContinueTimeout) { 
        clearTimeout(window.autoContinueTimeout); 
        window.autoContinueTimeout = null; 
    }
    
    selectedStartStop = routeData.stops[routeData.stops.length - 1].name; 
    selectedIdpkRouteId = routeData.routeId || selectedIdpkRouteId; 
    inputValues.idpk = routeData.line; 
    
    let d1 = document.getElementById('drive-ui-wrapper'); 
    if(d1) d1.style.display = 'none';
    let d2 = document.getElementById('drive-controls-area'); 
    if(d2) d2.style.display = 'none';
    
    appState = 'IDPK_START'; 
    let d3 = document.getElementById('idpk-direction-wrapper'); 
    if(d3) d3.style.display = 'flex';
    let d4 = document.getElementById('idpk-selected-line'); 
    if(d4) {
        let valStr = window.gtfsValidity ? ` <span style="font-size:12px; color:rgba(255,255,255,0.4); font-weight:normal; margin-left: 10px;">(Data platná: ${window.gtfsValidity})</span>` : "";
        d4.innerHTML = "Linka: " + inputValues.idpk + valStr;
        if (!window.gtfsValidity) {
            ipcRenderer.invoke('get-gtfs-validity').then(val => {
                if (val) {
                    window.gtfsValidity = val;
                    d4.innerHTML = "Linka: " + inputValues.idpk + ` <span style="font-size:12px; color:rgba(255,255,255,0.4); font-weight:normal; margin-left: 10px;">(Data platná: ${val})</span>`;
                }
            }).catch(e => console.error(e));
        }
    }
    
    
    let kd = document.getElementById('key-del'); 
    if(kd) kd.style.display = 'flex';
    let kf = document.getElementById('key-funk'); 
    if(kf) kf.style.display = 'none';
    
    window.updateSelectionHeader(`VÝCHOZÍ: ${selectedStartStop}`, "window.backToManualWithLoad()");
    window.loadDestinationsForStart();
};

window.backToManualWithLoad = function() {
    window.playClick();
    let loadScreen = document.getElementById('loadingScreen');
    if (loadScreen) loadScreen.style.display = 'flex';
    window.syncDom();
    
    ipcRenderer.invoke('gtfs-get-start-stops', selectedIdpkRouteId).then(starts => {
        if(loadScreen) loadScreen.style.display = 'none';
        window.showStartStopSelection(starts);
    }).catch(e => { 
        if(loadScreen) loadScreen.style.display = 'none'; 
    });
};

window.autoStartRandomTrip = async function() {
    window.playClick();
    window.submitStats(); // Záznam statistik
    
    if (availableFiles.length === 0) return;
    
    let choices = availableFiles.filter(f => !randomHistory.includes(f));
    if (choices.length === 0) { 
        choices = availableFiles; 
        randomHistory = []; 
    }
    let pick = choices[Math.floor(Math.random() * choices.length)];
    
    randomHistory.push(pick);
    if (randomHistory.length > 5) randomHistory.shift();

    appState = 'LINKOSPOJ';
    inputValues.linkospoj = pick.replace('_auto', '').replace('-beta', '');
    window.updateLinkospojDisplay();
    
    let fileToLoad = inputValues.linkospoj;
    let resolved = window.getResolvedFile(fileToLoad);
    if (resolved) {
        fileToLoad = resolved;
    }
    
    let loadScreen = document.getElementById('loadingScreen');
    if (loadScreen) loadScreen.style.display = 'flex';
    window.syncDom();
    
    try {
        let content = await ipcRenderer.invoke('read-route-file', fileToLoad);
        if (!content) throw new Error("Nelze přečíst " + fileToLoad);
        
        let responseObj;
        const isCustomRoute = isCustomOrComm(fileToLoad) || isCustomOrComm(inputValues.linkospoj);
        if (content.toUpperCase().includes("GTFS-DATA") || content.toUpperCase().includes("GTSF-DATA") || isCustomRoute) {
            let response = await ipcRenderer.invoke('process-hybrid-file', content);
            if (response.error) {
                if (isCustomRoute) {
                    window.parseRouteData(content);
                    responseObj = {
                        lineNum: cleanLineDisplay(routeData.line),
                        routeId: routeData.routeId,
                        linkospojCode: routeData.linkospojCode,
                        destination: routeData.destination,
                        stops: routeData.stops,
                        customSounds: routeData.customSounds || null
                    };
                } else {
                    throw new Error(response.error);
                }
            } else if (response.isCustomDirect) {
                responseObj = {
                    lineNum: response.line,
                    routeId: response.line,
                    linkospojCode: response.linkospoj,
                    destination: response.destination,
                    stops: response.stops,
                    customSounds: response.customSounds || null
                };
            } else if (response.isTemplate) {
                let routeId = response.routeId; 
                currentHybridTemplate = response; 
                inputValues.idpk = response.lineNum;
                
                let starts = await ipcRenderer.invoke('gtfs-get-start-stops', routeId);
                let randomStart = (starts && starts.length > 0) ? starts[Math.floor(Math.random() * starts.length)] : null;
                
                let dests = randomStart ? await ipcRenderer.invoke('gtfs-get-destinations-from-start', { routeId, startStopName: randomStart }) : [];
                let randomDest = (dests && dests.length > 0) ? dests[Math.floor(Math.random() * dests.length)] : null;
                
                let trips = (randomStart && randomDest) ? await ipcRenderer.invoke('gtfs-get-final-trips', { routeId, startStopName: randomStart, headsign: randomDest }) : [];
                let randomTrip = (trips && trips.length > 0) ? trips[Math.floor(Math.random() * trips.length)] : null;
                
                if (randomTrip) {
                    let tripData = await ipcRenderer.invoke('hybrid-get-trip-data', { tripId: randomTrip.tripId, stopMapObj: currentHybridTemplate.stopMap });
                    if (tripData.error) throw new Error(tripData.error);
                    
                    responseObj = { 
                        lineNum: currentHybridTemplate.lineNum, 
                        routeId: routeId, 
                        linkospojCode: randomTrip.tripNumber, 
                        destination: tripData.destination, 
                        stops: tripData.stops,
                        customSounds: currentHybridTemplate.customSounds || null
                    };
                } else {
                    currentHybridTemplate = null; 
                    window.parseRouteData(content);
                    responseObj = { 
                        lineNum: routeData.line, 
                        routeId: routeData.routeId, 
                        linkospojCode: routeData.linkospojCode, 
                        destination: routeData.destination, 
                        stops: routeData.stops,
                        customSounds: routeData.customSounds || null
                    };
                }
            } else {
                responseObj = { 
                    lineNum: response.line, 
                    routeId: response.routeId, 
                    linkospojCode: response.linkospoj, 
                    destination: response.destination, 
                    stops: response.stops,
                    customSounds: response.customSounds || null
                };
            }
        } else {
            currentHybridTemplate = null; 
            window.parseRouteData(content);
            responseObj = { 
                lineNum: routeData.line, 
                routeId: routeData.routeId, 
                linkospojCode: routeData.linkospojCode, 
                destination: routeData.destination, 
                stops: routeData.stops,
                customSounds: routeData.customSounds || null
            };
        }

        let s1 = responseObj.stops[0];
        if (s1 && s1.time) {
            let targetMins = window.timeToMins(s1.time);
            let generatedDelay = 0;

            if (isClassicAuto) {
                if (isDelayMode) setDelayMode(false);
                let r = Math.random() * 100;
                if (r < 70) generatedDelay = 0;
                else if (r < 90) generatedDelay = 3 + Math.floor(Math.random() * 28);
                else generatedDelay = 31 + Math.floor(Math.random() * 30);
            } 
            else if (isTimeBasedAuto) {
                let r = Math.random() * 100;
                if (r < 38) generatedDelay = 0; 
                else if (r < 78) generatedDelay = 5 + Math.floor(Math.random() * 6); 
                else if (r < 93) generatedDelay = 11 + Math.floor(Math.random() * 15); 
                else generatedDelay = 26 + Math.floor(Math.random() * 35); 
                
                if (generatedDelay >= 3 && !isDelayMode) setDelayMode(true);
                else if (generatedDelay < 3 && isDelayMode) setDelayMode(false);
            } 
            else if (isDelayAuto) {
                let r = Math.random() * 100;
                if (r < 70) generatedDelay = 5 + Math.floor(Math.random() * 11); 
                else if (r < 90) generatedDelay = 16 + Math.floor(Math.random() * 10); 
                else if (r < 98) generatedDelay = 26 + Math.floor(Math.random() * 25); 
                else generatedDelay = 51 + Math.floor(Math.random() * 10); 
                
                if (!isDelayMode) setDelayMode(true);
                lockedAutoDelayMins = generatedDelay;
                lockedAutoStartTimeMins = targetMins + generatedDelay;
            }

            targetMins += generatedDelay;
            let now = new Date(); 
            let targetDate = new Date();
            targetDate.setHours(Math.floor(targetMins / 60) % 24, targetMins % 60, 0, 0);
            fictionalTimeOffset = targetDate.getTime() - now.getTime();
            useFictionalTime = true;
        }

        if (loadScreen) {
            loadScreen.style.display = 'none';
        }
        
        routeData.isMuted = false; 
        routeData.isSilentRoute = false;
        window.isSilentDatabaseActive = false;
        routeData.isCustom = isCustomRoute || isCustomOrComm(fileToLoad) || isCustomOrComm(inputValues.linkospoj);
        routeData.isComm = Boolean((fileToLoad && String(fileToLoad).toLowerCase().includes('comm_')) || (inputValues.linkospoj && String(inputValues.linkospoj).toLowerCase().includes('comm_')));
        routeData.isBuiltinOfficial = !routeData.isCustom && !routeData.isComm;
        routeData.loadedFile = fileToLoad;
        routeData.line = responseObj.lineNum; 
        routeData.routeId = responseObj.routeId; 
        routeData.linkospojCode = responseObj.linkospojCode;
        routeData.destination = responseObj.destination; 
        routeData.stops = responseObj.stops;
        routeData.customSounds = responseObj.customSounds || null;
        routeData.realStopIndex = 0; 
        routeData.previewStopIndex = 0; 
        drivePhase = 0;
        
        window.initStatsTracking(); // START ZÁZNAMU
        window.switchToDriveScreen(); 
        
        routeStartupWait = true;
        setTimeout(() => { 
            routeStartupWait = false;
            if (isClassicAuto) {
                window.syncTimeWithCurrentStop();
                window.scheduleClassicAuto(); 
            }
            else if (isTimeBasedAuto || isDelayAuto) {
                window.checkAutoAnnounce(new Date(), routeData.stops[0]);
            }
        }, 10000);

    } catch (e) {
        if (loadScreen) loadScreen.style.display = 'none';
        appState = 'LINKOSPOJ'; 
        inputValues.linkospoj = ""; 
        window.updateLinkospojDisplay(); 
        window.switchToLinkospojScreen();
    }
};

window.submitAction = function() {
    try {
        debugLog("Odesílám akci ve stavu: " + appState);
        window.playClick(); 
        
        if (appState === 'LOGIN_DISCORD') { 
            window.startDiscordAuth(); 
        }
        else if (appState === 'LOGIN_AUTO') { 
            window.finalizeLogin(); 
        }
        else if (appState === 'LINKOSPOJ') {
            if (linkospojFocus === 'list') { 
                window.confirmSelection(); 
                return; 
            }
            
            let fileToLoad = inputValues.linkospoj; 
            let resolved = window.getResolvedFile(fileToLoad); 
            if (resolved) { 
                fileToLoad = resolved; 
                inputValues.linkospoj = resolved; 
                window.updateLinkospojDisplay(); 
            }
            
            let loadScreen = document.getElementById('loadingScreen');
            if (loadScreen) loadScreen.style.display = 'flex';
            isSystemLoading = true; 
            window.syncDom();
            
            ipcRenderer.invoke('read-route-file', fileToLoad).then(content => {
                if (content) {
                    const isCustomRoute = isCustomOrComm(fileToLoad) || isCustomOrComm(inputValues.linkospoj);
                    if (content.toUpperCase().includes("GTFS-DATA") || content.toUpperCase().includes("GTSF-DATA") || isCustomRoute) {
                        ipcRenderer.invoke('process-hybrid-file', content).then(response => {
                            isSystemLoading = false; 
                            if(loadScreen) loadScreen.style.display = 'none';
                            
                            if (response.error) { 
                                window.showErrorModal("CHYBA LINKY", response.error);
                            } 
                            else if (response.isTemplate) {
                                currentHybridTemplate = response; 
                                if (currentHybridTemplate) {
                                    currentHybridTemplate.loadedFile = fileToLoad;
                                    currentHybridTemplate.isCustomRoute = Boolean(isCustomRoute || response.isCustomRoute);
                                    currentHybridTemplate.isCommRoute = Boolean((fileToLoad && String(fileToLoad).toLowerCase().includes('comm_')) || (inputValues.linkospoj && String(inputValues.linkospoj).toLowerCase().includes('comm_')));
                                }
                                selectedIdpkRouteId = response.routeId; 
                                inputValues.idpk = response.lineNum; 
                                if (response.routeName) window.selectedIdpkRouteName = response.routeName;
                                else window.selectedIdpkRouteName = "";
                                isSystemLoading = true; 
                                if(loadScreen) loadScreen.style.display = 'flex'; 
                                window.syncDom();
                                
                                ipcRenderer.invoke('gtfs-get-start-stops', selectedIdpkRouteId).then(starts => { 
                                    isSystemLoading = false; 
                                    if(loadScreen) loadScreen.style.display = 'none'; 
                                    if (starts && starts.length > 0) {
                                        window.showStartStopSelection(starts); 
                                    } else {
                                        window.showErrorModal("CHYBA LINKY", "Tato linka nemá žádné dostupné zastávky.");
                                    }
                                }).catch((err) => {
                                    isSystemLoading = false;
                                    if(loadScreen) loadScreen.style.display = 'none';
                                    window.showErrorModal("CHYBA LINKY", (err && err.message) || "Nepodařilo se načíst zastávky linky");
                                });
                            } else {
                                routeData.isMuted = false; 
                                routeData.isSilentRoute = false;
                                window.isSilentDatabaseActive = false;
                                routeData.isCustom = isCustomRoute || Boolean(response.isCustomRoute);
                                routeData.isComm = Boolean((fileToLoad && String(fileToLoad).toLowerCase().includes('comm_')) || (inputValues.linkospoj && String(inputValues.linkospoj).toLowerCase().includes('comm_')));
                                routeData.isBuiltinOfficial = !routeData.isCustom && !routeData.isComm;
                                routeData.loadedFile = fileToLoad;
                                routeData.line = response.line; 
                                routeData.routeId = response.routeId; 
                                routeData.linkospojCode = response.linkospoj; 
                                routeData.destination = response.destination; 
                                routeData.stops = response.stops; 
                                routeData.nextTurnus = response.nextTurnus; 
                                routeData.customSounds = response.customSounds || null; 
                                routeData.realStopIndex = 0; 
                                routeData.previewStopIndex = 0; 
                                drivePhase = 0; 
                                window.initStatsTracking(); // START ZÁZNAMU
                                window.switchToDriveScreen(); 
                                window.sendDataToPanel();
                            }
                        }).catch(e => { 
                            isSystemLoading = false; 
                            if(loadScreen) loadScreen.style.display = 'none'; 
                            debugLog("GTFS proces chyba: "+e); 
                            window.syncDom(); 
                        });
                    } else { 
                        isSystemLoading = false; 
                        if(loadScreen) loadScreen.style.display = 'none'; 
                        currentHybridTemplate = null; 
                        routeData.isMuted = false; 
                        routeData.isSilentRoute = false;
                        window.isSilentDatabaseActive = false;
                        window.parseRouteData(content); 
                        window.initStatsTracking(); // START ZÁZNAMU
                        window.switchToDriveScreen(); 
                        window.sendDataToPanel(); 
                    }
                } else { 
                    isSystemLoading = false; 
                    if(loadScreen) loadScreen.style.display = 'none'; 
                    window.showErrorModal("CHYBA", "SOUBOR NENALEZEN: " + fileToLoad); 
                    window.syncDom(); 
                }
            }).catch(e => { 
                isSystemLoading = false; 
                if(loadScreen) loadScreen.style.display = 'none'; 
            });
        }
        else if (appState === 'IDPK_LINE') {
            if (linkospojFocus === 'list') { 
                window.confirmSelection(); 
                return; 
            }
            
            if (!selectedIdpkRouteId) {
                const found = databaseFiles.find(line => { 
                    const num = line.split('|')[0].trim(); 
                    return num === inputValues.idpk || num.endsWith(inputValues.idpk); 
                });
                if(found) {
                    selectedIdpkRouteId = found.split('|')[2] ? found.split('|')[2].trim() : ""; 
                    window.selectedIdpkRouteName = found.split('|')[1] ? found.split('|')[1].trim() : "";
                } else { 
                    window.showErrorModal("CHYBA", "LINKA NENALEZENA V DB"); 
                    window.syncDom(); 
                    return; 
                }
            }
            currentHybridTemplate = null; 
            isSystemLoading = true; 
            
            let loadScreen = document.getElementById('loadingScreen');
            if(loadScreen) loadScreen.style.display = 'flex'; 
            window.syncDom();
            
            ipcRenderer.invoke('gtfs-get-start-stops', selectedIdpkRouteId).then(starts => { 
                isSystemLoading = false; 
                if(loadScreen) loadScreen.style.display = 'none'; 
                
                if (starts.length === 0 || (starts.length === 1 && starts[0].includes("CHYBA"))) {
                    window.showErrorModal("CHYBA", starts.length > 0 ? starts[0] : "ŽÁDNÉ SPOJE K LINCE"); 
                    window.syncDom();
                } else { 
                    window.showStartStopSelection(starts); 
                }
            }).catch(e => { 
                isSystemLoading = false; 
                if(loadScreen) loadScreen.style.display = 'none'; 
            });
        }
    } catch(err) {
        window.onerror("Chyba při Submit: " + err.message, "", 0, 0, err);
    }
};

window.updateLinkospojDisplay = function() { 
    let rawInput = inputValues.linkospoj || ''; 
    let displayEl = document.getElementById('display-linkospoj');
    if (!displayEl) return;
    
    if (!rawInput) { 
        displayEl.textContent = '-----'; 
        return; 
    }
    
    let resolvedFile = window.getResolvedFile(rawInput); 
    let isBeta = false; 
    let cleanText = rawInput.toString();
    
    if (resolvedFile) { 
        isBeta = resolvedFile.toUpperCase().includes('BETA'); 
        cleanText = resolvedFile.replace(/_auto-BETA/i, '').replace(/_auto/i, '').replace(/-BETA/i, '').replace(/_BETA/i, ''); 
    } else { 
        isBeta = rawInput.toString().toUpperCase().includes('BETA'); 
        cleanText = rawInput.toString().replace(/_auto-BETA/i, '').replace(/_auto/i, '').replace(/-BETA/i, '').replace(/_BETA/i, ''); 
    }
    
    if (isBeta) { 
        displayEl.innerHTML = `<span class="beta-badge">BETA</span><span class="beta-text">${cleanText}</span>`; 
    } else { 
        displayEl.innerHTML = `<span>${cleanText}</span>`; 
    }
};

window.updateLinkospojUI = function() { 
    // update legacy toggle/checkbox elements if they exist
    const check = document.getElementById(appState === 'IDPK_LINE' ? 'idpk-checkbox' : 'checkbox-icon'); 
    const toggle = document.getElementById(appState === 'IDPK_LINE' ? 'idpk-list-toggle' : 'list-toggle'); 
    
    if (linkospojFocus === 'list' || isListOpen) { 
        if(toggle) toggle.classList.add('selected'); 
    } else { 
        if(toggle) toggle.classList.remove('selected'); 
    }
    
    if(check) check.textContent = isListOpen ? "[x]" : "[ ]";
    
    window.syncDom();
};

window.selectListItem = function(index) {
    if(appState === 'IDPK_LINE') {
        let parts = filteredFiles[index].split('|'); 
        inputValues.idpk = parts[0].trim(); 
        selectedIdpkRouteId = parts[2] ? parts[2].trim() : "";
        window.selectedIdpkRouteName = parts[1] ? parts[1].trim() : "";
        
        let disp = document.getElementById('display-idpk'); 
        if (disp) disp.textContent = inputValues.idpk;
        
        selectedListIndex = index; 
        linkospojFocus = 'input'; 
        isListOpen = false; 
        
        window.updateLinkospojUI(); 
        window.playClick(); 
        window.submitAction();
    } else {
        inputValues.linkospoj = filteredFiles[index]; 
        selectedListIndex = index; 
        linkospojFocus = 'input'; 
        isListOpen = false; 
        
        window.updateLinkospojDisplay(); 
        window.updateLinkospojUI(); 
        window.playClick(); 
        window.submitAction(); 
    }
};

window.renderLinkList = function() { 
    const listEl = document.getElementById('link-list'); 
    if(!listEl) return;
    
    let html = "";
    filteredFiles.forEach((file, index) => { 
        let isSelected = (index === selectedListIndex) ? "selected" : "";
        let parts = file.split('|');
        let rawLeft = parts[0].trim();
        let srcMeta = parts[2] ? parts[2].trim().toUpperCase() : '';
        let isComm = srcMeta === 'KOMUNITA' || rawLeft.toLowerCase().startsWith('comm_') || rawLeft.toLowerCase().includes('komunit');
        let isOwn = !isComm && (srcMeta === 'VLASTNÍ' || srcMeta === 'VLASTNI' || rawLeft.toLowerCase().includes('_custom') || rawLeft.toLowerCase().startsWith('user_'));
        let cleanName = rawLeft.replace(/_auto-BETA/i, '').replace(/_auto/i, '').replace(/-BETA/i, '').replace(/_custom/i, '').replace(/^comm_/i, '');
        let isBeta = file.toUpperCase().includes('BETA');
        let routeName = parts[1] ? parts[1].trim() : "";
        if (typeof formatStopName === 'function') routeName = formatStopName(routeName);
        
        html += `<div class="link-suggestion-item ${isSelected}" onclick="window.selectListItem(${index})">`;
        html += `<span class="lsi-badge${isComm ? ' comm' : (isOwn ? ' own' : (isBeta ? ' beta' : ''))}">${cleanName.toUpperCase()}</span>`;
        if(routeName) html += `<span class="lsi-name">${routeName}${isComm ? ' [KOMUNITNÍ]' : (isOwn ? ' [VLASTNÍ]' : (isBeta ? ' BETA' : ''))}</span>`;
        else if (isComm) html += `<span class="lsi-name">[KOMUNITNÍ LINKA]</span>`;
        else if (isOwn) html += `<span class="lsi-name">[VLASTNÍ LINKA]</span>`;
        else html += `<span class="lsi-name">Linka ${cleanName.toUpperCase()}</span>`;
        html += `</div>`;
    }); 
    listEl.innerHTML = html;
    window.syncDom();
};

window.getResolvedFile = function(inputStr) { 
    if (!inputStr) return null; 
    let str = inputStr.toString().toLowerCase();
    
    let exact = availableFiles.find(f => f.toLowerCase() === str); 
    if (exact) return exact; 
    
    let searchNum = str.replace(/\D/g, ''); 
    if (!searchNum) return null; 
    
    let commMatch = availableFiles.find(f => {
        let fNums = f.split('|')[0].replace(/\D/g, '');
        return fNums === searchNum && (f.toLowerCase().includes('_custom') || f.toLowerCase().includes('comm_'));
    });
    if (commMatch) return commMatch;

    let betaMatch = availableFiles.find(f => { 
        let fNums = f.split('|')[0].replace(/\D/g, ''); 
        return fNums.startsWith(searchNum) && f.toUpperCase().includes('BETA'); 
    }); 
    if (betaMatch) return betaMatch; 
    
    let fuzzy = availableFiles.find(f => { 
        let fNums = f.split('|')[0].replace(/\D/g, ''); 
        return fNums.startsWith(searchNum); 
    }); 
    return fuzzy || null; 
};

window.toggleListMouse = function() { 
    window.playClick(); 
    if(appState !== 'LINKOSPOJ' && appState !== 'IDPK_LINE') return; 
    
    if(isListOpen) { 
        isListOpen = false; 
        linkospojFocus = 'input'; 
    } else { 
        isListOpen = true; 
        linkospojFocus = 'list'; 
        selectedListIndex = 0; 
        window.updateFilter(); 
    } 
    window.updateLinkospojUI(); 
};

window.updateFilter = function() { 
    if (appState === 'LINKOSPOJ') { 
        const val = (inputValues.linkospoj || "").toString().toLowerCase(); 
        filteredFiles = val ? availableFiles.filter(f => { 
            let fClean = f.toLowerCase().replace(/[^a-z0-9]/g, ''); 
            let vClean = val.replace(/[^a-z0-9]/g, ''); 
            return fClean.includes(vClean) || f.toLowerCase().includes(val); 
        }) : availableFiles; 
    } else { 
        const val = (inputValues.idpk || "").toString(); 
        filteredFiles = val ? databaseFiles.filter(f => { 
            const lineNum = f.split('|')[0].trim(); 
            return lineNum.includes(val) || lineNum.endsWith(val); 
        }) : databaseFiles; 
    } 
};

window.updateSelectionHeader = function(title, backActionStr) { 
    const header = document.getElementById('selection-header'); 
    if(!header) return;
    
    header.innerHTML = ""; 
    header.style.position = "relative"; 
    
    if (backActionStr) { 
        const arrow = document.createElement('div'); 
        arrow.innerHTML = "&#10094;"; 
        arrow.style.cssText = "position:absolute; left:20px; top:50%; transform:translateY(-50%); font-size:30px; cursor:pointer; color:var(--idpk-yellow);"; 
        arrow.setAttribute('onclick', `event.stopPropagation(); window.playClick(); ${backActionStr}`); 
        header.appendChild(arrow); 
    } 
    const text = document.createElement('span'); 
    text.textContent = title; 
    header.appendChild(text); 
    header.onclick = null; 
    
    window.syncDom();
};

window.switchToIdpkMode = function() {
    window.isSilentDatabaseActive = true;

    const mk = document.getElementById('main-keypad');
    if (mk) mk.style.display = 'none';
    const hp = document.getElementById('home-action-panel');
    if (hp) hp.style.display = 'flex';
    if (typeof window.updateActionPanelRoles === 'function') window.updateActionPanelRoles();
 
    window.playClick(); 
    appState = 'IDPK_LINE'; 
    inputValues.idpk = ""; 
    selectedIdpkRouteId = ""; 
    currentHybridTemplate = null; 

    ipcRenderer.invoke('gtfs-load-routes').then(db => { 
        databaseFiles = db; if (typeof listMode === 'undefined' || listMode === 'IDPK') { filteredFiles = db; renderLinesList(); } 
        if (appState === 'IDPK_LINE') {
            const searchIdpkEl = document.getElementById('search-idpk-input');
            if (searchIdpkEl) searchIdpkEl.value = '';
            window.renderSmartLinkList('', 'IDPK');
            window.updateLinkospojUI(); 
        }
    }).catch(()=>{});
    
    let lWrap = document.getElementById('linkospoj-wrapper'); 
    if(lWrap) lWrap.style.display = 'none'; 
    
    let idpkWrap = document.getElementById('idpk-db-wrapper'); 
    if(idpkWrap) {
        idpkWrap.style.display = 'flex'; 
    }
    
    let delK = document.getElementById('key-del'); 
    if(delK) delK.style.display = 'flex';
    
    let funK = document.getElementById('key-funk'); 
    if(funK) funK.style.display = 'none';
    
    linkospojFocus = 'input'; 
    isListOpen = false; 
    filteredFiles = databaseFiles; 
    
    window.updateLinkospojUI(); 
    
    let disp = document.getElementById('display-idpk'); 
    if(disp) disp.textContent = "-----"; 
    
    window.syncDom();
};

window.backToManual = function() {
    window.isSilentDatabaseActive = false;

    const mk = document.getElementById('main-keypad');
    if (mk) mk.style.display = 'none';
    const hp = document.getElementById('home-action-panel');
    if (hp) hp.style.display = 'flex';
    if (typeof window.updateActionPanelRoles === 'function') window.updateActionPanelRoles();
 
    appState = 'LINKOSPOJ'; 
    inputValues.linkospoj = ""; 
    
    let d1 = document.getElementById('idpk-db-wrapper'); 
    if (d1) d1.style.display = 'none'; 
    
    let d2 = document.getElementById('idpk-direction-wrapper'); 
    if (d2) d2.style.display = 'none'; 
    
    let d3 = document.getElementById('linkospoj-wrapper'); 
    if (d3) d3.style.display = 'flex'; 
    
    
    
    let del = document.getElementById('key-del'); 
    if(del) del.style.display = 'flex';
    
    let fnk = document.getElementById('key-funk'); 
    if(fnk) fnk.style.display = 'none';
    
    linkospojFocus = 'input'; 
    isListOpen = false; 

    ipcRenderer.invoke('get-link-files').then(files => { 
        if (Array.isArray(files)) {
            files.sort((a, b) => {
                const aComm = a.toLowerCase().includes('_custom') || a.toLowerCase().includes('comm_');
                const bComm = b.toLowerCase().includes('_custom') || b.toLowerCase().includes('comm_');
                if (aComm && !bComm) return -1;
                if (!aComm && bComm) return 1;
                return a.localeCompare(b, undefined, { numeric: true });
            });
        }
        availableFiles = files; 
        if (typeof listMode !== 'undefined' && listMode === 'JSON') { filteredFiles = files; renderLinesList(); } 
        if (Array.isArray(files) && files.some(f => !f.includes('|'))) {
            setTimeout(() => {
                ipcRenderer.invoke('get-link-files').then(refreshed => {
                    if (Array.isArray(refreshed) && refreshed.length) {
                        availableFiles = refreshed;
                        if (typeof listMode !== 'undefined' && listMode === 'JSON') { filteredFiles = refreshed; renderLinesList(); }
                    }
                }).catch(()=>{});
            }, 800);
        } 
        if (appState === 'LINKOSPOJ') {
            window.updateLinkospojUI(); 
        }
    }).catch(()=>{});
    
    window.updateLinkospojUI(); 
    window.syncDom();
    window.sendDataToPanel();
};

window.backToIdpkList = function() { 
    appState = 'IDPK_LINE'; 
    let d1 = document.getElementById('idpk-direction-wrapper'); 
    if(d1) d1.style.display = 'none'; 
    
    let d2 = document.getElementById('idpk-db-wrapper'); 
    if(d2) d2.style.display = 'flex'; 
    
    let del = document.getElementById('key-del'); 
    if(del) del.style.display = 'flex';
    
    let fnk = document.getElementById('key-funk'); 
    if(fnk) fnk.style.display = 'none';
    
    window.syncDom();
    window.sendDataToPanel();
};

window.backToIdpkMode = function() {
    appState = 'IDPK_LINE'; 
    let d1 = document.getElementById('idpk-direction-wrapper'); 
    if(d1) d1.style.display = 'none'; 
    
    let d2 = document.getElementById('idpk-db-wrapper'); 
    if(d2) d2.style.display = 'flex'; 
    
    let del = document.getElementById('key-del'); 
    if(del) del.style.display = 'flex';
    
    let fnk = document.getElementById('key-funk'); 
    if(fnk) fnk.style.display = 'none';
    
    window.syncDom();
    window.sendDataToPanel();
};

window.selectStartStop = function(s) { 
    window.playClick(); 
    selectedStartStop = s; 
    window.loadDestinationsForStart(); 
};

window.showStartStopSelection = function(starts) { 
    const priorState = appState;
    appState = 'IDPK_START'; 
    let w1 = document.getElementById('idpk-db-wrapper'); 
    if(w1) w1.style.display = 'none'; 
    
    let w2 = document.getElementById('linkospoj-wrapper'); 
    if(w2) w2.style.display = 'none'; 
    
    let w3 = document.getElementById('idpk-direction-wrapper'); 
    if(w3) w3.style.display = 'flex'; 
    
    let sl = document.getElementById('idpk-selected-line'); 
    if(sl) {
        let valStr = window.gtfsValidity ? ` <span style="font-size:12px; color:rgba(255,255,255,0.4); font-weight:normal; margin-left: 10px;">(${window.gtfsValidity})</span>` : "";
        if (window.selectedIdpkRouteName) {
            sl.innerHTML = "Linka: " + inputValues.idpk + " " + window.selectedIdpkRouteName + valStr;
        } else {
            sl.innerHTML = "Linka: " + inputValues.idpk + valStr;
        }
        if (!window.gtfsValidity) {
            ipcRenderer.invoke('get-gtfs-validity').then(val => {
                if (val) {
                    window.gtfsValidity = val;
                    let vStr = ` <span style="font-size:12px; color:rgba(255,255,255,0.4); font-weight:normal; margin-left: 10px;">(${val})</span>`;
                    if (window.selectedIdpkRouteName) {
                        sl.innerHTML = "Linka: " + inputValues.idpk + " " + window.selectedIdpkRouteName + vStr;
                    } else {
                        sl.innerHTML = "Linka: " + inputValues.idpk + vStr;
                    }
                }
            }).catch(e => console.error(e));
        }
    }
    
    const backAction = (priorState === 'IDPK_LINE') ? "window.backToIdpkMode()" : "window.backToManual()";
    window.updateSelectionHeader("OD — Výchozí zastávka", backAction); 
    
    window.lastDirectionType = 'starts';
    window.currentDirectionItems = [...starts];
    const stopSearch = document.getElementById('search-stop-input');
    if (stopSearch) stopSearch.value = "";
    const stopBar = document.getElementById('search-stop-bar');
    if (stopBar) stopBar.style.display = (starts.length > 5) ? 'flex' : 'none';

    const container = document.getElementById('direction-list'); 
    if(!container) return; 
    
    if (starts.length === 0) { 
        container.innerHTML = '<div class="link-select-section-title" style="padding:4px 2px 8px;">Vyberte odkud jedete</div>';
        window.showErrorModal("CHYBA", "Žádná data zastávek"); 
        return;
    } 
    
    window.renderDirectionList(starts, 'starts');
};

window.renderDirectionList = function(items, type) {
    const container = document.getElementById('direction-list');
    if (!container) return;
    
    if (type === 'starts') {
        container.innerHTML = '<div class="link-select-section-title" style="padding:4px 2px 8px;">Vyberte odkud jedete (' + items.length + ')</div>';
        if (items.length === 0) {
            container.innerHTML += '<div class="link-no-results" style="padding:15px; text-align:center; color:rgba(255,255,255,0.5);">Žádná odpovídající zastávka</div>';
            return;
        }
        items.forEach(s => { 
            const div = document.createElement('div'); 
            div.className = 'link-suggestion-item';
            div.style.cssText = 'margin-bottom: 4px;';
            div.innerHTML = `<span class="lsi-badge" style="font-size:14px; min-width:40px; background:rgba(4,142,86,0.25); border-color:rgba(4,142,86,0.6); color:#2ecc71;"><i class="fas fa-map-marker-alt"></i></span>
                             <div style="display:flex; flex-direction:column; justify-content:center; align-items:flex-start;">
                                 <span class="lsi-name" style="font-size:14px; font-weight:bold; color:white;">${s}</span>
                                 <span style="font-size:10px; color:rgba(255,255,255,0.4); text-transform:uppercase; letter-spacing:1px; margin-top:2px;">Výchozí zastávka (OD)</span>
                             </div>`;
            div.setAttribute('onclick', `window.selectStartStop(${JSON.stringify(s)})`); 
            container.appendChild(div); 
        }); 
    } else if (type === 'dests') {
        container.innerHTML = `<div class="link-select-section-title" style="padding:10px; background:rgba(0,0,0,0.2); border-radius:10px; margin-bottom:12px; color:#fff; font-size:12px; text-transform:uppercase; border:1px solid rgba(255,255,255,0.1);">Z: <b style="color:var(--idpk-yellow); font-size:15px; display:block; margin-top:4px;">${selectedStartStop}</b></div>`; 
        if (items.length === 0) {
            container.innerHTML += '<div class="link-no-results" style="padding:15px; text-align:center; color:rgba(255,255,255,0.5);">Žádná odpovídající zastávka</div>';
            return;
        }
        items.forEach(d => { 
            const div = document.createElement('div'); 
            div.className = 'link-suggestion-item';
            div.style.cssText = 'margin-bottom: 4px;';
            div.innerHTML = `<span class="lsi-badge" style="font-size:14px; min-width:40px; background:rgba(231,76,60,0.2); border-color:rgba(231,76,60,0.6); color:#e74c3c;"><i class="fas fa-flag-checkered"></i></span>
                             <div style="display:flex; flex-direction:column; justify-content:center; align-items:flex-start;">
                                 <span class="lsi-name" style="font-size:14px; font-weight:bold; color:white;">${d}</span>
                                 <span style="font-size:10px; color:rgba(255,255,255,0.4); text-transform:uppercase; letter-spacing:1px; margin-top:2px;">Cílová zastávka (DO)</span>
                             </div>`;
            div.setAttribute('onclick', `window.selectDestination(${JSON.stringify(d)})`); 
            container.appendChild(div); 
        }); 
    }
    window.syncDom();
};

window.filterStopSelection = function(query) {
    if (!window.currentDirectionItems) return;
    const qClean = (query || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
    if (!qClean) {
        window.renderDirectionList(window.currentDirectionItems, window.lastDirectionType);
        return;
    }
    const qTokens = qClean.replace(/[^a-z0-9]/g, ' ').split(/\s+/).filter(Boolean);
    const filtered = window.currentDirectionItems.filter(item => {
        const itemClean = (item || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
        if (itemClean.includes(qClean)) return true;
        return qTokens.length > 0 && qTokens.every(t => {
            if (t.startsWith('haj')) return itemClean.includes('haj');
            if (t.startsWith('skol')) return itemClean.includes('skol') || itemClean.includes('zs');
            if (t.startsWith('rozc')) return itemClean.includes('rozc');
            if (t.startsWith('nadr')) return itemClean.includes('nadr');
            return itemClean.includes(t);
        });
    });
    window.renderDirectionList(filtered, window.lastDirectionType);
};

window.reloadStartStops = function() {
    isSystemLoading = true; 
    let l = document.getElementById('loadingScreen'); 
    if(l) l.style.display = 'flex'; 
    window.syncDom(); 
    
    ipcRenderer.invoke('gtfs-get-start-stops', selectedIdpkRouteId).then(starts => { 
        isSystemLoading = false; 
        if(l) l.style.display = 'none'; 
        window.showStartStopSelection(starts); 
    }).catch(e => { 
        isSystemLoading = false; 
        if(l) l.style.display = 'none'; 
    });
};

window.selectDestination = function(d) { 
    window.playClick(); 
    selectedDestination = d; 
    window.loadTimesForTrip(); 
};

window.loadDestinationsForStart = function() { 
    isSystemLoading = true; 
    let l = document.getElementById('loadingScreen'); 
    if(l) l.style.display = 'flex'; 
    window.syncDom(); 
    
    ipcRenderer.invoke('gtfs-get-destinations-from-start', { routeId: selectedIdpkRouteId, startStopName: selectedStartStop }).then(dests => { 
        isSystemLoading = false; 
        if(l) l.style.display = 'none'; 
        
        window.lastDirectionType = 'dests';
        window.currentDirectionItems = [...dests];
        const stopSearch = document.getElementById('search-stop-input');
        if (stopSearch) stopSearch.value = "";
        const stopBar = document.getElementById('search-stop-bar');
        if (stopBar) stopBar.style.display = (dests.length > 5) ? 'flex' : 'none';

        window.updateSelectionHeader("DO — Cílová zastávka", "window.reloadStartStops()"); 
        window.renderDirectionList(dests, 'dests');
    }).catch(e=>{ 
        isSystemLoading = false; 
        if(l) l.style.display = 'none'; 
    }); 
};

window.loadTimesForTrip = function() { 
    isSystemLoading = true; 
    let l = document.getElementById('loadingScreen'); 
    if(l) l.style.display = 'flex'; 
    window.syncDom(); 
    
    const stopBar = document.getElementById('search-stop-bar');
    if (stopBar) stopBar.style.display = 'none';
    
    ipcRenderer.invoke('gtfs-get-final-trips', { routeId: selectedIdpkRouteId, startStopName: selectedStartStop, headsign: selectedDestination }).then(trips => { 
        isSystemLoading = false; 
        if(l) l.style.display = 'none'; 
        
        window.updateSelectionHeader("ČAS — Výběr spoje", "window.loadDestinationsForStart()"); 
        const container = document.getElementById('direction-list'); 
        if(!container) return; 
        
        container.innerHTML = `<div class="link-select-section-title" style="padding:4px 2px 8px;">Z: <b style="color:rgba(255,255,255,0.8)">${selectedStartStop}</b> → <b style="color:rgba(255,255,255,0.8)">${selectedDestination}</b></div>`; 
        
        if (trips.length === 0) { 
            window.showErrorModal("CHYBA", "Žádné spoje nenalezeny"); 
            return; 
        } 
        
        const spojCounts = {};
        trips.forEach(t => {
            spojCounts[t.spojNum] = (spojCounts[t.spojNum] || 0) + 1;
        });

        const activeTrips = trips.filter(t => t.isInSeason !== false);
        const inactiveTrips = trips.filter(t => t.isInSeason === false);

        const renderTrip = (trip, isInactive) => {
            const spojNum = trip.spojNum || 0;
            const isWeekend = spojNum >= 100;
            
            // Default styling
            let bgStyle = isWeekend 
                ? 'background:rgba(4,142,86,0.05); border-color:rgba(4,142,86,0.3);'
                : 'background:rgba(255,255,255,0.04); border-color:rgba(255,255,255,0.06);';
            let badgeStyle = isWeekend 
                ? 'background:rgba(4,142,86,0.25); border-color:rgba(4,142,86,0.6); color:#2ecc71;'
                : 'background:rgba(244,204,23,0.2); border-color:rgba(244,204,23,0.4); color:var(--idpk-yellow);';
            
            let extraLabel = '';
            
            let dowReason = "";
            if (trip.dow) {
                const [mo, tu, we, th, fr, sa, su] = trip.dow;
                const isWork = (mo && tu && we && th && fr && !sa && !su);
                const isWkend = (!mo && !tu && !we && !th && !fr && sa && su);
                if (isWkend) dowReason = "JEDE POUZE O VÍKENDU";
                else if (!mo && !tu && !we && !th && !fr && !sa && su) dowReason = "JEDE POUZE V NEDĚLI";
                else if (!mo && !tu && !we && !th && !fr && sa && !su) dowReason = "JEDE POUZE V SOBOTU";
                else if (isWork) dowReason = "JEDE POUZE V PRACOVNÍ DNY";
            }

            // Detour styling (výluka)
            if (!isInactive && spojCounts[spojNum] > 1 && trip.isRunningToday) {
                bgStyle = `
                    background: repeating-linear-gradient(45deg, rgba(244,204,23,0.05), rgba(244,204,23,0.05) 10px, rgba(244,204,23,0.15) 10px, rgba(244,204,23,0.15) 20px);
                    border-color: rgba(244,204,23,0.6);
                `;
                extraLabel = '<span style="background:var(--idpk-yellow); color:black; font-size:9px; font-weight:bold; padding:2px 4px; border-radius:3px; margin-left:5px;">🚧 ZMĚNA / VÝLUKA</span>';
            } else if (!isInactive && !trip.isRunningToday && dowReason) {
                extraLabel = `<span style="background:rgba(255,255,255,0.1); color:#ccc; font-size:9px; font-weight:bold; padding:2px 4px; border-radius:3px; margin-left:5px;">ℹ️ ${dowReason}</span>`;
            }
            
            if (isInactive) {
                let todayDt = new Date();
                let todayStr = todayDt.getFullYear() + String(todayDt.getMonth()+1).padStart(2,'0') + String(todayDt.getDate()).padStart(2,'0');
                let inactiveReason = "⏳ SEZÓNNÍ / MIMO PLATNOST";
                if (trip.rawEndDate && trip.rawEndDate < todayStr) inactiveReason = "❌ ZASTARALÝ SPOJ";
                else if (trip.rawStartDate && trip.rawStartDate > todayStr) inactiveReason = "📅 BUDOUCÍ SPOJ";
                
                bgStyle = 'background:rgba(0,0,0,0.3); border-color:rgba(255,255,255,0.1); opacity:0.65; filter: grayscale(60%);';
                extraLabel = `<span style="background:rgba(255,255,255,0.15); color:white; font-size:9px; font-weight:bold; padding:2px 4px; border-radius:3px; margin-left:5px;">${inactiveReason}</span>`;
            }

            const spojLabel = String(spojNum).padStart(2, '0');
            const typeLabel = isWeekend ? '🟢 VÍKEND' : '📅 PRACOVNÍ';
            
            // Service validity badge
            let validityBadge = '';
            if (trip.serviceValidFrom && trip.serviceValidTo) {
                validityBadge = `<span style="font-size:9px; color:rgba(255,255,255,0.4); letter-spacing:0.5px; margin-top:2px; display:block;">📋 JŘ ${trip.serviceValidFrom}–${trip.serviceValidTo}</span>`;
            }
            
            const div = document.createElement('div'); 
            div.className = 'link-suggestion-item';
            div.style.cssText = `margin-bottom: 4px; align-items: center; ${bgStyle}`;
            div.innerHTML = `
                <span class="lsi-badge" style="font-size:20px; min-width:55px; ${badgeStyle}">${spojLabel}</span>
                <span class="lsi-name" style="flex-direction:column; align-items:flex-start; gap:0;">
                    <span style="display:flex; align-items:center; width:100%;">
                        <span style="font-size:20px; font-weight:900; color:white;">${window.padTime(trip.time)}</span>
                        ${extraLabel}
                    </span>
                    <span style="font-size:10px; color:rgba(255,255,255,0.45); letter-spacing:1px; margin-top:1px;">${typeLabel}</span>
                    ${validityBadge}
                </span>
            `;
            div.setAttribute('onclick', `window.finalizeTripSelection(${JSON.stringify(trip.tripId)}, ${JSON.stringify(trip.headsign)}, ${JSON.stringify(trip.tripNumber)})`);
            container.appendChild(div); 
        };

        activeTrips.forEach(t => renderTrip(t, false));
        
        if (inactiveTrips.length > 0) {
            const sep = document.createElement('div');
            sep.className = 'link-select-section-title';
            sep.style.cssText = 'padding:15px 2px 8px; margin-top:10px; border-top:1px solid rgba(255,255,255,0.1);';
            sep.innerHTML = 'Ostatní / Sezónní spoje';
            container.appendChild(sep);
            inactiveTrips.forEach(t => renderTrip(t, true));
        }

        window.syncDom(); 
    }).catch(e=>{ 
        isSystemLoading = false; 
        if(l) l.style.display = 'none'; 
    }); 
};

window.finalizeTripSelection = function(tripId, destination, tripNumber) { 
    if (currentHybridTemplate) { 
        isSystemLoading = true; 
        let l = document.getElementById('loadingScreen'); 
        if(l) l.style.display = 'flex'; 
        window.syncDom(); 
        
        ipcRenderer.invoke('hybrid-get-trip-data', { tripId: tripId, stopMapObj: currentHybridTemplate.stopMap, routeId: selectedIdpkRouteId || currentHybridTemplate.routeId, lineNum: currentHybridTemplate.lineNum }).then(async response => { 
            let resolvedCustomSounds = response.customSounds || (currentHybridTemplate && currentHybridTemplate.customSounds) || null;
            if (!resolvedCustomSounds) {
                try {
                    resolvedCustomSounds = await ipcRenderer.invoke('get-route-general-sounds', {
                        routeId: selectedIdpkRouteId || (currentHybridTemplate && currentHybridTemplate.routeId),
                        lineNum: (currentHybridTemplate && currentHybridTemplate.lineNum) || inputValues.idpk
                    });
                } catch (_) { }
            }
            isSystemLoading = false; 
            if(l) l.style.display = 'none'; 
            
            if (response.error) { 
                window.showErrorModal("CHYBA", response.error); 
                return; 
            } 
            
            routeData.isMuted = false; 
            routeData.isSilentRoute = false;
            window.isSilentDatabaseActive = false;
            routeData.isCustom = Boolean(currentHybridTemplate && currentHybridTemplate.isCustomRoute) || isCustomOrComm(currentHybridTemplate && currentHybridTemplate.loadedFile);
            routeData.isComm = Boolean(currentHybridTemplate && currentHybridTemplate.isCommRoute);
            routeData.isBuiltinOfficial = !routeData.isCustom && !routeData.isComm;
            routeData.loadedFile = (currentHybridTemplate && currentHybridTemplate.loadedFile) || '';
            routeData.line = currentHybridTemplate.lineNum; 
            routeData.routeId = selectedIdpkRouteId || (currentHybridTemplate && currentHybridTemplate.routeId); 
            routeData.linkospojCode = tripNumber; 
            routeData.destination = response.destination; 
            routeData.stops = response.stops; 
            routeData.customSounds = resolvedCustomSounds;
            routeData.realStopIndex = 0; 
            routeData.previewStopIndex = 0; 
            drivePhase = 0; 
            
            let w = document.getElementById('idpk-direction-wrapper'); 
            if(w) w.style.display = 'none'; 
            
            if (isStatsActive && statsAnnouncedStops.length > 0) {
                window.submitStats();
            }
            window.initStatsTracking(); 
            window.switchToDriveScreen(); 
            window.sendDataToPanel(); 
        }).catch(e=>{ 
            isSystemLoading = false; 
            if(l) l.style.display = 'none'; 
        }); 
    } else { 
        window.startIdpkRide(tripId, destination, tripNumber); 
    } 
};

window.startIdpkRide = function(tripId, destination, tripNumber) { 
    currentHybridTemplate = null;
    if (routeData) routeData.customSounds = null;
    isSystemLoading = true; 
    let l = document.getElementById('loadingScreen'); 
    if(l) l.style.display = 'flex'; 
    window.syncDom(); 
    
    const isSilentMode = Boolean(window.isSilentDatabaseActive);
    ipcRenderer.invoke('gtfs-get-stops', { tripId: tripId, isSilent: isSilentMode }).then(async stops => { 
        let resolvedCustomSounds = (currentHybridTemplate && currentHybridTemplate.customSounds) || null;
        if (!resolvedCustomSounds) {
            try {
                resolvedCustomSounds = await ipcRenderer.invoke('get-route-general-sounds', { routeId: selectedIdpkRouteId, lineNum: inputValues.idpk });
            } catch (_) { }
        }
        isSystemLoading = false; 
        if(l) l.style.display = 'none'; 
        
        if (stops.error) { 
            window.showErrorModal("CHYBA", stops.error); 
            return; 
        } 
        if (stops.length === 0) { 
            window.showErrorModal("CHYBA", "Spoj nemá zastávky"); 
            return; 
        } 
        
        const hasGeneralAudio = Boolean(resolvedCustomSounds && (resolvedCustomSounds.next || resolvedCustomSounds.req || resolvedCustomSounds.terminus));
        const hasAudio = stops.some(s => (s.audio && String(s.audio).trim().length > 4) || (s.snd && s.snd.name)) || hasGeneralAudio;
        const isSilent = isSilentMode || stops.isSilentRoute || (!hasAudio && isSilentMode);
        routeData.isMuted = isSilent; 
        routeData.isSilentRoute = isSilent;
        routeData.isCustom = Boolean(resolvedCustomSounds);
        routeData.isComm = false;
        routeData.isBuiltinOfficial = !isSilent && !routeData.isCustom && !stops.isSilentRoute;
        routeData.loadedFile = '';
        routeData.customSounds = isSilent ? null : resolvedCustomSounds;
        if (isSilent) {
            stops.forEach(s => { 
                s.audio = ""; 
                s.audio_file = "";
                s.snd = null;
            });
        }
        routeData.line = inputValues.idpk; 
        routeData.routeId = selectedIdpkRouteId; 
        routeData.linkospojCode = tripNumber || (inputValues.idpk + " (GTFS)"); 
        routeData.destination = destination; 
        routeData.stops = stops; 
        routeData.realStopIndex = 0; 
        routeData.previewStopIndex = 0; 
        drivePhase = 0; 
        
        let w = document.getElementById('idpk-direction-wrapper'); 
        if(w) w.style.display = 'none'; 
        
        window.initStatsTracking(); // START ZÁZNAMU
        window.switchToDriveScreen(); 
        window.sendDataToPanel(); 
    }).catch(e=>{ 
        isSystemLoading = false; 
        if(l) l.style.display = 'none'; 
    }); 
};

window.switchToLinkospojScreen = function() {
    currentHybridTemplate = null;
    if (routeData) routeData.customSounds = null;

    const mk = document.getElementById('main-keypad');
    if (mk) mk.style.display = 'none';
    const hp = document.getElementById('home-action-panel');
    if (hp) hp.style.display = 'flex';
    if (typeof window.updateActionPanelRoles === 'function') window.updateActionPanelRoles();
 
    appState = 'LINKOSPOJ'; 
    inputValues.linkospoj = ""; 
    
    stopPressed = false;
    ipcRenderer.send('broadcast-stop-state', false);
    window.updateStopVisuals();
    
    document.querySelectorAll('.login-view').forEach(v => { 
        v.style.display = 'none'; 
    }); 
    
    let d1 = document.getElementById('drive-ui-wrapper'); 
    if(d1) d1.style.display = 'none'; 
    
    let d2 = document.getElementById('drive-controls-area'); 
    if(d2) d2.style.display = 'none'; 
    
    let d3 = document.getElementById('linkospoj-wrapper'); 
    if(d3) d3.style.display = 'flex'; 
    
    let d4 = document.getElementById('idpk-db-wrapper'); 
    if(d4) d4.style.display = 'none'; 
    
    let d5 = document.getElementById('idpk-direction-wrapper'); 
    if(d5) d5.style.display = 'none'; 
    
     
    
    let key1 = document.getElementById('key-del'); 
    if(key1) key1.style.display = 'flex'; 
    
    let key2 = document.getElementById('key-funk'); 
    if(key2) key2.style.display = 'none'; 
    
    window.updateLinkospojDisplay(); 
    window.syncDom(); 
    window.sendDataToPanel();
};

window.switchToDriveScreen = function() {

    const mk = document.getElementById('main-keypad');
    if (mk) mk.style.display = 'grid';
    const hp = document.getElementById('home-action-panel');
    if (hp) hp.style.display = 'none';
 
    appState = 'DRIVE'; 
    stopSelectionBuffer = ""; 
    
    let d1 = document.getElementById('linkospoj-wrapper'); 
    if(d1) d1.style.display = 'none'; 
    
    let d2 = document.getElementById('idpk-db-wrapper'); 
    if(d2) d2.style.display = 'none'; 
    
    let d3 = document.getElementById('link-list'); 
    if(d3) d3.style.display = 'none'; 
    
    let d4 = document.getElementById('drive-ui-wrapper'); 
    if(d4) d4.style.display = 'flex'; 
    
    let d5 = document.getElementById('drive-controls-area'); 
    if(d5) d5.style.display = 'block'; 
    
    
    
    let key1 = document.getElementById('key-del'); 
    if(key1) key1.style.display = 'none';
    
    let key2 = document.getElementById('key-funk'); 
    if(key2) key2.style.display = 'flex';
    
    window.updateStopVisuals(); 
    window.updateDriveUI(); 
    window.ensureTimeLoopStarted();

    routeStartupWait = true;
    setTimeout(() => {
        routeStartupWait = false;
        if (appState === 'DRIVE') {
            if (isClassicAuto) {
                window.scheduleClassicAuto();
            }
        }
    }, 10000);
    window.syncDom();
};

window.smartButtonAction = function() { 
    window.playClick();
    if (isAnnouncementPlaying || window.isAtEndOfRoute()) return; 
    
    if (drivePhase === 0) { 
        // ZÁZNAM ZASTÁVKY DO STATISTIK
        if (routeData.stops[routeData.realStopIndex]) {
            window.trackStopAnnouncement(routeData.stops[routeData.realStopIndex].name, routeData.realStopIndex);
        }

        if (!routeData.isMuted) {
            window.announceStop(routeData.realStopIndex); 
        }
        if (routeData.realStopIndex + 1 >= routeData.stops.length) { 
            drivePhase = 1; 
            window.sendDataToPanel(true); 
            routeData.realStopIndex++; 
            window.updateDriveUI(); 
            if (window.isAtEndOfRoute()) {
                window.submitStats();
            }
        } else { 
            drivePhase = 1; 
            window.sendDataToPanel(true); 
        } 
    } else { 
        if (!routeData.isMuted) {
            window.announceNextStop(routeData.realStopIndex + 1); 
        }
        routeData.realStopIndex++; 
        routeData.previewStopIndex = routeData.realStopIndex; 
        drivePhase = 0; 
        if (stopPressed) { 
            stopPressed = false; 
            ipcRenderer.send('broadcast-stop-state', false); 
            window.updateStopVisuals(); 
        } 
        window.sendDataToPanel(false); 
    } 
    window.updateDriveUI(); 
    
    if (isClassicAuto) { 
        window.syncTimeWithCurrentStop(); 
    } 
};

// --- SYSTÉM ZVUKŮ A HLÁŠENÍ CHYB ---
window.announceStop = function(idx) { 
    if (routeData.isMuted || routeData.isSilentRoute) return;
    const stop = routeData.stops[idx]; 
    if(!stop) return; 
    
    window.trackStopAnnouncement(stop.name, idx);
    window.currentAnnouncingStopName = stop.name || "Neznámá zastávka";

    let sequence = ['zvuky/hlaseni/GONG.wav']; 
    if (stop.audio && String(stop.audio).trim().length > 0 && String(stop.audio).trim().toLowerCase() !== '.wav') { 
        let audioPath = stop.audio.startsWith('zvuky/') ? stop.audio : `zvuky/zastavky/${stop.audio}`;
        sequence.push(audioPath); 
    } else { 
        let dId = localStorage.getItem('discordId') || storedDiscordId || "Neznámý";
        let nick = localStorage.getItem('discordNick') || window._resolvedDiscordNick || "Neznámý";
        let errMsg = `U zastávky [${window.currentAnnouncingStopName}] chybí zápis zvuku v .txt souboru (nebo nebyl detekován)!`;
        debugLog("<span style='color:#e74c3c;'>[CHYBA LINKY " + routeData.line + "] " + errMsg + "</span>");
        
        if (isOfficialBuiltinRoute(routeData && routeData.line)) {
            fetchBlesk(`${API_BASE}/api/report_error`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    discord_id: dId, nick: nick, type: `CHYBA - LINKA ${routeData.line}`, message: errMsg,
                    is_builtin_official: true, is_custom: false, is_comm: false, loaded_file: (routeData && routeData.loadedFile) || ''
                })
            }, 3000).catch(()=>{});
        }
    } 
    
    const cs = (routeData && routeData.customSounds) || null;
    if (stop.type === 'z') {
        sequence.push((cs && cs.req) ? cs.req : 'zvuky/hlaseni/ZZ.wav'); 
    }
    if (idx === routeData.stops.length - 1) {
        sequence.push((cs && cs.terminus) ? cs.terminus : 'zvuky/hlaseni/KZ.wav'); 
    }
    window.playAudioSequence(sequence); 
};

window.announceNextStop = function(idx) { 
    if (routeData.isMuted || routeData.isSilentRoute) return;
    const stop = routeData.stops[idx]; 
    if(!stop) return; 
    
    window.currentAnnouncingStopName = stop.name || "Neznámá zastávka";

    const cs = (routeData && routeData.customSounds) || null;
    let sequence = ['zvuky/hlaseni/GONG.wav', (cs && cs.next) ? cs.next : 'zvuky/hlaseni/PZ.wav']; 
    if (stop.audio && String(stop.audio).trim().length > 0 && String(stop.audio).trim().toLowerCase() !== '.wav') { 
        let audioPath = stop.audio.startsWith('zvuky/') ? stop.audio : `zvuky/zastavky/${stop.audio}`;
        sequence.push(audioPath); 
    } else {
        let dId = localStorage.getItem('discordId') || storedDiscordId || "Neznámý";
        let nick = localStorage.getItem('discordNick') || window._resolvedDiscordNick || "Neznámý";
        let errMsg = `U zastávky [${window.currentAnnouncingStopName}] chybí zápis zvuku v .txt souboru (nebo nebyl detekován)!`;
        debugLog("<span style='color:#e74c3c;'>[CHYBA LINKY " + routeData.line + "] " + errMsg + "</span>");
        
        if (isOfficialBuiltinRoute(routeData && routeData.line)) {
            fetchBlesk(`${API_BASE}/api/report_error`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    discord_id: dId, nick: nick, type: `CHYBA - LINKA ${routeData.line}`, message: errMsg,
                    is_builtin_official: true, is_custom: false, is_comm: false, loaded_file: (routeData && routeData.loadedFile) || ''
                })
            }, 3000).catch(()=>{});
        }
    }
    if (stop.type === 'z') {
        sequence.push((cs && cs.req) ? cs.req : 'zvuky/hlaseni/ZZ.wav'); 
    }
    window.playAudioSequence(sequence); 
};

window.handleLeftButton = function() { 
    window.playClick();
    if (window.isAtEndOfRoute()) { 
        window.manualContinueTrip(); 
    } else if (!isAnnouncementPlaying && !routeData.isMuted && !routeData.isSilentRoute) { 
        if (drivePhase === 0) {
            window.announceStop(routeData.realStopIndex); 
        } else {
            window.announceNextStop(routeData.realStopIndex + 1); 
        }
    } 
};

window.handleTerminate = function() { 
    window.playClick();
    if (window.isAtEndOfRoute()) { 
        const next = routeData.nextTurnus; 
        if (!routeData.isMuted && next && next.includes("DALŠÍ LINKOSPOJ") && !next.includes("NEBYL")) { 
            window.endRide(); 
        } else { 
            window.endRide(); 
        } 
    } else { 
        window.endRide(); 
    } 
};

window.isAtEndOfRoute = function() { 
    return routeData.realStopIndex >= routeData.stops.length; 
};

window.parseRouteData = function(text) { 
    const lines = text.split('\n'); 
    routeData.stops = []; 
    routeData.nextTurnus = null; 
    routeData.customSounds = { next: '', req: '', terminus: '' };
    let reading = false; 
    
    for(let l of lines) { 
        l = l.trim(); 
        if(!l) continue; 
        
        if(l.startsWith('Linka:')) {
            routeData.line = l.replace('Linka:', '').trim(); 
        }
        else if(l.startsWith('Směr:')) {
            routeData.destination = l.replace('Směr:', '').trim(); 
        }
        else if(l.startsWith('Zvuk_Pristi_Zastavka:')) {
            routeData.customSounds.next = l.replace('Zvuk_Pristi_Zastavka:', '').replace(/"/g, '').trim();
        }
        else if(l.startsWith('Zvuk_Zastavka_Na_Znameni:')) {
            routeData.customSounds.req = l.replace('Zvuk_Zastavka_Na_Znameni:', '').replace(/"/g, '').trim();
        }
        else if(l.startsWith('Zvuk_Konecna_Zastavka:')) {
            routeData.customSounds.terminus = l.replace('Zvuk_Konecna_Zastavka:', '').replace(/"/g, '').trim();
        }
        else if(l.startsWith('Následující linkospoj')) { 
            routeData.nextTurnus = l.replace('Následující linkospoj', '').trim().replace(/"/g, ''); 
            continue; 
        } 
        else if(l.startsWith('Zastávky:') || l.startsWith('Zastávky')) {
            reading = true; 
        }
        else if(reading) { 
            let name = "", audio = "", zone = "1", type = "n", time = "";
            if (l.includes('=')) {
                const eqParts = l.split('=');
                const left = eqParts[0].trim();
                const right = eqParts.slice(1).join('=').trim();
                const rParts = right.split('|');
                audio = rParts[0].trim().replace(/"/g, '');
                name = left;
                rParts.forEach(p => {
                    const pt = p.trim();
                    if(pt.startsWith('Display:')) {
                        const d = pt.replace('Display:', '').trim();
                        if (d) name = d;
                    }
                    if(pt.startsWith('Tarifní zona:')) zone = pt.replace('Tarifní zona:', '').trim().replace(/^P/i, '');
                    if(pt.startsWith('Čas:')) time = pt.replace('Čas:', '').trim();
                    if(p.includes('ZZ') || p.includes('Další znaky: ZZ') || p.includes('KZ') || p.includes('Další znaky: KZ')) type = 'z';
                });
                if (!audio && name) audio = name;
                if (!name && audio) name = audio;
                if (name) {
                    routeData.stops.push({ audio, name, zone, type, time });
                }
            } else if(l.includes('|')) { 
                const parts = l.split('|'); 
                if(parts.length>0) { 
                    audio = parts[0].trim().replace(/"/g, '');
                    parts.forEach(p => { 
                        if(p.trim().startsWith('Display:')) name = p.replace('Display:', '').trim(); 
                        if(p.trim().startsWith('Tarifní zona:')) zone = p.replace('Tarifní zona:', '').trim().replace(/^P/i, ''); 
                        if(p.trim().startsWith('Čas:')) time = p.replace('Čas:', '').trim(); 
                        if(p.includes('ZZ') || p.includes('Další znaky: ZZ')) type = 'z'; 
                        if(p.includes('KZ') || p.includes('Další znaky: KZ')) type = 'z'; 
                    }); 
                    if (!name) name = audio;
                    if(name) {
                        routeData.stops.push({ audio, name, zone, type, time }); 
                    }
                } 
            } else { 
                let raw = l.trim(); 
                let prettyName = raw.replace(/_/g, ' '); 
                routeData.stops.push({ audio: raw, name: prettyName, zone: "1", type: "n", time: "" }); 
            } 
        } 
    } 
    if (!routeData.destination && routeData.stops.length > 0) {
        routeData.destination = routeData.stops[routeData.stops.length - 1].name;
    }
    routeData.realStopIndex = 0; 
    routeData.previewStopIndex = 0; 
    routeData.linkospojCode = inputValues.linkospoj; 
    drivePhase = 0; 
};

window.endRide = function() { 
    window.submitStats(); // Záznam statistik
    currentHybridTemplate = null;
    if (routeData) routeData.customSounds = null;
    stopPressed = false;
    ipcRenderer.send('broadcast-stop-state', false);
    window.updateStopVisuals();
    ipcRenderer.send('reset-panel'); 
    window.switchToLinkospojScreen(); 
};

window.updateDriveUI = function() { 
    const stops = routeData.stops; 
    const realIdx = routeData.realStopIndex; 
    const previewIdx = routeData.previewStopIndex; 
    
    let rawCode = routeData.linkospojCode || routeData.line || "";
    let lkCode = formatTripCodeForDisplay(rawCode);
    
    let headerCode = window.getEl('drive-header-code'); 
    if(headerCode) headerCode.textContent = lkCode; 
    
    let headerDest = window.getEl('drive-header-dest'); 
    if(headerDest) headerDest.textContent = "➔ " + routeData.destination; 
    
    const btnMain = window.getEl('btn-announce'); 
    const btnSub = window.getEl('smart-btn-sub'); 
    const btnMainTxt = window.getEl('smart-btn-main'); 
    const btnLeft = window.getEl('btn-repeat'); 
    const btnRight = window.getEl('btn-terminate'); 
    const btnManualContinue = window.getEl('btn-manual-continue'); 
    const btnRandomContinue = window.getEl('btn-random-continue-trigger');
    
    if (window.isAtEndOfRoute()) { 
        if(btnMain) btnMain.style.display = 'none'; 
        if(btnLeft) btnLeft.style.display = 'none';
        if(btnManualContinue) btnManualContinue.style.display = 'flex'; 
        if(btnRandomContinue) btnRandomContinue.style.display = 'flex';
        
        if(btnRight) { 
            btnRight.textContent = "UKONČIT"; 
            btnRight.style.backgroundColor = "#c0392b"; 
        }
        
        let rStop = window.getEl('drive-real-stop'); 
        if(rStop) rStop.textContent = "JÍZDA UKONČENA"; 
        
        let nStop = window.getEl('drive-next-stop'); 
        if(nStop) { nStop.textContent = ""; nStop.style.display = 'none'; }
        let nextLabel = window.getEl('drive-next-stop-label');
        if(nextLabel) nextLabel.style.display = 'none';
        let realLabel = window.getEl('drive-real-stop-label');
        if(realLabel) realLabel.style.display = 'none';
        let stopInd = window.getEl('drive-stop-indicator');
        if(stopInd) stopInd.style.display = 'none';
        let headerDest = window.getEl('drive-header-dest');
        if(headerDest) headerDest.style.display = 'none';
        let hdr = document.querySelector('.drive-header-box');
        if(hdr) hdr.style.marginBottom = '6px';
        
        let pvBox = window.getEl('drive-preview-box'); 
        if(pvBox) pvBox.style.display = 'none'; 
        let rBox = window.getEl('drive-real-stop-container');
        if(rBox) { rBox.style.marginTop = '18px'; rBox.style.marginBottom = '18px'; }
        
        if (isRandomContinue && (isClassicAuto || isTimeBasedAuto || isDelayAuto) && !window.autoContinueTimeout) {
            if(btnRandomContinue) btnRandomContinue.innerHTML = "NÁHODNÁ LINKA (Za 5s...)";
            window.autoContinueTimeout = setTimeout(() => { 
                window.autoContinueTimeout = null; 
                window.autoStartRandomTrip(); 
            }, 5000);
        } else { 
            if(btnRandomContinue) btnRandomContinue.innerHTML = "NÁHODNÁ LINKA (Z PC)"; 
        }
        if (typeof window.updateAudioStatusIndicator === 'function') window.updateAudioStatusIndicator();
        window.syncDom(); 
        return; 
    } 
    
    let nextLabel = window.getEl('drive-next-stop-label');
    if(nextLabel) nextLabel.style.display = 'block';
    let nStop = window.getEl('drive-next-stop'); 
    if(nStop) nStop.style.display = 'block';
    let realLabel = window.getEl('drive-real-stop-label');
    if(realLabel) realLabel.style.display = 'block';
    let hdr = document.querySelector('.drive-header-box');
    if(hdr) { hdr.style.display = 'flex'; hdr.style.marginBottom = '15px'; }
    if(headerDest) headerDest.style.display = 'block';
    
    if(btnMain) btnMain.style.display = 'flex'; 
    if(btnManualContinue) btnManualContinue.style.display = 'none'; 
    if(btnRandomContinue) btnRandomContinue.style.display = 'none';
    
    if(btnLeft) { 
        btnLeft.style.display = 'block'; 
        btnLeft.textContent = "VYHLÁSIT ZNOVU"; 
        btnLeft.style.backgroundColor = "#dbe4eb"; 
        btnLeft.style.color = "#333"; 
    }
    
    if (drivePhase === 0) { 
        if(btnMainTxt) btnMainTxt.textContent = "VYHLÁSIT ZASTÁVKU"; 
        if(btnSub) btnSub.textContent = stops[realIdx] ? "Aktuální: " + stops[realIdx].name : "KONEC"; 
        if(btnMain) btnMain.style.backgroundColor = "var(--idpk-yellow)"; 
    } else { 
        if(btnMainTxt) btnMainTxt.textContent = "VYHLÁSIT PŘÍŠTÍ"; 
        if(btnSub) btnSub.textContent = stops[realIdx+1] ? "Příští: " + stops[realIdx+1].name : "KONEC TRASY"; 
        if(btnMain) btnMain.style.backgroundColor = "#eebb00"; 
    } 
    
    let rStop = window.getEl('drive-real-stop'); 
    if (rStop) {
        if (stops[realIdx]) {
            let pIcon = (stops[realIdx].type === 'z' || stops[realIdx].isPhoneDemand) ? ' <span style="margin-left:5px; color:rgba(255,255,255,0.9); font-size:0.9em; position:relative; top:-1px;">&#10006;</span>' : '';
            rStop.innerHTML = (realIdx+1)+". "+stops[realIdx].name + pIcon;
        } else {
            rStop.innerHTML = "NAČÍTÁNÍ...";
        }
    }
    
    if (nStop) {
        if (stops[realIdx+1]) {
            let pIcon = (stops[realIdx+1].type === 'z' || stops[realIdx+1].isPhoneDemand) ? ' <span style="margin-left:5px; color:rgba(255,255,255,0.9); font-size:0.9em; position:relative; top:-1px;">&#10006;</span>' : '';
            nStop.innerHTML = "Příští: "+stops[realIdx+1].name + pIcon;
        } else {
            nStop.innerHTML = "Načítání...";
        }
    } 
    
    const box = window.getEl('drive-preview-box'); 
    const boxText = window.getEl('drive-preview-text'); 
    const isEditing = (stopSelectionBuffer.length > 0) || (previewIdx !== realIdx); 
    
    if (isEditing) { 
        if(box) box.style.display = 'block'; 
        let typed = stopSelectionBuffer.length > 0 ? stopSelectionBuffer : (previewIdx + 1); 
        let stopName = stops[previewIdx] ? stops[previewIdx].name : "NEPLATNÉ ČÍSLO"; 
        
        if(boxText) {
            boxText.innerHTML = `<span style="font-size:14px; color:var(--idpk-yellow); text-transform:uppercase;">VYBRÁNA ZASTÁVKA: ${typed}</span><br><span style="font-size:18px; color:white; font-weight:bold;">${stopName}</span><br><span style="font-size:11px; color:#aaa; margin-top:5px; display:block;">Potvrdit černou tečkou [●]</span>`; 
        }
    } else { 
        if(box) box.style.display = 'none'; 
    } 
    if (typeof window.updateAudioStatusIndicator === 'function') window.updateAudioStatusIndicator();
    window.syncDom();
};

window.handleKeyInput = function(key, code) {
    if (window.isModalOpen()) { 
        if (key === 'Escape') { 
            window.closeFunkMenu(); 
            window.closeSupporters(); 
            window.closeErrorModal(); 
            window.closeAnnouncement();
            let s = document.getElementById('settings-modal'); 
            if(s) s.style.display='none'; 
            let d = document.getElementById('debug-overlay'); 
            if(d) d.style.display='none'; 
            let f = document.getElementById('feedback-modal');
            if(f) f.style.display='none';
            window.syncDom(); 
        } 
        return; 
    }
    
    if (appState === 'LOGIN_DISCORD') { 
        if (key === 'Enter' || code === 'NumpadEnter') { 
            window.startDiscordAuth(); 
        } else if (key.length === 1 && !key.ctrlKey && !key.altKey) { 
            let inputEl = document.getElementById('login-identifier-input'); 
            if (inputEl && document.activeElement !== inputEl && !inputEl.disabled) { 
                inputEl.focus(); 
            } 
        } 
        return; 
    }

    if (appState === 'LOGIN_AUTO') { 
        if (key === 'Enter' || code === 'NumpadEnter') { 
            window.finalizeLogin(); 
        } 
        return; 
    }

    if (key === 'F5') {
        debugLog("Vynucený restart grafiky druhého monitoru (F5).");
        ipcRenderer.send('reload-panel-window');
        setTimeout(() => {
            ipcRenderer.send('open-panel-window');
            ipcRenderer.send('panel-idle');
        }, 500);
        return;
    }
    
    if (key.toLowerCase() === 's' && appState === 'DRIVE') { 
        window.triggerStopAction(); 
        return; 
    }
    
    if (['0','1','2','3','4','5','6','7','8','9'].includes(key) || (code && code.startsWith('Numpad') && code.length === 7)) { 
        let num = key; 
        if (code && code.startsWith('Numpad')) {
            num = code.slice(-1); 
        }
        window.pressKey(num); 
    }
    else if (key === 'Enter' || code === 'NumpadEnter') { window.handleEnterOrStop(); }
    else if (key === 'Backspace' || key === 'Delete') { window.deleteChar(); }
    else if (key === 'ArrowUp') { window.moveArrow('up'); }
    else if (key === 'ArrowDown') { window.moveArrow('down'); }
    else if (key === '*' || code === 'NumpadMultiply') { window.confirmSelection(); }
    else if (key === ' ') { if (appState === 'DRIVE') window.smartButtonAction(); }
    else if (key.toLowerCase() === 'r') { if (appState === 'DRIVE') window.handleLeftButton(); }
    else if (key === 'Escape') { 
        if (appState === 'DRIVE') { 
            if(confirm("Ukončit jízdu?")) window.handleTerminate(); 
        } else if (appState !== 'LOCKED' && !appState.startsWith('LOGIN')) { 
            window.softReset(); 
        } 
    }
}

document.addEventListener('keydown', (e) => { 
    if (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT') {
        if (e.key === 'Escape') {
            window.handleKeyInput(e.key, e.code);
        }
        return; 
    }

    if (e.key === ' ' && !window.isModalOpen()) {
        e.preventDefault(); 
    }
    if (e.key === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault(); 
    }
    window.handleKeyInput(e.key, e.code); 
});

window.pressKey = function(key) { 
    window.playClick(); 
    if(appState === 'LOGIN_PIN_SETUP' || appState === 'LOGIN_PIN_ENTER') { 
        window.submitPinNumber(key); 
    } else if(appState === 'LINKOSPOJ') { 
        inputValues.linkospoj += key; 
        // Sync search input
        const searchEl = document.getElementById('search-linkospoj-input');
        if (searchEl) { searchEl.value = inputValues.linkospoj; }
        window.updateLinkospojDisplay(); 
        window.renderSmartLinkList(inputValues.linkospoj);
        window.updateFilter(); 
        window.updateLinkospojUI(); 
    } else if(appState === 'IDPK_LINE') { 
        if (key === 'Backspace' || key === 'DEL') { 
            inputValues.idpk = inputValues.idpk.slice(0, -1); 
        } else if (key.length === 1 && /[0-9a-zA-Z]/.test(key)) { 
            inputValues.idpk += key; 
        } 
        selectedIdpkRouteId = ""; 
        let disp = document.getElementById('search-idpk-input'); 
        if(disp) disp.value = inputValues.idpk; 
        window.renderSmartLinkList(inputValues.idpk, 'IDPK');
    } else if (appState === 'DRIVE') {
        if (stopSelectionBuffer.length < 3) {
            stopSelectionBuffer += key; 
        }
        const num = parseInt(stopSelectionBuffer); 
        if (!isNaN(num) && num > 0 && num <= routeData.stops.length) {
            routeData.previewStopIndex = num - 1; 
        }
        window.updateDriveUI(); 
    } 
};

window.deleteChar = function() {
    window.playClick();
    if(appState === 'LINKOSPOJ') {
        inputValues.linkospoj = inputValues.linkospoj.slice(0, -1);
        const searchEl = document.getElementById('search-linkospoj-input');
        if (searchEl) { searchEl.value = inputValues.linkospoj; }
        window.updateLinkospojDisplay();
        window.renderSmartLinkList(inputValues.linkospoj);
        window.updateFilter();
        window.updateLinkospojUI();
    } else if(appState === 'IDPK_LINE') {
        inputValues.idpk = inputValues.idpk.slice(0, -1);
        selectedIdpkRouteId = "";
        const disp = document.getElementById('search-idpk-input');
        if(disp) disp.value = inputValues.idpk;
        window.renderSmartLinkList(inputValues.idpk, 'IDPK');
    }
};

window.moveArrow = function(dir) { 
    window.playClick(); 
    if (appState === 'LINKOSPOJ' || appState === 'IDPK_LINE') { 
        if (dir === 'down') { 
            if (linkospojFocus === 'input') { 
                linkospojFocus = 'list'; 
                window.updateLinkospojUI(); 
            } else if (isListOpen) { 
                selectedListIndex++; 
                window.renderLinkList(); 
            } 
        } else { 
            if (linkospojFocus === 'list' && selectedListIndex > 0) { 
                selectedListIndex--; 
                window.renderLinkList(); 
            } else { 
                linkospojFocus = 'input'; 
                window.updateLinkospojUI(); 
            } 
        } 
    } else if (appState === 'DRIVE') { 
        stopSelectionBuffer = ""; 
        if (dir === 'down') { 
            if (routeData.previewStopIndex < routeData.stops.length - 1) {
                routeData.previewStopIndex++; 
            }
        } else { 
            if (routeData.previewStopIndex > 0) {
                routeData.previewStopIndex--; 
            }
        } 
        window.updateDriveUI(); 
    } 
};

window.confirmSelection = function() { 
    window.playClick(); 
    if (appState === 'LINKOSPOJ') { 
        if (linkospojFocus === 'list') { 
            if (isListOpen && selectedListIndex >= 0 && filteredFiles[selectedListIndex]) { 
                inputValues.linkospoj = filteredFiles[selectedListIndex]; 
                linkospojFocus = 'input'; 
                isListOpen = false; 
                window.updateLinkospojDisplay(); 
                window.updateLinkospojUI(); 
            } else { 
                window.toggleListMouse(); 
            } 
        } 
    } else if (appState === 'IDPK_LINE') { 
        if (linkospojFocus === 'list') { 
            if (isListOpen && selectedListIndex >= 0 && filteredFiles[selectedListIndex]) { 
                const parts = filteredFiles[selectedListIndex].split('|'); 
                inputValues.idpk = parts[0].trim(); 
                selectedIdpkRouteId = parts[2] ? parts[2].trim() : ""; 
                window.selectedIdpkRouteName = parts[1] ? parts[1].trim() : "";
                let disp = document.getElementById('display-idpk'); 
                if(disp) disp.textContent = inputValues.idpk; 
                linkospojFocus = 'input'; 
                isListOpen = false; 
                window.updateLinkospojUI(); 
                window.submitAction(); 
            } else { 
                window.toggleListMouse(); 
            } 
        } 
    } else if (appState === 'DRIVE') { 
        if (window.isAtEndOfRoute()) return; 
        
        if (routeData.previewStopIndex !== routeData.realStopIndex) { 
            if (isDelayAuto) { 
                isDelayAuto = false; 
                window.updateBtnState('btn-delay-auto', false); 
                lockedAutoDelayMins = null; 
                lockedAutoStartTimeMins = null; 
                window.updateAHIndicator(); 
            } 
        } 
        
        routeData.realStopIndex = routeData.previewStopIndex; 
        stopSelectionBuffer = ""; 
        drivePhase = 0; 
        
        if (isClassicAuto) {
            window.syncTimeWithCurrentStop(); 
        }
        
        window.sendDataToPanel(); 
        window.updateDriveUI(); 
    } 
};

window.handleEnterOrStop = function() { 
    window.playClick(); 
    if (appState === 'DRIVE') {
        window.triggerStopAction(); 
    } else if (appState === 'LOGIN_DISCORD') { 
        return; 
    } else {
        window.submitAction(); 
    }
};

window.triggerStopAction = function() { 
    window.playClick(); 
    if (drivePhase === 1 || isStopCooldown) return; 
    isStopCooldown = true; 
    
    setTimeout(() => { 
        isStopCooldown = false; 
    }, 5000); 
    
    window.playStopSound(); 
    
    if (!stopPressed) { 
        stopPressed = true; 
        ipcRenderer.send('broadcast-stop-state', true); 
        window.updateStopVisuals(); 
        
        window.sendDataToPanel(false); 
        if (window.stopFlashInterval) clearInterval(window.stopFlashInterval);
        window.stopFlashState = false;
        window.stopFlashInterval = setInterval(() => {
            if (!stopPressed || drivePhase === 1) {
                clearInterval(window.stopFlashInterval);
                window.stopFlashInterval = null;
                return;
            }
            window.stopFlashState = !window.stopFlashState;
            window.sendDataToPanel(window.stopFlashState);
        }, 5000);

        const btn = document.getElementById('key-ent'); 
        if(btn) { 
            btn.classList.add('blink-trigger'); 
            setTimeout(() => {
                btn.classList.remove('blink-trigger')
            }, 1000); 
        } 
    } 
};

window.manualResetStop = function() { 
    window.playClick(); 
    stopPressed = false; 
    ipcRenderer.send('broadcast-stop-state', false); 
    window.updateStopVisuals(); 
    window.sendDataToPanel(false); 
    window.toggleSettings(); 
};

window.updateStopVisuals = function() { 
    const btn = document.getElementById('key-ent'); 
    const ind = document.getElementById('drive-stop-indicator'); 
    if (appState === 'DRIVE') { 
        if(btn){
            btn.textContent = "STOP"; 
            btn.className = "btn btn-stop";
        } 
        if(ind) {
            ind.style.display = stopPressed ? 'block' : 'none'; 
        }
    } else { 
        if(btn){
            btn.textContent = "ENT"; 
            btn.className = "btn btn-confirm";
        } 
        if(ind) {
            ind.style.display = 'none'; 
        }
    } 
    window.syncDom(); 
};

window.playStopSound = function() { 
    if (routeData.isMuted || routeData.isSilentRoute || window.isSilentDatabaseActive) return;
    if (isPlayingQueue || audioQueue.length > 0) {
        pendingStopSound = true; 
    } else {
        audioQueue.push({ file: 'zvuky/hlaseni/ZASTAVIME.wav' });
        isAnnouncementPlaying = true;
        if (typeof window.updateAudioStatusIndicator === 'function') window.updateAudioStatusIndicator();
        window.processAudioQueue();
    }
};

window.playAudioSequence = function(fileList) { 
    if (routeData.isMuted || routeData.isSilentRoute || window.isSilentDatabaseActive) return; 
    lastPlayedSequence = [...fileList]; 
    fileList.forEach(f => { 
        audioQueue.push({ file: f }); 
    }); 
    isAnnouncementPlaying = true; 
    if (typeof window.updateAudioStatusIndicator === 'function') window.updateAudioStatusIndicator();
    window.processAudioQueue(); 
};

window.processAudioQueue = function() { 
    if (isPlayingQueue) return; 
    
    if (audioQueue.length === 0) { 
        if (pendingStopSound) { 
            pendingStopSound = false; 
            isPlayingQueue = true;
            isAnnouncementPlaying = true;
            if (typeof window.updateAudioStatusIndicator === 'function') window.updateAudioStatusIndicator();
            window.playDirectAudio('zvuky/hlaseni/ZASTAVIME.wav', true); 
            return; 
        } 
        setTimeout(() => { 
            isAnnouncementPlaying = false; 
            autoAnnounceCooldown = false; 
            if (typeof window.updateAudioStatusIndicator === 'function') window.updateAudioStatusIndicator();
            if (isClassicAuto && appState === 'DRIVE' && !routeStartupWait) {
                window.scheduleClassicAuto(); 
            }
        }, 1000); 
        return; 
    } 
    
    isPlayingQueue = true; 
    const item = audioQueue.shift(); 
    window.playDirectAudio(item.file, true); 
};

const OFFICIAL_BUILTIN_LINES = new Set([
    '336', '424', '464', '621', '651', '711', '722', '723', '731', '734', '735',
    '736', '737', '738', '739', '749', '750', '752', '753', '754',
    '755', '757', '759', '760', '769', '911'
]);

function isOfficialBuiltinRoute(lineName) {
    if (!lineName) return false;
    const l = String(lineName).trim().toLowerCase();

    // 1. Kontrola atributů routeData (pokud je aktivní)
    if (typeof routeData !== 'undefined' && routeData) {
        if (routeData.isBuiltinOfficial === false || routeData.isCustom || routeData.isComm || routeData.isFictional || 
            routeData.source === 'gtfs' || routeData.source === 'ai' || routeData.source === 'manual' || 
            routeData.source === 'comm' || routeData.isSilentRoute) {
            return false;
        }
        const rdLine = String(routeData.line || '').toLowerCase();
        if (rdLine.includes('_custom') || rdLine.includes('comm_') || rdLine.includes('user_') || 
            rdLine.includes('fiktiv') || rdLine.includes('komunit')) {
            return false;
        }
        if (routeData.loadedFile && typeof isCustomOrComm === 'function' && isCustomOrComm(routeData.loadedFile)) {
            return false;
        }
    }

    // 2. Kontrola názvu linky
    if (l.includes('_custom') || l.includes('comm_') || l.includes('fiktiv') || 
        l.includes('ai_') || l.includes('komunit') || l.includes('user_') || 
        l.startsWith('c') || l.startsWith('f')) {
        return false;
    }

    // 3. Pouze oficiální linky z pevného katalogu vestavěných linek hry
    const cleanNum = l.replace(/[^a-z0-9]/g, '');
    if (!OFFICIAL_BUILTIN_LINES.has(cleanNum)) {
        return false;
    }

    return true;
}

function isSystemUiAudio(relativePath) {
    const low = String(relativePath || '').replace(/\\/g, '/').toLowerCase().trim();
    if (!low) return false;
    const cs = (typeof routeData !== 'undefined' && routeData && routeData.customSounds) || null;
    if (cs) {
        const customVals = [cs.next, cs.req, cs.terminus].map(x => String(x || '').toLowerCase().trim()).filter(Boolean);
        if (customVals.some(cv => low === cv || low.endsWith('/' + cv))) {
            return false;
        }
    }
    return low.startsWith('zvuky/hlaseni/') || low.endsWith('/click.wav') || low === 'click.wav' || low.endsWith('/zastavime.wav') || low.endsWith('/gong.wav');
}

const _OV_AUDIO_EXT_RE = /\.(wav|mp3|ogg|oga|m4a|flac|aac|opus|webm)$/i;
const _OV_AUDIO_EXTS = ['.wav', '.mp3', '.ogg', '.oga', '.m4a', '.aac', '.flac', '.opus', '.webm'];

function resolveAudioFilePath(relPath) {
    if (!relPath) return '';
    let cleanRel = String(relPath).replace(/"/g, '').trim();
    if (/^file:\/\//i.test(cleanRel)) {
        const rawUnescaped = cleanRel.replace(/^file:\/\/\/([a-zA-Z]:)/, '$1').replace(/^file:\/\//i, '');
        try {
            if (rawUnescaped && fs.existsSync(rawUnescaped)) return rawUnescaped;
        } catch (_) { }
        try {
            const fp = fileURLToPath(cleanRel);
            if (fp && fs.existsSync(fp)) return fp;
            cleanRel = fp || rawUnescaped;
        } catch (_) {
            cleanRel = rawUnescaped;
        }
    } else if (/%[0-9a-f]{2}/i.test(cleanRel)) {
        try { cleanRel = decodeURIComponent(cleanRel); } catch (_) { }
    }
    cleanRel = cleanRel.replace(/\\/g, '/').trim();
    if (cleanRel.includes('=')) {
        cleanRel = cleanRel.split('=')[0].trim();
    }
    if (!cleanRel) return '';
    try {
        if (path.isAbsolute(cleanRel) && fs.existsSync(cleanRel)) return cleanRel;
    } catch (_) { }

    const baseName = path.basename(cleanRel);
    const baseWithoutExt = baseName.replace(/\.[^.]+$/, '');
    const candidateNames = [baseName];
    // Automatická záchrana pro případ zdvojené přípony (např. .m4a.wav -> .m4a nebo .mp3.wav -> .mp3)
    const strippedDoubleExt = baseName.replace(/\.(mp3|m4a|ogg|oga|flac|aac|opus|webm)\.wav$/i, '.$1');
    if (strippedDoubleExt !== baseName) {
        candidateNames.push(strippedDoubleExt);
    }
    if (!_OV_AUDIO_EXT_RE.test(baseName)) {
        _OV_AUDIO_EXTS.forEach(ext => candidateNames.push(baseName + ext));
    }
    _OV_AUDIO_EXTS.forEach(ext => {
        const c = baseWithoutExt + ext;
        if (!candidateNames.includes(c)) candidateNames.push(c);
    });
    if (_OV_AUDIO_EXT_RE.test(baseWithoutExt)) {
        candidateNames.push(baseWithoutExt);
    }

    const uData = (typeof PATH_USERDATA !== 'undefined' && PATH_USERDATA) ? PATH_USERDATA : (window.PATH_USERDATA || path.join(process.env.APPDATA || os.homedir(), 'idpk-palubni-pocitac', 'userdata'));
    const uPath = (typeof userDataPath !== 'undefined' && userDataPath) ? userDataPath : (window.userDataPath || path.join(process.env.APPDATA || os.homedir(), 'idpk-palubni-pocitac'));

    const exeDir = (() => { try { return path.dirname(process.execPath); } catch (_) { return ''; } })();
    const resDir = (() => { try { return process.resourcesPath || ''; } catch (_) { return ''; } })();
    const searchRoots = [uData, uPath, getBasePath(), exeDir, resDir].filter(Boolean);

    let emptyFallback = null;
    const acceptFile = (p) => {
        try {
            if (!p || !fs.existsSync(p)) return null;
            const st = fs.statSync(p);
            if (!st.isFile()) return null;
            if (st.size > 0) return p;
            if (!emptyFallback) emptyFallback = p;
        } catch (_) {}
        return null;
    };

    // Pokud cesta obsahuje podsložku (např. zvuky/hlaseni/ZASTAVIME.wav), hledat nejprve přesnou relativní cestu
    if (cleanRel.includes('/') && !path.isAbsolute(cleanRel)) {
        const relDir = cleanRel.slice(0, cleanRel.lastIndexOf('/'));
        const relVariants = candidateNames.map(name => path.join(relDir, name));
        for (const root of searchRoots) {
            for (const relVar of relVariants) {
                const hit = acceptFile(path.join(root, relVar));
                if (hit) return hit;
            }
        }
        // Systémová hlášení (zvuky/hlaseni/PZ.wav, ZZ.wav, KZ.wav, GONG.wav...) se nikdy nesmí přepsat uživatelskými soubory ze složek sounds/ nebo zvuky/zastavky/
        if (cleanRel.toLowerCase().startsWith('zvuky/hlaseni/')) {
            try {
                const versionsRoot = path.join(uPath, 'versions');
                if (fs.existsSync(versionsRoot)) {
                    for (const v of fs.readdirSync(versionsRoot)) {
                        for (const sub of [path.join(versionsRoot, v, 'zvuky', 'hlaseni'), path.join(versionsRoot, v, 'resources', 'zvuky', 'hlaseni')]) {
                            for (const cand of candidateNames) {
                                const hit = acceptFile(path.join(sub, cand));
                                if (hit) return hit;
                            }
                        }
                    }
                }
            } catch (_) {}
            return emptyFallback || path.join(getBasePath(), cleanRel);
        }
    }

    const versionAudioDirs = [];
    try {
        const versionsRoot = path.join(uPath, 'versions');
        if (fs.existsSync(versionsRoot)) {
            const vList = fs.readdirSync(versionsRoot)
                .map(v => {
                    const full = path.join(versionsRoot, v);
                    try { return { full, mtime: fs.statSync(full).mtimeMs || 0 }; } catch (_) { return null; }
                })
                .filter(Boolean)
                .sort((a, b) => b.mtime - a.mtime);
            for (const { full: vDir } of vList) {
                versionAudioDirs.push(
                    path.join(vDir, 'zvuky', 'zastavky'),
                    path.join(vDir, 'resources', 'zvuky', 'zastavky'),
                    path.join(vDir, 'zvuky', 'hlaseni'),
                    path.join(vDir, 'zvuky'),
                    path.join(vDir, 'sounds')
                );
            }
        }
    } catch (_) { }

    const candidateFolders = [
        path.join(uData, 'zvuky', 'zastavky'),
        path.join(uData, 'zvuky', 'hlaseni'),
        path.join(uData, 'zvuky'),
        path.join(uData, 'sounds'),
        uData,
        path.join(uPath, 'zvuky', 'zastavky'),
        path.join(uPath, 'zvuky', 'hlaseni'),
        path.join(uPath, 'zvuky'),
        path.join(uPath, 'sounds'),
        uPath,
        path.join(getBasePath(), 'zvuky', 'zastavky'),
        path.join(getBasePath(), 'zvuky', 'hlaseni'),
        path.join(getBasePath(), 'zvuky'),
        getBasePath(),
        exeDir ? path.join(exeDir, 'zvuky', 'zastavky') : '',
        exeDir ? path.join(exeDir, 'zvuky') : '',
        resDir ? path.join(resDir, 'zvuky', 'zastavky') : '',
        resDir ? path.join(resDir, 'zvuky') : '',
        ...versionAudioDirs
    ].filter((d, i, arr) => d && arr.indexOf(d) === i);

    for (const folder of candidateFolders) {
        for (const name of candidateNames) {
            const p = acceptFile(path.join(folder, name));
            if (p) return p;
        }
    }

    // Fallback pro rozdíly ve velikosti písmen / NFC vs NFD diakritice v názvech uživatelských souborů
    const candLowers = new Set(candidateNames.map(n => n.normalize('NFC').toLowerCase()));
    for (const folder of candidateFolders) {
        try {
            if (!fs.existsSync(folder)) continue;
            const entries = fs.readdirSync(folder);
            const hit = entries.find(e => candLowers.has(e.normalize('NFC').toLowerCase()));
            if (hit) {
                const p = acceptFile(path.join(folder, hit));
                if (p) return p;
            }
        } catch (_) {}
    }

    return emptyFallback || path.join(getBasePath(), cleanRel);
}

function inspectAudioFileHeader(filePath) {
    try {
        if (!filePath || !fs.existsSync(filePath)) return { exists: false, size: 0, format: 'chybí' };
        const st = fs.statSync(filePath);
        if (!st.isFile()) return { exists: false, size: 0, format: 'není soubor' };
        if (st.size === 0) return { exists: true, size: 0, format: 'prázdný soubor 0 B' };
        const fd = fs.openSync(filePath, 'r');
        const buf = Buffer.alloc(Math.min(16, st.size));
        const n = fs.readSync(fd, buf, 0, buf.length, 0);
        fs.closeSync(fd);
        const h = buf.subarray(0, n);
        const ascii = h.toString('utf8');
        let format = 'neznámá data';
        if (ascii.startsWith('ID3') || (n >= 2 && h[0] === 0xFF && (h[1] & 0xE0) === 0xE0)) format = 'MP3';
        else if (ascii.startsWith('RIFF') && h.subarray(8, 12).toString('ascii') === 'WAVE') format = 'WAV';
        else if (ascii.startsWith('OggS')) format = 'OGG';
        else if (ascii.startsWith('fLaC')) format = 'FLAC';
        else if (n >= 8 && h.subarray(4, 8).toString('ascii') === 'ftyp') format = 'MP4/M4A';
        else if (n >= 4 && h[0] === 0x30 && h[1] === 0x26 && h[2] === 0xB2 && h[3] === 0x75) format = 'WMA/ASF (nepodporováno)';
        else if (n >= 4 && h[0] === 0x1A && h[1] === 0x45 && h[2] === 0xDF && h[3] === 0xA3) format = 'WebM/Matroska';
        else if (/^\s*</i.test(ascii)) format = 'HTML/XML text místo audia';
        return { exists: true, size: st.size, format };
    } catch (_) {
        return { exists: Boolean(filePath && fs.existsSync(filePath)), size: -1, format: 'nelze přečíst' };
    }
}

// --- OPRAVENÁ DETEKCE CHYBEJÍCÍCH ZVUKŮ S ODESLÁNÍM DO DISCORDU ---
window.playDirectAudio = function(relativePath, fromQueue = false) { 
    if (routeData.isMuted || routeData.isSilentRoute || window.isSilentDatabaseActive) {
        if (fromQueue) {
            isPlayingQueue = false;
            window.processAudioQueue();
        }
        return;
    }
    const resolvedPath = resolveAudioFilePath(relativePath);
    const fileExistsOnDisk = Boolean(resolvedPath && fs.existsSync(resolvedPath));
    let absolutePath = '';
    try {
        absolutePath = pathToFileURL(resolvedPath).href;
    } catch (_) {
        absolutePath = "file:///" + resolvedPath.replace(/\\/g, '/');
    }
    let settled = false;
    let activeBlobUrl = null;
    let triedBlobFallback = false;
    const revokeActiveBlob = () => {
        if (activeBlobUrl) {
            try { URL.revokeObjectURL(activeBlobUrl); } catch (_) {}
            activeBlobUrl = null;
        }
    };
    const finishItem = () => {
        if (settled) return;
        settled = true;
        revokeActiveBlob();
        if (typeof window.updateAudioStatusIndicator === 'function') window.updateAudioStatusIndicator();
        if (fromQueue) {
            isPlayingQueue = false;
            window.processAudioQueue();
        }
    };

    try {
        audioPlayer.onended = null;
        audioPlayer.onerror = null;
        audioPlayer.pause();
        audioPlayer.currentTime = 0;
    } catch (_) {}
    
    const reportDirectAudioError = (isCodecError, mediaErrCode = 0) => {
        if (settled) return;
        let dId = localStorage.getItem('discordId') || storedDiscordId || "Neznámý";
        let nick = localStorage.getItem('discordNick') || window._resolvedDiscordNick || "Neznámý";
        const isSys = isSystemUiAudio(relativePath);
        const fileName = String(relativePath || '').split('/').pop();
        let stopName = window.currentAnnouncingStopName || "Neznámá zastávka";
        const codecFail = Boolean(isCodecError || fileExistsOnDisk);
        const info = fileExistsOnDisk ? inspectAudioFileHeader(resolvedPath) : null;
        const diag = info
            ? ` [${info.size >= 0 ? info.size + ' B' : '?'}, hlavička: ${info.format}${mediaErrCode ? ', kód ' + mediaErrCode : ''}]`
            : '';
        let errMsg = isSys
            ? (codecFail
                ? `Nelze přehrát systémový zvuk (${relativePath}): chybný formát/kodek${diag}`
                : `Chybí fyzický systémový zvukový soubor: ${relativePath}`)
            : (codecFail
                ? `Zvukový soubor [${fileName}] pro zastávku [${stopName}] na disku existuje, ale nelze přehrát (poškozený soubor nebo nepodporovaný formát např. WMA).${diag}`
                : `U zastávky [${stopName}] chybí fyzický zvukový soubor ve složce zvuky/zastavky: ${fileName}`);

        debugLog("<span style='color:#e74c3c;'>[CHYBA LINKY " + routeData.line + "] " + errMsg + "</span>");

        if (isSys || isOfficialBuiltinRoute(routeData && routeData.line)) {
            fetchBlesk(`${API_BASE}/api/report_error`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    discord_id: dId,
                    nick: nick,
                    type: isSys ? 'SYSTÉMOVÝ ZVUK' : `CHYBA - LINKA ${routeData.line}`,
                    message: errMsg,
                    is_system_sound: isSys,
                    is_builtin_official: !isSys,
                    is_custom: Boolean(routeData && routeData.isCustom),
                    is_comm: Boolean(routeData && routeData.isComm),
                    loaded_file: (routeData && routeData.loadedFile) || ''
                })
            }, 3000).catch(()=>{});
        }
        finishItem();
    };

    if (!fileExistsOnDisk) {
        reportDirectAudioError(false);
        return;
    }

    let phaseToken = {};
    const handleFailure = (code, expectedToken) => {
        if (settled || expectedToken !== phaseToken) return;
        if (!triedBlobFallback) {
            triedBlobFallback = true;
            const blobToken = {};
            phaseToken = blobToken;
            try {
                const st = fs.statSync(resolvedPath);
                if (st.isFile() && st.size > 0 && st.size < 25 * 1024 * 1024) {
                    const buf = fs.readFileSync(resolvedPath);
                    activeBlobUrl = URL.createObjectURL(new Blob([buf]));
                    audioPlayer.onended = () => { if (phaseToken === blobToken) finishItem(); };
                    audioPlayer.onerror = () => { if (phaseToken === blobToken) reportDirectAudioError(true, (audioPlayer.error && audioPlayer.error.code) || code || 0); };
                    audioPlayer.src = activeBlobUrl;
                    try { audioPlayer.load(); } catch (_) {}
                    audioPlayer.play().catch((err) => {
                        if (err && err.name === 'AbortError') return;
                        setTimeout(() => {
                            if (!settled && phaseToken === blobToken) {
                                reportDirectAudioError(true, (audioPlayer.error && audioPlayer.error.code) || code || 0);
                            }
                        }, 60);
                    });
                    return;
                }
            } catch (_) {}
        }
        reportDirectAudioError(true, code || (audioPlayer.error && audioPlayer.error.code) || 0);
    };

    const fileToken = phaseToken;
    audioPlayer.onended = () => { if (phaseToken === fileToken) finishItem(); }; 
    audioPlayer.onerror = () => handleFailure(audioPlayer.error && audioPlayer.error.code, fileToken);
    audioPlayer.src = absolutePath; 
    try { audioPlayer.load(); } catch (_) {}

    audioPlayer.play().catch((err) => {
        if (err && err.name === 'AbortError') return;
        setTimeout(() => handleFailure(audioPlayer.error && audioPlayer.error.code, fileToken), 60);
    }); 
};

window.updateAudioStatusIndicator = function() {
    const btnMain = document.getElementById('btn-announce');
    if (btnMain) {
        const isLocked = Boolean(isAnnouncementPlaying && appState === 'DRIVE' && !window.isAtEndOfRoute());
        btnMain.classList.toggle('announce-cooldown', isLocked);
        if (isLocked) btnMain.setAttribute('aria-disabled', 'true');
        else btnMain.removeAttribute('aria-disabled');
    }

    const el = document.getElementById('audio-status-indicator');
    if (!el) return;

    if (appState !== 'DRIVE' || window.isAtEndOfRoute()) {
        el.style.display = 'none';
        return;
    }

    el.style.display = 'flex';
    el.style.alignItems = 'center';
    el.style.justifyContent = 'center';

    if (isAnnouncementPlaying) {
        // 1. Zvuk právě hraje: zelený kruh + bílý repráček s vlnami + záře
        el.style.background = '#15803d';
        el.style.borderColor = '#4ade80';
        el.style.boxShadow = '0 0 14px rgba(74, 222, 128, 0.9)';
        el.innerHTML = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" style="display:block;margin:auto;"><polygon points="10 4.5 5.5 8.5 2 8.5 2 15.5 5.5 15.5 10 19.5 10 4.5" fill="#ffffff" stroke="#ffffff" stroke-width="0.8" stroke-linejoin="round"/><path d="M14.5 8a5.5 5.5 0 0 1 0 8" stroke="#ffffff" stroke-width="2.3" stroke-linecap="round"/><path d="M18.2 5a10 10 0 0 1 0 14" stroke="#ffffff" stroke-width="2.3" stroke-linecap="round"/></svg>';
        el.title = 'Hraje hlášení';
        return;
    }

    const stops = routeData.stops || [];
    const isRouteEntirelySilent = stops.length > 0 && stops.every(s => !s.audio || String(s.audio).trim() === '' || String(s.audio).trim().toLowerCase() === '.wav');

    if (isRouteEntirelySilent || routeData.isMuted || routeData.isSilentRoute) {
        // 4. Linka bez zvuku naschvál: oranžový kruh + bílý přeškrtnutý repráček
        el.style.background = '#b45309';
        el.style.borderColor = '#f59e0b';
        el.style.boxShadow = '0 0 12px rgba(245, 158, 11, 0.85)';
        el.innerHTML = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" style="display:block;margin:auto;"><polygon points="11 4.5 6 8.5 2.5 8.5 2.5 15.5 6 15.5 11 19.5 11 4.5" fill="#ffffff" stroke="#ffffff" stroke-width="0.8" stroke-linejoin="round"/><line x1="21" y1="3" x2="3" y2="21" stroke="rgba(0,0,0,0.5)" stroke-width="4.5" stroke-linecap="round"/><line x1="21" y1="3" x2="3" y2="21" stroke="#ffffff" stroke-width="2.5" stroke-linecap="round"/></svg>';
        el.title = 'Linka bez zvuku';
        return;
    }

    const targetIdx = (drivePhase === 0) ? routeData.realStopIndex : (routeData.realStopIndex + 1);
    const targetStop = stops[targetIdx] || null;

    let hasAudio = false;
    if (targetStop) {
        const audioVal = targetStop.audio || targetStop.audio_file || (targetStop.snd && targetStop.snd.name);
        if (audioVal && String(audioVal).trim().length > 0 && String(audioVal).trim().toLowerCase() !== '.wav') {
            const rel = String(audioVal).startsWith('zvuky/') ? String(audioVal) : `zvuky/zastavky/${audioVal}`;
            try {
                const resolved = resolveAudioFilePath(rel);
                if (resolved && fs.existsSync(resolved)) {
                    hasAudio = true;
                }
            } catch(e) {}
        }
    }

    if (hasAudio) {
        // 2. Zvuk je připraven (OK): modrý kruh + čistý bílý repráček s vlnou
        el.style.background = '#0284c7';
        el.style.borderColor = '#38bdf8';
        el.style.boxShadow = '0 0 12px rgba(56, 189, 248, 0.85)';
        el.innerHTML = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" style="display:block;margin:auto;"><polygon points="11.5 4.5 6.5 8.5 3 8.5 3 15.5 6.5 15.5 11.5 19.5 11.5 4.5" fill="#ffffff" stroke="#ffffff" stroke-width="0.8" stroke-linejoin="round"/><path d="M16.5 7.8a6 6 0 0 1 0 8.4" stroke="#ffffff" stroke-width="2.4" stroke-linecap="round"/></svg>';
        el.title = 'Zvuk OK';
    } else {
        // 3. Zvuk chybí: červený kruh + bílý repráček s křížkem
        el.style.background = '#b91c1c';
        el.style.borderColor = '#ef4444';
        el.style.boxShadow = '0 0 14px rgba(239, 68, 68, 0.95)';
        el.innerHTML = '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" style="display:block;margin:auto;"><polygon points="10 4.5 5.5 8.5 2 8.5 2 15.5 5.5 15.5 10 19.5 10 4.5" fill="#ffffff" stroke="#ffffff" stroke-width="0.8" stroke-linejoin="round"/><line x1="20" y1="9" x2="14" y2="15" stroke="#ffffff" stroke-width="2.5" stroke-linecap="round"/><line x1="14" y1="9" x2="20" y2="15" stroke="#ffffff" stroke-width="2.5" stroke-linecap="round"/></svg>';
        el.title = 'Zvuk chybí';
    }
};

// ============================================================
// KOYEB CLOUD MIRROR (Zrcadlo pro mobil)
// ============================================================
window.syncDom = function() {
    // Odstraněno: Nyní se DOM nesynchronizuje, mobilní zrcadlo používá lehký JSON polling.
};

let mirrorSessionId = "";

function initKoyebMirror() {
    if (!window.isPremiumUser) return;
    let safeId = storedDiscordId || "";
    mirrorSessionId = safeId.replace(/[^a-zA-Z0-9]/g, '').substring(0, 8);
    if (!mirrorSessionId) mirrorSessionId = Math.random().toString(36).substring(2,8);
    
    // Nastavení QR kódu v nastavení (Settings) pro premium uživatele
    if (window.isPremiumUser) {
        let urlEl = document.getElementById('mobile-info-url');
        let qrEl = document.getElementById('mobile-info-qr');
        if (urlEl) urlEl.innerHTML = 'datacorebot.koyeb.app/m/' + mirrorSessionId;
        if (qrEl) {
            qrEl.src = `https://api.qrserver.com/v1/create-qr-code/?size=160x160&data=https://datacorebot.koyeb.app/m/${mirrorSessionId}`;
        }
        window.mirrorSessionUrl = `https://datacorebot.koyeb.app/m/${mirrorSessionId}`;
    }
    
    // Odeslání mnohem rychleji (každých 800ms místo 2s) pro snížení zpoždění na mobilu
    setInterval(koyebMirrorSync, 450);
}

let isKoyebSyncing = false;
async function koyebMirrorSync() {
    if (isKoyebSyncing) return;
    isKoyebSyncing = true;
    let state = { appState: window.appState || 'UNKNOWN' };
    
    // Exact DOM mirror copy
    let bodyClone = document.body.cloneNode(true);
    // Odstranění overlaye debug a modalu s QR kódem, aby na mobilu nevyskakovaly, když jsou otevřené na PC, pokud nechceme
    let debug = bodyClone.querySelector('#debug-overlay');
    if (debug) debug.remove();
    
    let scriptsAndStyles = bodyClone.querySelectorAll('script, meta, iframe');
    scriptsAndStyles.forEach(s => s.remove());
    
    let allCSS = "";
    try {
        for (let i = 0; i < document.styleSheets.length; i++) {
            let sheet = document.styleSheets[i];
            try {
                for (let j = 0; j < sheet.cssRules.length; j++) {
                    allCSS += sheet.cssRules[j].cssText + "\n";
                }
            } catch(e) { }
        }
    } catch(e) {}
    
    state.dom = "<style>" + allCSS + "</style>" + bodyClone.innerHTML;
    if (state.dom.length > 2000000) {
        let hidden = bodyClone.querySelectorAll('[style*="display: none"], [style*="display:none"]');
        hidden.forEach(h => h.remove());
        state.dom = "<style>" + allCSS + "</style>" + bodyClone.innerHTML;
    }
    
    if (state.dom.length > 4000000) {
        state.dom = "<div style='padding:20px;color:red;'>VAROVÁNÍ: Uživatelské rozhraní je momentálně příliš obrovské (" + (state.dom.length / 1024 / 1024).toFixed(1) + " MB) pro mobilní zrcadlení.</div>";
    }

    try {
        const https = require('https');
        let reqPayload = {
            session_id: mirrorSessionId,
            discord_id: localStorage.getItem('discordId') || storedDiscordId || '',
            state: state
        };
        if (window.mirrorApproveState !== undefined) {
            reqPayload.approve_connection = window.mirrorApproveState;
            window.mirrorApproveState = undefined;
        }
        const payloadData = JSON.stringify(reqPayload);

        let resp = await new Promise((resolve, reject) => {
            const req = https.request({
                hostname: 'datacorebot.koyeb.app',
                port: 443,
                path: '/api/mirror/pc_sync',
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payloadData)
                }
            }, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    resolve({ 
                        ok: res.statusCode === 200, 
                        status: res.statusCode, 
                        text: () => Promise.resolve(data), 
                        json: () => {
                            try { return Promise.resolve(JSON.parse(data)); } 
                            catch(e) { return Promise.resolve({}); }
                        }
                    });
                });
            });
            req.on('error', (e) => reject(e));
            req.setTimeout(8000, () => { req.destroy(); reject(new Error('Timeout')); });
            req.write(payloadData);
            req.end();
        });
        
        if (!resp.ok) {
            let errText = await resp.text();
            debugLog('Zrcadleni error: ' + resp.status + ' - ' + errText);
            console.error('[MIRROR ERROR]', resp.status, errText);
            if (resp.status === 403) {
                window.showErrorModal('ZRCADLENÍ ZAMÍTNUTO', 'Mobilní zrcadlení bylo serverem odmítnuto. Zkontrolujte logy nebo Premium status. Detail: ' + errText, false, 'error');
            }
        }
        
        let json = await resp.json();
        
        let ind = document.getElementById('mirror-indicator');
        if (ind) {
            ind.style.display = json.is_approved ? 'flex' : 'none';
        }

        if (json.connection_requested && !window.mirrorApprovalPending) {
            window.mirrorApprovalPending = true;
            if (typeof Swal !== 'undefined') {
                if (!document.getElementById('swal-glowing-style')) {
                    const style = document.createElement('style');
                    style.id = 'swal-glowing-style';
                    style.innerHTML = `
                        .swal-glowing-dark-popup {
                            background: rgba(15, 23, 42, 0.95) !important;
                            backdrop-filter: blur(20px) !important;
                            border: 1px solid rgba(56, 189, 248, 0.3) !important;
                            box-shadow: 0 0 30px rgba(56, 189, 248, 0.2), inset 0 0 20px rgba(56, 189, 248, 0.1) !important;
                            border-radius: 20px !important;
                            color: #fff !important;
                        }
                        .swal-glowing-title {
                            color: #38bdf8 !important;
                            text-shadow: 0 0 10px rgba(56, 189, 248, 0.5) !important;
                            font-weight: 700 !important;
                            letter-spacing: 1px !important;
                        }
                        .swal-glowing-confirm {
                            background: linear-gradient(135deg, #0284c7, #38bdf8) !important;
                            border: none !important;
                            box-shadow: 0 0 15px rgba(56, 189, 248, 0.4) !important;
                            border-radius: 12px !important;
                            font-weight: bold !important;
                            transition: all 0.3s ease !important;
                        }
                        .swal-glowing-confirm:hover {
                            box-shadow: 0 0 25px rgba(56, 189, 248, 0.6) !important;
                            transform: scale(1.05) !important;
                        }
                        .swal-glowing-cancel {
                            background: rgba(255, 255, 255, 0.1) !important;
                            border: 1px solid rgba(255, 255, 255, 0.2) !important;
                            color: #cbd5e1 !important;
                            border-radius: 12px !important;
                            transition: all 0.3s ease !important;
                        }
                        .swal-glowing-cancel:hover {
                            background: rgba(255, 255, 255, 0.2) !important;
                            color: #fff !important;
                        }
                    `;
                    document.head.appendChild(style);
                }
                Swal.fire({
                    title: 'MOBILNÍ PŘIPOJENÍ',
                    html: `Zařízení s ID relace <b style="color: #38bdf8; text-shadow: 0 0 8px rgba(56,189,248,0.5);">${mirrorSessionId}</b> se chce připojit ke sdílení obrazu.<br><br>Povolit vzdálené ovládání?`,
                    icon: 'question',
                    iconColor: '#38bdf8',
                    showCancelButton: true,
                    confirmButtonText: 'POVOLIT',
                    cancelButtonText: 'ZAMÍTNOUT',
                    customClass: {
                        popup: 'swal-glowing-dark-popup',
                        title: 'swal-glowing-title',
                        confirmButton: 'swal-glowing-confirm',
                        cancelButton: 'swal-glowing-cancel'
                    }
                }).then((result) => {
                    window.mirrorApprovalPending = false;
                    window.mirrorApproveState = result.isConfirmed;
                });
            } else {
                let approved = confirm(`Zařízení s ID relace ${mirrorSessionId} se chce připojit ke sdílení obrazu z mobilu. Povolit?`);
                window.mirrorApprovalPending = false;
                window.mirrorApproveState = approved;
            }
        }

        if (json.actions && json.actions.length > 0) {
            json.actions.forEach(actObj => {
                // Safe structured actions from cloud mirror (eval removed)
                if (typeof actObj === 'object' && actObj.action === 'eval') {
                    console.warn('[Mirror] Ignored disallowed eval action');
                } else if (typeof actObj === 'object' && actObj.action === 'approve_prompt') {
                    window.mirrorApproveState = Boolean(confirm('Někdo se chce připojit ke sdílení obrazu. Povolit?'));
                } else if (typeof actObj === 'object' && actObj.action === 'input' && actObj.id) {
                    let inputEl = document.getElementById(actObj.id);
                    if (inputEl) {
                        inputEl.value = actObj.value;
                        inputEl.dispatchEvent(new Event('input'));
                    }
                } 
                // Backwards compatibility with old string actions if needed
                else if (typeof actObj === 'string') {
                    if (actObj === 'btn-announce' || actObj === 'space') window.smartButtonAction();
                    else if (actObj === 'btn-up' || actObj === 'up') window.moveArrow('up');
                    else if (actObj === 'btn-down' || actObj === 'down') window.moveArrow('down');
                    else if (actObj === 'btn-terminate' || actObj === 's') window.handleTerminate();
                    else if (actObj === 'btn-repeat' || actObj === 'r') window.handleLeftButton();
                    else if (['0','1','2','3','4','5','6','7','8','9'].includes(actObj)) window.pressKey(actObj);
                    else if (actObj === 'del') window.deleteChar();
                    else if (actObj === 'ent') window.handleEnterOrStop();
                    else if (actObj === 'dot') window.confirmSelection();
                }
            });
        }
    } catch(e) {
        console.error('[MIRROR NETWORK ERROR]', e);
    } finally {
        isKoyebSyncing = false;
    }
}

// Spustit zrcadlo s mírným zpožděním, aby byl config už načtený
setTimeout(() => {
    initKoyebMirror();
}, 5000);

// ============================================================
// SMART LINK SEARCH – render suggestions
// ============================================================
window.renderSmartLinkList = function(query, mode = 'LINKOSPOJ') {
    const containerId = mode === 'IDPK' ? 'idpk-suggestions' : 'linkospoj-suggestions';
    const container = document.getElementById(containerId);
    if (!container) return;

    query = (query || '').trim().toLowerCase();
    const dataSrc = mode === 'IDPK' ? databaseFiles : availableFiles;

    if (!dataSrc || dataSrc.length === 0) {
        container.innerHTML = '<div class="link-no-results">Nejsou načtena žádná data linek.</div>';
        return;
    }

    const normalize = s => (s || '').normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const isCommunityLine = (raw) => {
        const s = (raw || '').toLowerCase();
        const third = (s.split('|')[2] || '').trim();
        return s.startsWith('comm_') || third.includes('komunit');
    };
    const isOwnLine = (raw) => {
        if (isCommunityLine(raw)) return false;
        const s = (raw || '').toLowerCase();
        const third = (s.split('|')[2] || '').trim();
        return s.includes('_custom') || s.startsWith('user_') || third.includes('vlastn');
    };
    
    const stripAutoTags = s => (s || '').replace(/_auto-beta/i, '').replace(/_auto/i, '').replace(/-beta/i, '').trim();
    const origByKey = new Map();
    for (const f of dataSrc) {
        const key = normalize(stripAutoTags(f));
        if (!origByKey.has(key)) origByKey.set(key, f);
    }
    let unique = [...origByKey.keys()];

    let matches = unique;
    if (query) {
        const queryNorm = normalize(query);
        matches = unique.filter(k => k.includes(queryNorm));
    }

    if (matches.length === 0 && query) {
        container.innerHTML = `<div class="link-no-results">⚠️ Linka <b style="color:var(--idpk-yellow)">${query.toUpperCase()}</b> není v systému dostupná</div>`;
        return;
    }

    const renderItem = (key) => {
        const orig = origByKey.get(key) || key;
        const isBeta = orig.toUpperCase().includes('BETA');
        const isComm = isCommunityLine(orig);
        const isOwn = isOwnLine(orig);
        let routeName = orig.includes('|') ? orig.split('|')[1].trim() : '';
        if (typeof formatStopName === 'function') routeName = formatStopName(routeName);
        let cleanBadge = stripAutoTags(orig).split('|')[0].replace(/_custom/i, '').replace(/^comm_/i, '').trim().toUpperCase();
        if (!routeName) {
            routeName = isComm ? 'Komunitní linka' : (isOwn ? 'Vlastní úprava linky' : `Linka ${cleanBadge}`);
        }
        routeName = routeName.charAt(0).toUpperCase() + routeName.slice(1);
        
        let displayRouteName = routeName;
        let displayBadge = cleanBadge;
        
        if (query) {
            const regex = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
            displayBadge = cleanBadge.replace(regex, m => `<span class="lsi-match">${m}</span>`);
            displayRouteName = routeName.replace(regex, m => `<span class="lsi-match">${m}</span>`);
        }
        
        const tagBadge = isComm
            ? '<span style="background:#f59e0b; color:#000; font-size:10px; font-weight:bold; padding:2px 6px; border-radius:4px; margin-left:6px; vertical-align:middle;">KOMUNITNÍ</span>'
            : (isOwn ? '<span style="background:#10b981; color:#042f2e; font-size:10px; font-weight:bold; padding:2px 6px; border-radius:4px; margin-left:6px; vertical-align:middle;">VLASTNÍ</span>' : '');

        return `
        <div class="link-suggestion-item" onclick='window.selectSmartLink(${JSON.stringify(orig).replace(/'/g, "&apos;")}, "${mode}")'>
            <span class="lsi-badge${isComm ? ' comm' : (isOwn ? ' own' : (isBeta ? ' beta' : ''))}">${displayBadge}</span>
            <span class="lsi-name">${displayRouteName}${tagBadge}${isBeta ? ' BETA' : ''}</span>
        </div>`;
    };

    const ownMatches = matches.filter(key => isOwnLine(origByKey.get(key) || key));
    const commMatches = matches.filter(key => isCommunityLine(origByKey.get(key) || key));
    const officialMatches = matches.filter(key => !ownMatches.includes(key) && !commMatches.includes(key));

    let html = '';
    if (ownMatches.length > 0) {
        html += `<div class="link-select-section-title" style="color:#34d399; border-color:rgba(16,185,129,0.5);">🛠️ MOJE VLASTNÍ LINKY (${ownMatches.length})</div>`;
        html += ownMatches.slice(0, 30).map(renderItem).join('');
    }

    if (commMatches.length > 0) {
        html += `<div class="link-select-section-title" style="color:var(--idpk-yellow); border-color:var(--idpk-yellow); margin-top:${ownMatches.length > 0 ? '12px' : '0'};">🌐 KOMUNITNÍ LINKY (${commMatches.length})</div>`;
        html += commMatches.slice(0, 30).map(renderItem).join('');
    }

    if (officialMatches.length > 0) {
        html += `<div class="link-select-section-title" style="margin-top:${(ownMatches.length > 0 || commMatches.length > 0) ? '12px' : '0'};">🚌 OFICIÁLNÍ LINKY (${officialMatches.length})</div>`;
        html += officialMatches.slice(0, 50).map(renderItem).join('');
    }

    if (matches.length > 80) {
        html += `<div class="link-no-results">... a ${matches.length - 80} dalších. Upřesněte vyhledávání.</div>`;
    }

    container.innerHTML = html;
};

window.selectSmartLink = function(linkName, mode = 'LINKOSPOJ') {
    window.playClick();
    if (mode === 'IDPK') {
        window.isSilentDatabaseActive = true;
        let parts = linkName.split('|');
        inputValues.idpk = parts[0].trim();
        selectedIdpkRouteId = parts[2] ? parts[2].trim() : "";
        window.selectedIdpkRouteName = parts[1] ? parts[1].trim() : "";
        
        const searchEl = document.getElementById('search-idpk-input');
        if (searchEl) searchEl.value = inputValues.idpk;
        
        window.submitAction();
    } else {
        window.isSilentDatabaseActive = false;
        inputValues.linkospoj = linkName;
        const searchEl = document.getElementById('search-linkospoj-input');
        if (searchEl) searchEl.value = linkName.replace(/_auto-beta/i,'').replace(/_auto/i,'').replace(/-beta/i,'').trim().toUpperCase();
        window.updateLinkospojDisplay();
        window.submitAction();
    }
};

// Init search input listeners once DOM ready
setTimeout(() => {
    const searchEl = document.getElementById('search-linkospoj-input');
    const clearEl = document.getElementById('search-linkospoj-clear');

    if (searchEl) {
        searchEl.addEventListener('input', () => {
            if (appState !== 'LINKOSPOJ') return;
            inputValues.linkospoj = searchEl.value.trim();
            window.renderSmartLinkList(searchEl.value.trim());
        });
        searchEl.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.code === 'NumpadEnter') {
                e.preventDefault();
                const query = searchEl.value.trim();
                if (!query) return;
                // Find exact or first match
                const lower = query.toLowerCase();
                const match = availableFiles.find(f =>
                    f.toLowerCase().replace(/_auto-beta/i,'').replace(/_auto/i,'').replace(/-beta/i,'').trim() === lower
                ) || availableFiles.find(f =>
                    f.toLowerCase().replace(/_auto-beta/i,'').replace(/_auto/i,'').replace(/-beta/i,'').trim().includes(lower)
                );
                if (match) { window.selectSmartLink(match); }
                else { window.renderSmartLinkList(query); }
            }
        });
    }
    if (clearEl) {
        clearEl.addEventListener('click', () => {
            if (searchEl) searchEl.value = '';
            inputValues.linkospoj = '';
            window.renderSmartLinkList('');
        });
    }

    const searchIdpkEl = document.getElementById('search-idpk-input');
    const clearIdpkEl = document.getElementById('search-idpk-clear');

    if (searchIdpkEl) {
        searchIdpkEl.addEventListener('input', () => {
            if (appState !== 'IDPK_LINE') return;
            inputValues.idpk = searchIdpkEl.value.trim();
            // Clear previous selection
            selectedIdpkRouteId = "";
            window.selectedIdpkRouteName = "";
            window.renderSmartLinkList(searchIdpkEl.value.trim(), 'IDPK');
        });
        searchIdpkEl.addEventListener('keydown', e => {
            if (e.key === 'Enter' || e.code === 'NumpadEnter') {
                e.preventDefault();
                const query = searchIdpkEl.value.trim();
                if (!query) return;
                const lower = query.toLowerCase();
                const normalize = s => (s || '').normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
                const queryNorm = normalize(query);
                
                const match = databaseFiles.find(f =>
                    normalize(f).split('|')[0].trim() === queryNorm
                ) || databaseFiles.find(f =>
                    normalize(f).includes(queryNorm)
                );
                
                if (match) { window.selectSmartLink(match, 'IDPK'); }
                else { window.renderSmartLinkList(query, 'IDPK'); }
            }
        });
    }
    if (clearIdpkEl) {
        clearIdpkEl.addEventListener('click', () => {
            if (searchIdpkEl) searchIdpkEl.value = '';
            inputValues.idpk = '';
            window.renderSmartLinkList('', 'IDPK');
        });
    }

    // Render all links on LINKOSPOJ/IDPK state enter and auto-focus search
    const origSyncDom = window.syncDom;
    window.syncDom = function() {
        if (origSyncDom) origSyncDom();
        if (appState === 'LINKOSPOJ') {
            const s = document.getElementById('search-linkospoj-input');
            if (s && !s.value) window.renderSmartLinkList('', 'LINKOSPOJ');
            if (s && document.activeElement !== s) {
                setTimeout(() => { try { s.focus(); } catch(e){} }, 50);
            }
        } else if (appState === 'IDPK_LINE') {
            const s = document.getElementById('search-idpk-input');
            if (s && !s.value && databaseFiles && databaseFiles.length > 0) {
                window.renderSmartLinkList('', 'IDPK');
            }
            if (s && document.activeElement !== s) {
                setTimeout(() => { try { s.focus(); } catch(e){} }, 50);
            }
        }
    };
}, 2000);

// Premium badge: expand on click / hover for 3s then collapse
window.premiumExpand = function() {
    // Deprecated
};

// Start 10s Premium Version Popup
setTimeout(() => {
    const premiumPopup = document.getElementById('temp-premium-popup');
    if (premiumPopup) {
        premiumPopup.style.display = 'block';
        setTimeout(() => {
            premiumPopup.style.transition = 'opacity 1s, top 1s';
            premiumPopup.style.opacity = '0';
            premiumPopup.style.top = '10px';
            setTimeout(() => { premiumPopup.style.display = 'none'; }, 1000);
        }, 10000); // 10 seconds
    }
}, 500);
window.updateActionPanelRoles = function() {
    let btPanel = document.getElementById('bt-action-panel');
    if (!btPanel) return;
    try {
        let roles = JSON.parse(localStorage.getItem('userRoles') || '[]');
        let isBtPlus = (typeof isDevMode !== 'undefined' && isDevMode) || roles.includes('BT') || roles.includes('DEV') || roles.includes('SA') || roles.includes('SUPERADMIN') || roles.includes('BETA TESTER');
        if (isBtPlus) {
            btPanel.style.display = 'flex';
        } else {
            btPanel.style.display = 'none';
        }
        
        // Also update settings role display if open
        let roleDisplay = document.getElementById('settings-role-display');
        if (roleDisplay) {
            roleDisplay.textContent = roles.length > 0 ? roles.join(', ') : 'UŽIVATEL';
        }
    } catch(e) {}
};


window.openMobileInfo = function() {
    window.playClick();
    if (!window.isPremiumUser) {
        window.showErrorModal('PŘÍSTUP ODEPŘEN', 'Tato funkce je dostupná pouze pro předplatitele (role BT a vyšší).<br><br>Pokud chcete tuto funkci získat, můžete si ji předplatit na:<br><br><a href="#" onclick="require(\'electron\').shell.openExternal(\'https://buymeacoffee.com/marekk_czz\')" style="color:var(--idpk-yellow); font-weight:bold; font-size:14px; text-decoration:none;">buymeacoffee.com/marekk_czz</a>', false, 'error');
        return;
    }
    let modal = document.getElementById('mobile-info-modal');
    if (modal) modal.style.display = 'flex';
};

window.closeMobileInfo = function() {
    window.playClick();
    let modal = document.getElementById('mobile-info-modal');
    if (modal) modal.style.display = 'none';
};

window.copyMobileUrl = function() {
    window.playClick();
    if (window.mirrorSessionUrl) {
        navigator.clipboard.writeText(window.mirrorSessionUrl).then(() => {
            window.showNotification("URL byla zkopírována do schránky", "success");
        }).catch(err => {
            window.showNotification("Kopírování selhalo", "error");
        });
    } else {
        window.showNotification("URL zatím není k dispozici", "warning");
    }
};

// Pridano pro otevirani userdata slozky z V1.6
window.openUserdataFolder = function() {
    window.playClick();
    try {
        const { shell } = require("electron");
        const path = require("path");
        const os = require("os");
        const target = path.join(os.homedir(), "AppData", "Roaming", "idpk-palubni-pocitac", "userdata");
        shell.openPath(target);
        if (typeof window.showNotification === 'function') {
            window.showNotification("Složka s daty byla otevřena na pozadí", "info", 3000);
        }
    } catch(err) { console.error("Cannot open userdata", err); }
};
