import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gtk from 'gi://Gtk?version=3.0';
import Widget from 'resource:///com/github/Aylur/ags/widget.js';
import Variable from 'resource:///com/github/Aylur/ags/variable.js';
import * as Utils from 'resource:///com/github/Aylur/ags/utils.js';
import Hyprland from 'resource:///com/github/Aylur/ags/service/hyprland.js';
import CONFIG from '../config.js';
import { showTransient } from '../state.js';
import { isMuted } from './settings.js';

const NOTIFY_WATCH = `${GLib.get_home_dir()}/.local/bin/notify-watch`;

// Ringkasan untuk halaman notify di notch.
export const current = Variable({ app: '', summary: '', body: '' });

// Data lengkap untuk popup kanan atas: { app, icon, summary, body, actions, id }.
// `actions` = pasangan [key, label, ...] dari argumen Notify.
export const latest = Variable(null);

// Sinyal NotificationClosed: popup island memakai ini untuk membuang kartu
// yang sudah ditutup timer/sweeper/daemon, bukan hanya mengandalkan timeout.
export const notificationClosed = Variable({ id: 0, seq: 0 });
let closedSeq = 0;

// id -> app, dipakai untuk merutekan ActionInvoked dari notification daemon
// (mis. klik notifikasi WiFi di control center swaync) ke aksi lokal AGS.
const appById = new Map();

// body terakhir per id notifikasi: update dari Chrome/WhatsApp Web kadang
// datang dengan body kosong (mis. hanya mengubah judul); jangan sampai
// menimpa body yang sudah tampil dengan kosong.
const lastBodyById = new Map();

// Usia notifikasi untuk pembersihan otomatis. swaync 0.9 tidak menyediakan
// daftar notifikasi beserta waktunya, jadi id dilacak dari bus selagi AGS
// berjalan: id -> waktu pertama terlihat.
const notificationAges = new Map();
const mutedSerials = new Set();

const notifTtlHours = () => {
    const hours = Number(CONFIG.notifTtlHours ?? 6);
    return Number.isFinite(hours) ? hours : 6;
};
let started = false;

const BROWSER = /brave|chrome|chromium|firefox/i;

const describe = () => {
    const { summary, body } = current.value;
    return [summary, body].filter(Boolean).join(' · ') || '(notifikasi)';
};

let seq = 0;

// Chromium mengirim ikon situs sebagai file sementara (mis.
// file:///tmp/org.chromium.Chromium.scoped_dir.X/logo.png) dan menghapusnya
// setelah notifikasi ditangani. Salin isinya ke cache agar popup bisa
// menampilkan ikon provider (WhatsApp/Telegram/Discord di Brave, dll).
const ICON_DIR = '/tmp/dyn-island-icons';

const cacheIcon = (icon) => {
    if (!icon) return '';
    let path = String(icon);
    if (path.startsWith('file://')) {
        try { path = decodeURIComponent(path.slice(7)); } catch (e) { path = path.slice(7); }
    }
    if (!path.startsWith('/')) return '';
    try {
        const [ok, bytes] = GLib.file_get_contents(path);
        if (!ok || !bytes || bytes.length === 0) return '';
        GLib.mkdir_with_parents(ICON_DIR, 0o755);
        const sum = GLib.compute_checksum_for_data(GLib.ChecksumType.MD5, bytes);
        const out = `${ICON_DIR}/${sum}.png`;
        if (!GLib.file_test(out, GLib.FileTest.EXISTS)) {
            GLib.file_set_contents(out, bytes);
        }
        return out;
    } catch (e) {
        return '';
    }
};

const PROVIDERS = [
    { id: 'whatsapp', re: /whatsapp|wa\.me/i, glyph: '\uf232' },
    { id: 'telegram', re: /telegram/i, glyph: '\uf2c6' },
    { id: 'discord', re: /discord/i, glyph: '\uf1ff' },
];

// Notifikasi web di browser datang sebagai app="Brave" dengan ikon Brave —
// tidak ada info situs di payload. Judul tab browser (mis. "… | WhatsApp")
// dipakai sebagai petunjuk, hanya untuk aplikasi browser.
const browserWindowTitles = () => {
    try {
        return (Hyprland.clients ?? [])
            .slice()
            .sort((a, b) => (a.focusHistoryID ?? 99) - (b.focusHistoryID ?? 99))
            .slice(0, 6)
            .map(c => c.title || '')
            .join(' ');
    } catch (e) {
        return '';
    }
};

const detectProvider = (haystack) => {
    const s = String(haystack || '').toLowerCase();
    const hit = PROVIDERS.find(p => p.re.test(s));
    return hit ? { id: hit.id, glyph: hit.glyph } : null;
};

// Catat kapan sebuah id notifikasi pertama terlihat. Notifikasi yang
// dibisukan island tetap masuk control center swaync, jadi tetap dilacak.
const trackNotificationAge = (id) => {
    if (!id) return;
    if (!notificationAges.has(id)) notificationAges.set(id, Date.now());
    if (notificationAges.size > 500)
        notificationAges.delete(notificationAges.keys().next().value);
};

// Tutup notifikasi yang umurnya melewati notifTtlHours (jam). ttlHours boleh
// diisi untuk pengujian; 0 / negatif berarti tidak membersihkan apa pun.
export function sweepNotificationAges(ttlHours = null) {
    const hours = ttlHours === null ? notifTtlHours() : Number(ttlHours);
    if (!Number.isFinite(hours) || hours <= 0) return 0;
    const ttl = hours * 60 * 60 * 1000;
    const now = Date.now();
    let closed = 0;
    for (const [id, at] of notificationAges) {
        if (now - at < ttl) continue;
        closeNotification(id);
        notificationAges.delete(id);
        closed++;
    }
    return closed;
}

// id datang belakangan (method return). seq dipakai popup untuk mengenali
// notifikasi yang sama, supaya update id tidak memicu popup tampil ulang.
const latestWithId = (id, replySerial) => {
    trackNotificationAge(id);
    if (replySerial && mutedSerials.delete(replySerial)) return;
    const item = latest.value;
    if (!item || item.id) return;
    if (replySerial && item.serial && item.serial !== replySerial) return;
    latest.value = { ...item, id };
    appById.set(id, item.app);
    if (appById.size > 40) appById.delete(appById.keys().next().value);
    if (item.body) lastBodyById.set(id, item.body);
    if (lastBodyById.size > 30) lastBodyById.delete(lastBodyById.keys().next().value);
};

// Chromium menambahkan "<origin>\n\n" di depan body notifikasi web, mis.
// "web.whatsapp.com\n\nHalo, apa kabar". Origin itu dibuang supaya popup
// hanya menampilkan isi pesannya.
const isOrigin = head =>
    /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:localhost|[^\s/]+\.[^\s/]+)(?::\d+)?$/i.test(head);

const cleanBody = (app, body) => {
    let text = String(body ?? '');
    if (BROWSER.test(String(app || ''))) {
        const split = text.indexOf('\n\n');
        if (split >= 0 && isOrigin(text.slice(0, split).trim()))
            text = text.slice(split + 2);
    }
    // satu baris untuk kartu popup & halaman notify (label tidak wrap)
    return text.replace(/\r/g, '').replace(/\s+/g, ' ').trim();
};

// Chromium menyertakan action "settings" ("Settings") di setiap web
// notification; itu membuka setelan notifikasi browser, bukan aksi pesan.
// Chip-nya hanya memakan lebar kartu 340px.
const dropBrowserSettings = (list) => {
    const kept = [];
    for (let i = 0; i + 1 < list.length; i += 2) {
        if (list[i] === 'settings') continue;
        kept.push(list[i], list[i + 1]);
    }
    return kept;
};

const handleNotify = (msg) => {
    const app = String(msg.app ?? '');
    const icon = String(msg.icon ?? '');
    const summary = String(msg.summary ?? '');
    const body = String(msg.body ?? '');
    const replacesId = Number(msg.replaces_id ?? 0);
    const desktopEntry = String(msg.desktop_entry ?? '');
    const expire = Number.isFinite(Number(msg.expire)) ? Number(msg.expire) : -1;
    const acts = Array.isArray(msg.actions) ? msg.actions : [];
    const serial = Number(msg.serial ?? 0);

    if (!summary && !body) return;
    const isBrowser = BROWSER.test(app);
    const hint = isBrowser ? browserWindowTitles() : '';
    const provider = detectProvider(`${app} ${desktopEntry} ${hint}`);
    const iconLocal = cacheIcon(icon);

    let text = body;
    if (!text && replacesId && lastBodyById.has(replacesId))
        text = lastBodyById.get(replacesId);
    const bodyMissing = !text;
    text = bodyMissing ? 'Pesan baru' : cleanBody(app, text);

    console.log(`[dyn-island] notif app=${JSON.stringify(app)} icon=${JSON.stringify(icon)}`
        + ` summary=${JSON.stringify(summary)} body=${JSON.stringify(body)}`
        + ` shown=${JSON.stringify(text)} replaces=${replacesId} bodyMissing=${bodyMissing}`
        + ` desktopEntry=${JSON.stringify(desktopEntry)} provider=${provider ? provider.id : '-'}`
        + ` iconLocal=${JSON.stringify(iconLocal)}`
        + (hint ? ` webHint=${JSON.stringify(hint.slice(0, 60))}` : ''));

    const shownActions = isBrowser ? dropBrowserSettings(acts) : acts;
    if (isMuted(app)) {
        console.log(`[dyn-island] notif dibisukan app=${JSON.stringify(app)}`);
        if (serial) {
            mutedSerials.add(serial);
            if (mutedSerials.size > 64) mutedSerials.delete(mutedSerials.values().next().value);
        }
        return;
    }
    current.value = { app, summary, body: text, provider };
    showTransient('notify', CONFIG.notifyTimeout);
    latest.value = {
        app, icon, iconLocal, summary, body: text,
        actions: shownActions, provider, expire,
        serial, id: 0, seq: ++seq,
    };
};

const handleEvent = (line) => {
    if (!line) return;
    let msg;
    try {
        msg = JSON.parse(line);
    } catch (_) {
        return;
    }
    switch (msg.type) {
    case 'notify':
        handleNotify(msg);
        break;
    case 'reply':
        if (msg.id) latestWithId(Number(msg.id), Number(msg.reply_serial ?? 0));
        break;
    case 'closed': {
        const id = Number(msg.id ?? 0);
        if (id) {
            notificationAges.delete(id);
            notificationClosed.value = { id, seq: ++closedSeq };
        }
        break;
    }
    case 'action': {
        const id = Number(msg.id ?? 0);
        if (id && msg.key) handleActionSignal(id, String(msg.key));
        break;
    }
    }
};

// Aksi lokal: notifikasi dari aplikasi kita sendiri (mis. Standup) yang
// handler-nya tidak mungkin dieksekusi lewat ActionInvoked DBus.
const localActions = new Map();

export function registerLocalAction(app, handler) {
    if (app && handler) localActions.set(app, handler);
}

function handleActionSignal(id, key) {
    const app = appById.get(id);
    const handler = app ? localActions.get(app) : null;
    if (!handler) return;
    try {
        handler(key);
    } catch (error) {
        console.error('[dyn-island] aksi lokal dari D-Bus gagal:', error);
    }
}

export function invokeAction(id, key, appHint = null) {
    if (!id || !key) return;
    {
        const app = appHint || latest?.value?.app;
        const handler = app ? localActions.get(app) : null;
        if (handler) {
            try { handler(key); } catch (error) { console.error('[dyn-island] aksi lokal gagal:', error); }
            return;
        }
    }
    Utils.execAsync([NOTIFY_WATCH, 'invoke', String(id), String(key)])
        .catch(error => console.error(`[dyn-island] ActionInvoked gagal: ${error}`));
}

// Tutup notifikasi di daemon (swaync) supaya ikut hilang dari control center.
export function closeNotification(id) {
    if (!id) return;
    notificationAges.delete(id);
    Utils.execAsync([NOTIFY_WATCH, 'close', String(id)]).catch(() => { });
}

let proc = null;
let reader = null;
let restartTimer = 0;

function readNext() {
    if (!reader) return;
    reader.read_line_async(GLib.PRIORITY_DEFAULT, null, (source, result) => {
        let line = null;
        try {
            const [bytes] = source.read_line_finish(result);
            if (bytes) line = new TextDecoder().decode(bytes).trim();
        } catch (_) {
            line = null;
        }
        if (line === null) return;
        handleEvent(line);
        readNext();
    });
}

function spawnMonitor() {
    // Bersihkan sisa watcher dari sesi AGS sebelumnya agar event tidak dobel.
    for (const pattern of ['notify-watch watch', 'dbus-monitor --session interface=org.freedesktop.Notifications']) {
        try {
            Gio.Subprocess.new(
                ['pkill', '-f', pattern],
                Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE,
            ).wait(null);
        } catch (_) { }
    }

    try {
        const child = Gio.Subprocess.new(
            [NOTIFY_WATCH, 'watch'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE,
        );
        proc = child;
        reader = new Gio.DataInputStream({ base_stream: child.get_stdout_pipe() });
        readNext();
        child.wait_async(null, (_p, result) => {
            try {
                child.wait_finish(result);
            } catch (_) { }
            if (proc === child) {
                proc = null;
                reader = null;
            }
            console.log('[dyn-island] notify-watch berhenti, restart 3s');
            if (!restartTimer) {
                restartTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 3000, () => {
                    restartTimer = 0;
                    spawnMonitor();
                    return GLib.SOURCE_REMOVE;
                });
            }
        });
    } catch (error) {
        console.error(`[dyn-island] gagal jalankan notify-watch: ${error}`);
    }
}

export function watchNotifications() {
    if (started) return;
    started = true;
    spawnMonitor();
    // Sapu notifikasi yang lebih tua dari notifTtlHours sekali per menit.
    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60 * 1000, () => {
        sweepNotificationAges();
        return GLib.SOURCE_CONTINUE;
    });
}

export default () => {
    const text = Widget.Label({
        className: 'dyn-island-notif-text',
        xalign: 0,
        truncate: 'end',
        maxWidthChars: CONFIG.notifyMaxChars,
    });

    return Widget.Box({
        className: 'dyn-island-notify',
        spacing: 8,
        halign: Gtk.Align.CENTER,
        children: [
            Widget.Label({ className: 'dyn-island-notif-icon', label: '\uf0f3' }),
            text,
        ],
        setup: self => {
            const update = () => { text.label = describe(); };
            update();
            self.hook(current, update);
        },
    });
};
