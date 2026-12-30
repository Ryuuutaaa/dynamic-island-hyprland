import Gtk from 'gi://Gtk?version=3.0';
import Widget from 'resource:///com/github/Aylur/ags/widget.js';
import { page } from '../state.js';
import { settings, saveSettings, unmuteApp, OPTIONS } from './settings.js';
import { scrollDelta } from './pointer.js';
import { keyStatus, currentModel } from './chat.js';
import { calendar, feedUrl } from './calendar.js';
import { maskSecret } from './secret-file.js';

// Sisakan ruang untuk scrollbar; 480 membuat value kanan tertutup scrollbar.
const ROW_W = 466;
const PANE_W = 472;
const PANE_H = 160;

const MODULE_LABELS = [
    ['weather', 'Cuaca'],
    ['calendar', 'Kalender'],
    ['pomodoro', 'Pomodoro'],
    ['timer', 'Timer'],
    ['stats', 'Statistik'],
    ['water', 'Air'],
    ['todo', 'Tugas'],
    ['standup', 'Standup'],
    ['shelf', 'Rak'],
    ['bluetooth', 'Bluetooth'],
    ['wifi', 'Wi-Fi'],
    ['prayer', 'Sholat'],
    ['chat', 'Chat'],
];

const PAGE_LABELS = {
    idle: 'Ringkasan',
    weather: 'Cuaca',
    stats: 'Statistik',
    todo: 'Tugas',
};

const INDICATOR_LABELS = {
    music: 'Musik',
    pomodoro: 'Pomodoro',
    timer: 'Timer',
    todo: 'Tugas',
    water: 'Air',
    weather: 'Cuaca',
    date: 'Tanggal',
};

const section = text => Widget.Label({
    className: 'dyn-island-settings-section',
    label: text,
    xalign: 0,
});

const row = (text, value, onClicked, on = false) => {
    const valueLabel = Widget.Label({
        className: `dyn-island-settings-value${on ? ' on' : ''}`,
        label: value,
        xalign: 1,
    });
    const button = Widget.Button({
        className: 'dyn-island-settings-row',
        child: Widget.CenterBox({
            startWidget: Widget.Label({
                className: 'dyn-island-settings-label',
                label: text,
                xalign: 0,
            }),
            endWidget: valueLabel,
        }),
        onClicked,
    });
    button.set_size_request(ROW_W, -1);
    return button;
};

export default () => {
    const list = Widget.Box({
        className: 'dyn-island-settings-list',
        vertical: true,
        spacing: 4,
    });
    const pane = Widget.Scrollable({
        className: 'dyn-island-settings-pane',
        hscroll: 'never',
        // visible scrollbar: daftar 24 baris hanya menampilkan ~5 baris
        vscroll: 'automatic',
    });
    pane.child = list;
    pane.set_size_request(PANE_W, PANE_H);
    // Gtk overlay-scrolling menyembunyikan scrollbar sampai pointer menyentuh
    // tepi; daftar 24 baris butuh indikator yang selalu terlihat.
    pane.set_overlay_scrolling(false);

    const scrollPane = event => {
        const dy = scrollDelta(event);
        if (!dy) return false;
        const adjustment = pane.get_vadjustment();
        if (!adjustment) return false;
        const max = Math.max(0, adjustment.upper - adjustment.page_size);
        if (max <= 0) return false;
        adjustment.value = Math.max(0, Math.min(max, adjustment.value + dy * 36));
        return true;
    };
    pane.connect('scroll-event', (_self, event) => scrollPane(event));

    const cycleSize = () => {
        const current = settings.value.notch.size;
        const index = OPTIONS.sizes.indexOf(current);
        const next = OPTIONS.sizes[(index + 1) % OPTIONS.sizes.length];
        saveSettings({ notch: { size: next } });
    };

    const cyclePage = () => {
        const current = settings.value.defaultPage;
        const index = OPTIONS.pages.indexOf(current);
        const next = OPTIONS.pages[(index + 1) % OPTIONS.pages.length];
        saveSettings({ defaultPage: next });
    };

    const moveIndicator = (index, delta) => {
        const list = [...(settings.value.closedIndicators ?? [])];
        const target = index + delta;
        if (target < 0 || target >= list.length) return;
        [list[index], list[target]] = [list[target], list[index]];
        saveSettings({ closedIndicators: list });
    };

    const arrow = (glyph, enabled, tooltip, onClicked) => {
        const button = Widget.Button({
            className: 'dyn-island-settings-reorder',
            tooltipText: tooltip,
            sensitive: enabled,
            child: Widget.Label({ className: 'dyn-island-settings-arrow', label: glyph }),
            onClicked,
        });
        button.set_size_request(24, 24);
        return button;
    };

    const indicatorRow = (name, index, total) => {
        const label = Widget.Label({
            className: 'dyn-island-settings-label',
            label: INDICATOR_LABELS[name] ?? name,
            xalign: 0,
            hexpand: true,
        });
        const up = arrow('\uf077', index > 0, 'Naikkan prioritas',
            () => moveIndicator(index, -1));
        const down = arrow('\uf078', index < total - 1, 'Turunkan prioritas',
            () => moveIndicator(index, 1));
        const rowBox = Widget.Box({
            className: 'dyn-island-settings-row dyn-island-settings-indicator',
            spacing: 4,
            children: [label, up, down],
        });
        rowBox.set_size_request(ROW_W, -1);
        return rowBox;
    };

    const rebuild = () => {
        const value = settings.value;
        const gemini = keyStatus();
        const feed = calendar.value ?? {};
        const feedCount = (feed.events ?? []).length;
        const feedSource = feedUrl();
        const calendarReady = !!feedSource;

        const rows = [
            section('TAMPILAN'),
            row('Glow cover', value.glow ? 'Aktif' : 'Nonaktif',
                () => saveSettings({ glow: !value.glow }), value.glow),
            row('Ukuran notch', OPTIONS.sizeLabel[value.notch.size] ?? 'Normal',
                cycleSize, false),
            row('Ikuti monitor fokus', value.notch.followFocus ? 'Aktif' : 'Tetap',
                () => saveSettings({ notch: { followFocus: !value.notch.followFocus } }),
                value.notch.followFocus),
            row('Notch di semua monitor', value.notch.perMonitor ? 'Aktif' : 'Nonaktif',
                () => saveSettings({ notch: { perMonitor: !value.notch.perMonitor } }),
                value.notch.perMonitor),

            section('GEMINI'),
            row('API key', gemini.has ? `${gemini.masked} · ${currentModel()}` : 'Belum di-set',
                () => globalThis.geminiKeyWindow?.toggle?.(),
                gemini.has),
            row('Uji & pilih model',
                gemini.has ? 'Jalankan' : 'Isi key dulu',
                () => globalThis.geminiKeyWindow?.open?.(),
                false),

            section('KALENDER'),
            row('Feed iCal',
                calendarReady
                    ? `${feedCount} acara`
                    : 'Belum di-set',
                () => globalThis.calendarSetupWindow?.toggle?.(),
                calendarReady),
            row('URL sumber',
                calendarReady ? maskSecret(feedSource, 26, 8) : 'Lihat tutorial',
                () => globalThis.calendarSetupWindow?.open?.(),
                false),

            section('HALAMAN'),
            row('Halaman default', PAGE_LABELS[value.defaultPage] ?? 'Ringkasan',
                cyclePage, false),
            section('INDIKATOR NOTCH — ATAS = PRIORITAS'),
        ];

        const indicators = value.closedIndicators ?? [];
        indicators.forEach((name, index) => {
            rows.push(indicatorRow(name, index, indicators.length));
        });
        rows.push(section('MODUL'));

        for (const [name, label] of MODULE_LABELS) {
            const on = value.modules[name] !== false;
            rows.push(row(label, on ? 'Aktif' : 'Nonaktif',
                () => saveSettings({ modules: { [name]: !on } }), on));
        }

        rows.push(section('NOTIFIKASI'));
        const muted = value.mutedApps ?? [];
        if (!muted.length) {
            rows.push(Widget.Label({
                className: 'dyn-island-settings-empty',
                label: 'Tidak ada app dibisukan',
                xalign: 0,
            }));
        } else {
            for (const app of muted) {
                rows.push(row(app, 'Bunyikan', () => unmuteApp(app), false));
            }
        }
        list.children = rows;
    };

    const title = Widget.Label({
        className: 'dyn-island-settings-title',
        label: 'Pengaturan',
        xalign: 0,
        tooltipText: 'Perubahan modul/ukuran/monitor/indikator butuh restart AGS',
    });
    const header = Widget.Box({
        className: 'dyn-island-settings-head',
        spacing: 8,
        children: [title, Widget.Label({ hexpand: true })],
    });
    header.set_size_request(ROW_W, -1);

    return Widget.Box({
        className: 'dyn-island-settings',
        vertical: true,
        spacing: 4,
        halign: Gtk.Align.CENTER,
        valign: Gtk.Align.CENTER,
        children: [header, pane],
        setup: self => {
            rebuild();
            self.hook(settings, rebuild);
            self.connect('map', () => {
                const top = self.get_toplevel();
                if (!top || top.__settingsScrollHooked) return;
                top.__settingsScrollHooked = true;
                top.connect('scroll-event', (_w, event) => {
                    if (page.value !== 'settings' || !pane.get_mapped()) return false;
                    return scrollPane(event);
                });
            });
        },
    });
};
