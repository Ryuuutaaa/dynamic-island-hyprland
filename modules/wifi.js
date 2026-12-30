import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Variable from 'resource:///com/github/Aylur/ags/variable.js';
import * as Utils from 'resource:///com/github/Aylur/ags/utils.js';
import CONFIG from '../config.js';
import { page } from '../state.js';

// NetworkManager lewat binary Rust `nm-ctl` (D-Bus langsung, tanpa nmcli
// berulang maupun file password sementara di /tmp).

const NM_CTL = `${GLib.get_home_dir()}/.local/bin/nm-ctl`;
const SCAN_SECONDS = () => Math.max(5, Number(CONFIG.wifi?.scanSeconds ?? 20));
const AUTO_PORTAL = () => CONFIG.wifi?.autoPortal !== false;
const CHECK_URL = () => CONFIG.wifi?.portalUrl || 'http://connectivity-check.ubuntu.com/';

export const wifi = Variable({
    enabled: true,
    iface: '',
    networks: [],
    connected: '',
    ip: '',
    connectivity: '',
    busy: '',
    error: '',
    scanning: false,
    portalOpened: '',
    portalUrl: '',
});

const update = patch => { wifi.value = { ...wifi.value, ...patch }; };

const textOf = error => String(error?.message ?? error ?? '').replace(/\s+/g, ' ').trim();

let savedProfiles = new Set();
let portalNotified = '';

// Notifikasi portal memakai app "WiFi"; index.js mendaftarkan aksi lokal
// 'WiFi' supaya klik kartu (default action) maupun chip "Buka login"
// langsung memanggil openPortal().
const notifyPortal = ssid => {
    Utils.execAsync([
        'gdbus', 'call', '--session',
        '--dest', 'org.freedesktop.Notifications',
        '--object-path', '/org/freedesktop/Notifications',
        '--method', 'org.freedesktop.Notifications.Notify',
        'WiFi', '0', 'network-wireless',
        'WiFi butuh login',
        `${ssid} · klik untuk membuka halaman login`,
        "['default', 'Buka login']", '{}', '15000',
    ]).catch(() => { });
};

export const isSaved = ssid => savedProfiles.has(ssid);

export const securityLabel = security => {
    const text = String(security || '').trim();
    if (!text) return 'Terbuka';
    if (/wpa3/i.test(text)) return 'WPA3';
    if (/wpa2/i.test(text)) return 'WPA2';
    if (/wpa/i.test(text)) return 'WPA';
    if (/wep/i.test(text)) return 'WEP';
    if (/802\.1x|eap/i.test(text)) return '802.1X';
    return text;
};

export const isEnterprise = security => /802\.1x|wpa-eap|eap/i.test(String(security || ''));

export async function scan(rescan = false) {
    if (wifi.value.scanning) return;
    update({ scanning: true });
    try {
        const argv = rescan ? [NM_CTL, 'scan', '--rescan'] : [NM_CTL, 'scan'];
        const raw = await Utils.execAsync(argv);
        const networks = JSON.parse(raw);
        const list = Array.isArray(networks) ? networks : [];
        savedProfiles = new Set(list.filter(n => n.saved).map(n => n.ssid));
        update({ networks: list, error: '' });
    } catch (error) {
        update({ error: textOf(error) || 'Gagal memindai jaringan.' });
    } finally {
        update({ scanning: false });
    }
}

export async function refreshConnection() {
    let enabled = wifi.value.enabled;
    let iface = wifi.value.iface;
    let connected = '';
    let ip = '';
    let connectivity = '';

    try {
        const st = JSON.parse(await Utils.execAsync([NM_CTL, 'status']));
        enabled = Boolean(st?.enabled);
        iface = String(st?.iface ?? '');
        connected = String(st?.connected ?? '');
        ip = String(st?.ip ?? '');
        connectivity = String(st?.connectivity ?? '');
    } catch (_) { }

    if (connected !== wifi.value.connected && wifi.value.portalOpened && connected !== wifi.value.portalOpened)
        update({ portalOpened: '' });

    if (connectivity !== 'portal') {
        portalNotified = '';
        if (wifi.value.portalUrl) update({ portalUrl: '' });
    } else if (connected && portalNotified !== connected) {
        portalNotified = connected;
        notifyPortal(connected);
        detectPortal().catch(() => { });
        if (AUTO_PORTAL() && wifi.value.portalOpened !== connected) {
            update({ portalOpened: connected });
            openPortal();
        }
    }

    update({ enabled, iface, connected, ip, connectivity });
}

const friendlyError = error => {
    const raw = textOf(error);
    const text = raw.toLowerCase();
    if (text.includes('secrets were required') || text.includes('no secrets'))
        return 'Password salah atau tidak diisi.';
    if (text.includes('not authorized'))
        return 'Tidak diizinkan mengubah koneksi.';
    if (text.includes('no network with ssid'))
        return 'Jaringan tidak ditemukan.';
    if (text.includes('timeout'))
        return 'Koneksi timeout. Coba lagi.';
    return raw.slice(0, 140) || 'Gagal menyambung.';
};

// Input password lewat rofi (window island keymode 'none'). Submap navigasi
// island dinonaktifkan sementara supaya Escape/panah di rofi tidak ditelan.
const askPassword = async ssid => {
    const island = globalThis.dynIsland;
    island?.suppressNav?.(true);
    try {
        const out = await Utils.execAsync(
            ['rofi', '-dmenu', '-password', '-l', '0', '-p', `Password ${ssid}`]);
        const value = String(out).replace(/\n+$/, '');
        return value.length ? value : null;
    } catch (_) {
        return null;
    } finally {
        island?.suppressNav?.(false);
    }
};

// Password dikirim lewat pipe stdin ke `nm-ctl` (tanpa file temp & tanpa argv).
const connectWithPassword = (ssid, password) => new Promise((resolve, reject) => {
    try {
        const proc = Gio.Subprocess.new(
            [NM_CTL, 'connect', ssid, '--stdin-password'],
            Gio.SubprocessFlags.STDIN_PIPE
                | Gio.SubprocessFlags.STDOUT_PIPE
                | Gio.SubprocessFlags.STDERR_PIPE,
        );
        proc.communicate_utf8_async(`${password}\n`, null, (self, res) => {
            try {
                const [, , stderr] = self.communicate_utf8_finish(res);
                if (self.get_successful()) resolve();
                else reject(new Error((stderr || '').trim() || 'Gagal menyambung.'));
            } catch (err) {
                reject(err);
            }
        });
    } catch (err) {
        reject(err);
    }
});

export async function connect(ssid, passwordOverride = null) {
    if (wifi.value.busy) return;
    const network = wifi.value.networks.find(item => item.ssid === ssid);
    const security = network?.security ?? '';
    const saved = network?.saved ?? isSaved(ssid);

    if (isEnterprise(security)) {
        update({ error: `${ssid}: jaringan 802.1X butuh pengaturan identitas dulu.` });
        return;
    }

    let password = passwordOverride;
    if (password === null && !saved && security) {
        password = await askPassword(ssid);
        if (password === null) return;
    }

    update({ busy: ssid, error: '' });
    try {
        if (password)
            await connectWithPassword(ssid, password);
        else
            await Utils.execAsync([NM_CTL, 'connect', ssid]);
    } catch (error) {
        update({ busy: '', error: friendlyError(error) });
        await refreshConnection();
        return;
    }

    update({ busy: '', error: '' });
    await refreshConnection();
    await scan(false);

    if (wifi.value.connectivity === 'portal' && AUTO_PORTAL()
        && wifi.value.portalOpened !== ssid) {
        update({ portalOpened: ssid });
        openPortal();
    }
}

export async function disconnect() {
    if (!wifi.value.iface) return;
    update({ error: '' });
    try {
        await Utils.execAsync([NM_CTL, 'disconnect']);
    } catch (error) {
        update({ error: friendlyError(error) });
    }
    update({ portalOpened: '', portalUrl: '' });
    portalNotified = '';
    await refreshConnection();
    await scan(false);
}

export async function toggleRadio() {
    const next = wifi.value.enabled ? 'off' : 'on';
    try {
        await Utils.execAsync([NM_CTL, 'radio', next]);
    } catch (error) {
        update({ error: friendlyError(error) });
    }
    await refreshConnection();
    if (next === 'on') await scan(true);
}

// URL login portal: Location (absolut/relatif), meta refresh, atau anchor
// pertama di halaman captive. Semua URL relatif di-resolve terhadap URI
// connectivity-check, bukan dibuang (dulu URL relatif jatuh ke halaman cek).
const PORTAL_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

const resolvePortalUrl = (base, raw) => {
    const value = String(raw ?? '').trim().replace(/^["']|["']$/g, '');
    if (!value) return base;
    try {
        return GLib.Uri.resolve_relative(base, value, GLib.UriFlags.NONE);
    } catch (_) {
        return /^https?:\/\//i.test(value) ? value : base;
    }
};

export async function detectPortal() {
    const uri = CHECK_URL();
    let target = uri;
    try {
        const response = await Utils.execAsync([
            'curl', '-sS', '--compressed', '-A', PORTAL_UA,
            '-D', '-', '-m', '6', uri,
        ]);
        const split = response.indexOf('\r\n\r\n');
        const headers = split >= 0 ? response.slice(0, split) : response;
        const body = split >= 0 ? response.slice(split + 4) : '';
        const location = /^location:\s*(.+)$/im.exec(headers);
        if (location) {
            target = resolvePortalUrl(uri, location[1]);
        } else {
            const metaTags = body.match(/<meta\b[^>]*>/gi) || [];
            for (const tag of metaTags) {
                if (!/http-equiv=["']?refresh/i.test(tag)) continue;
                const content = /content=["']([^"']*)["']/i.exec(tag);
                const url = content ? /url\s*=\s*([^"';\s>]+)/i.exec(content[1]) : null;
                if (url) {
                    target = resolvePortalUrl(uri, url[1]);
                    break;
                }
            }
            if (target === uri) {
                const anchor = /<a\b[^>]*\bhref=["']([^"']+)["']/i.exec(body);
                if (anchor) target = resolvePortalUrl(uri, anchor[1]);
            }
        }
    } catch (_) { }
    update({ portalUrl: target });
    return target;
}

export async function openPortal(url = null) {
    let target = url || wifi.value.portalUrl;
    if (!target || !/^https?:\/\//i.test(target)) target = await detectPortal();
    try {
        await Utils.execAsync(['xdg-open', target]);
        update({ error: '' });
    } catch (error) {
        update({ error: `Gagal membuka halaman login: ${textOf(error)}` });
    }
}

export function watchWifi() {
    refreshConnection();
    scan(true);
    let lastScan = Date.now();
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 5000, () => {
        refreshConnection();
        if (page.value === 'wifi' && Date.now() - lastScan >= SCAN_SECONDS() * 1000) {
            lastScan = Date.now();
            scan(true);
        }
        return GLib.SOURCE_CONTINUE;
    });
}
