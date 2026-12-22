import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';
import Meta from 'gi://Meta';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

import { TokenCalendar } from './calendar.js';
import { CycleCalendar } from './cycles.js';
import { severityColor } from './colors.js';
import { planPanelFit } from './panelfit.js';
import {
    ACTIVITY_PERIODS, PROVIDERS, PROVIDER_AGY, PROVIDER_CLAUDE, PROVIDER_CODEX,
    accountSeries, agyLimitCovers, indexSeries, limitGroups, planName, seriesTotal, tightestLimit,
} from './providers.js';
import { buildActivity, buildProviderStrip } from './providerview.js';
import {
    BOOST_COLOR, divider, hbox, label, makeBoltIcon, makeClaudeIcon, makePanelBar, progressRow, vbox,
} from './widgets.js';
import {
    TokenIndex, formatTokens, formatCount, limitId,
    sumTokens, tokensPerPercent, formatMoney, addDays, shortModelName, METRICS, MONTH_NAMES,
} from './tokens.js';

const HOME        = GLib.get_home_dir();
const USAGE_PATH  = GLib.build_filenamev([HOME, '.claude', 'usage.json']);
const BOOSTS_PATH = GLib.build_filenamev([HOME, '.claude', 'usage-boosts.json']);
const FETCH_SCRIPT = GLib.build_filenamev([HOME, '.claude', 'fetch-usage.sh']);
const TOKEN_STATS_PATH = GLib.build_filenamev([GLib.get_user_cache_dir(), 'ai-usage', 'token-stats.json']);
const TOKEN_SCRIPT_NAME = 'token-stats.py';
const SIGTERM = 15;
const PROVIDER_SCRIPT_NAME = 'provider-limits.py';
const PROVIDER_LIMITS_PATH = GLib.build_filenamev([GLib.get_user_cache_dir(), 'ai-usage', 'provider-limits.json']);

const POLL_INTERVAL = 10;     // seconds between file re-reads
const STALE_AFTER   = 150;    // seconds before the data is flagged as stale
const TOKEN_SCAN_INTERVAL = 300; // seconds between background transcript scans
const TOKEN_SCAN_ON_OPEN_AFTER = 60; // opening the tokens tab rescans older stats
// Asking Codex and Antigravity starts their command line tools, which takes a
// few seconds and hundreds of megabytes, so it happens far less often.
const PROVIDER_FETCH_INTERVAL = 900; // seconds
const PROVIDER_FETCH_ON_OPEN_AFTER = 120;
const PROVIDER_STALE_AFTER = 2 * PROVIDER_FETCH_INTERVAL;
const PANEL_BAR_SEGMENTS = 8;
const PANEL_CHIP_SPACING = 7; // px between the items of the panel chip

const HEADER_SIDE_WIDTH = 240;

const TAB_LIMITS = 'limits';
const TAB_TOKENS = 'tokens';

// ── helpers ──────────────────────────────────────────────────────────────────

function readJson(path) {
    try {
        const [ok, bytes] = Gio.File.new_for_path(path).load_contents(null);
        if (ok) return JSON.parse(new TextDecoder().decode(bytes));
    } catch (_) {}
    return null;
}

// The fetcher writes the file; its mtime is when the data actually came from
// the API. Wall-clock read time would hide a dead fetcher behind a fresh label.
function fileMtime(path) {
    try {
        const info = Gio.File.new_for_path(path)
            .query_info('time::modified', Gio.FileQueryInfoFlags.NONE, null);
        const secs = info.get_attribute_uint64('time::modified');
        if (secs) return new Date(secs * 1000);
    } catch (_) {}
    return null;
}

function fmt(val) {
    return (val === null || val === undefined) ? '—' : `${Math.round(val)}%`;
}

function titleCase(s) {
    return String(s ?? '')
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .trim();
}

function limitLabel(item) {
    const model = item?.scope?.model?.display_name;
    if (item?.group === 'session') return 'Current session';
    if (item?.kind === 'weekly_all' || (item?.group === 'weekly' && !item?.scope))
        return 'All models';
    if (model) return `${model} only`;
    if (item?.kind) return titleCase(item.kind);
    return item?.scope ? 'Scoped' : 'Usage';
}

// Section heading for a limit group. Known groups keep their curated labels;
// any future group falls back to a title-cased "<Group> limits".
function sectionHeading(group) {
    if (group === 'session') return 'Current session';
    if (group === 'weekly')  return 'Weekly limits';
    const t = titleCase(group);
    return /limits?$/i.test(t) ? t : `${t} limits`;
}

// Normalize any usage payload into a flat list of limit descriptors.
// Prefers the server-driven `limits[]` array so new/removed models need no
// code change; falls back to the legacy named keys for older files.
function normalizeLimits(data) {
    if (!data) return [];

    if (Array.isArray(data.limits) && data.limits.length > 0) {
        return data.limits.map((item) => ({
            group:     item?.group ?? 'other',
            kind:      item?.kind ?? null,
            label:     limitLabel(item),
            percent:   Number.isFinite(item?.percent) ? item.percent : null,
            resets_at: item?.resets_at ?? null,
            severity:  item?.severity ?? 'normal',
            scoped:    Boolean(item?.scope),
            limitId:   limitId(item?.group, item?.scope?.model?.display_name),
        }));
    }

    const out = [];
    const push = (obj, group, kind, labelText, scoped, family = null) => {
        if (!obj) return;
        out.push({
            group,
            kind,
            label:     labelText,
            percent:   Number.isFinite(obj.utilization) ? obj.utilization : null,
            resets_at: obj.resets_at ?? null,
            severity:  'normal',
            scoped,
            limitId:   limitId(group, family),
        });
    };
    push(data.five_hour,        'session', 'five_hour',        'Current session', false);
    push(data.seven_day,        'weekly',  'seven_day',        'All models',       false);
    push(data.seven_day_sonnet, 'weekly',  'seven_day_sonnet', 'Sonnet only',      true, 'sonnet');
    push(data.seven_day_opus,   'weekly',  'seven_day_opus',   'Opus only',        true, 'opus');
    return out;
}

// "2mo5d" / "1d6h" / "3h54m" / "42m" / "↺" for panel chip
function compactUntil(iso) {
    if (!iso) return '';
    const ms = new Date(iso) - new Date();
    if (!Number.isFinite(ms)) return '';
    if (ms <= 0) return '↺';
    const totalMin = Math.floor(ms / 60_000);
    const totalH   = Math.floor(totalMin / 60);
    const totalD   = Math.floor(totalH / 24);
    if (totalD >= 30) {
        const mo = Math.floor(totalD / 30);
        const rd = totalD % 30;
        return rd > 0 ? `${mo}mo${rd}d` : `${mo}mo`;
    }
    if (totalD >= 1) {
        const rh = totalH % 24;
        return rh > 0 ? `${totalD}d${rh}h` : `${totalD}d`;
    }
    const h = totalH;
    const m = totalMin % 60;
    return h > 0 ? `${h}h${m}m` : `${m}m`;
}

// "2 mo 5 d" / "1 d 6 hr" / "3 hr 54 min" / "42 min"
function formatDurationMin(totalMin) {
    const safeMin = Math.max(0, totalMin);
    const totalH  = Math.floor(safeMin / 60);
    const totalD  = Math.floor(totalH / 24);
    if (totalD >= 30) {
        const mo = Math.floor(totalD / 30);
        const rd = totalD % 30;
        return rd > 0 ? `${mo} mo ${rd} d` : `${mo} mo`;
    }
    if (totalD >= 1) {
        const rh = totalH % 24;
        return rh > 0 ? `${totalD} d ${rh} hr` : `${totalD} d`;
    }
    const h = totalH;
    const m = safeMin % 60;
    return h > 0 ? `${h} hr ${m} min` : `${m} min`;
}

// "Resets in 2 mo 5 d" / "Resets in 1 d 6 hr" / "Resets in 3 hr 54 min" / "Resets in 42 min"
function humanUntil(iso) {
    if (!iso) return '';
    const ms = new Date(iso) - new Date();
    if (!Number.isFinite(ms)) return '';
    if (ms <= 0) return 'resetting soon';
    const totalMin = Math.floor(ms / 60_000);
    return `Resets in ${formatDurationMin(totalMin)}`;
}

// ── burn-rate projection ─────────────────────────────────────────────────────

const HISTORY_WINDOW_MIN  = 20;   // recent-rate lookback
const HISTORY_MAX_SAMPLES = 2000; // per-limit cap
const HISTORY_MAX_AGE_MS  = 8 * 24 * 60 * 60 * 1000;
const ROLLOVER_DROP_PCT   = 15;   // a drop this large means a new period started

// Stable id for a descriptor so its samples accumulate across polls.
function historyKey(item) {
    if (item.group === 'session') return 'session';
    if (item.group === 'weekly')
        return item.scoped ? `weekly:scoped:${item.label}` : 'weekly:all';
    return `${item.group}:${item.kind ?? item.label}`;
}

// Append a sample for `key`, starting a fresh bucket whenever the period
// clearly rolled over (percent dropped sharply, or resets_at moved).
function recordSample(history, key, percent, resetsAt, now) {
    let bucket = history.get(key);
    if (!bucket) {
        bucket = [];
        history.set(key, bucket);
    }

    const last = bucket[bucket.length - 1];
    const rolledOver = last && (
        percent < last.percent - ROLLOVER_DROP_PCT ||
        (resetsAt != null && last.resets_at != null && resetsAt !== last.resets_at)
    );
    if (rolledOver) bucket.length = 0;

    bucket.push({ t: now, percent, resets_at: resetsAt });

    const cutoff = now - HISTORY_MAX_AGE_MS;
    while (bucket.length && bucket[0].t < cutoff) bucket.shift();
    while (bucket.length > HISTORY_MAX_SAMPLES) bucket.shift();
}

// Percentage-points-per-minute over the whole recorded period, and over just
// the last HISTORY_WINDOW_MIN minutes (the more responsive of the two).
function computeRates(history) {
    if (!Array.isArray(history) || history.length < 2)
        return { recentRatePerMin: null, periodRatePerMin: null };

    const first = history[0];
    const last  = history[history.length - 1];
    const periodSpanMin = (last.t - first.t) / 60_000;
    const periodRatePerMin = periodSpanMin > 0
        ? (last.percent - first.percent) / periodSpanMin
        : null;

    const windowStart   = last.t - HISTORY_WINDOW_MIN * 60_000;
    const windowSamples = history.filter((s) => s.t >= windowStart);
    let recentRatePerMin = null;
    if (windowSamples.length >= 2) {
        const spanMin = (last.t - windowSamples[0].t) / 60_000;
        if (spanMin >= 2)
            recentRatePerMin = (last.percent - windowSamples[0].percent) / spanMin;
    }

    return { recentRatePerMin, periodRatePerMin };
}

function projectMinutesToExhaustion(percent, ratePerMin) {
    if (!Number.isFinite(ratePerMin) || ratePerMin <= 0) return Infinity;
    return Math.max(0, (100 - percent) / ratePerMin);
}

// "Will run out in 55 min (speeding up)" / "On pace — lasts until reset" /
// "Steady — should last until reset" / "Gathering usage data…"
function burnRateMessage(item, history) {
    if (!Number.isFinite(item?.percent)) return 'Gathering usage data…';

    const { recentRatePerMin, periodRatePerMin } = computeRates(history);
    const effectiveRate = recentRatePerMin ?? periodRatePerMin ?? null;
    if (effectiveRate === null) return 'Gathering usage data…';

    const minsToExhaust = projectMinutesToExhaustion(item.percent, effectiveRate);

    let minsToReset = null;
    if (item.resets_at) {
        const ms = new Date(item.resets_at) - new Date();
        if (Number.isFinite(ms)) minsToReset = ms / 60_000;
    }

    let message;
    if (minsToExhaust === Infinity) {
        message = minsToReset !== null ? 'Steady — should last until reset' : 'Steady pace';
    } else if (minsToReset !== null && minsToExhaust >= minsToReset) {
        message = 'On pace — lasts until reset';
    } else {
        message = `Will run out in ${formatDurationMin(Math.round(minsToExhaust))}`;
    }

    if (recentRatePerMin != null && periodRatePerMin != null && periodRatePerMin > 0) {
        const ratio = recentRatePerMin / periodRatePerMin;
        if (ratio > 1.25) message += ' (speeding up)';
        else if (ratio < 0.75) message += ' (slowing down)';
    }

    return message;
}

// Prefer the structured `spend.used` block; fall back to the legacy
// `extra_usage.used_credits` field (both are minor-unit amounts, e.g. cents).
function spentAmountText(d) {
    const spendUsed = d?.spend?.used;
    if (spendUsed && Number.isFinite(spendUsed.amount_minor))
        return formatMoney(spendUsed.amount_minor, spendUsed.exponent, spendUsed.currency);

    const extra = d?.extra_usage;
    if (extra && Number.isFinite(extra.used_credits))
        return formatMoney(extra.used_credits, extra.decimal_places, extra.currency);

    return null;
}

// ── promotional boosts ───────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Temporary limit promotions are absent from every usage API — neither the
// Claude Code OAuth endpoint nor claude.ai's own returns them, so they are
// declared by hand in usage-boosts.json instead.
// Accepts a bare array or {"boosts": [...]}; entries whose `ends_at` has
// passed are dropped, so a finished promotion disappears on its own.
// An entry with no parsable `ends_at` is treated as open-ended.
function readBoosts() {
    const raw  = readJson(BOOSTS_PATH);
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.boosts) ? raw.boosts : []);
    const now  = Date.now();

    return list
        .filter((entry) => entry && typeof entry === 'object')
        .map((entry) => ({
            label:   String(entry.label ?? 'Usage'),
            percent: Number.isFinite(entry.boost_percent) ? entry.boost_percent : null,
            ends_at: entry.ends_at ?? null,
            note:    entry.note ? String(entry.note) : '',
        }))
        .filter((boost) => {
            const end = boost.ends_at ? new Date(boost.ends_at).getTime() : NaN;
            return Number.isFinite(end) ? end > now : true;
        });
}

function boostPercentText(boost) {
    return Number.isFinite(boost?.percent) ? `+${Math.round(boost.percent)}%` : '';
}

// "19 Aug"
function formatEndDate(iso) {
    const date = iso ? new Date(iso) : null;
    if (!date || !Number.isFinite(date.getTime())) return '';
    return `${date.getDate()} ${MONTHS[date.getMonth()]}`;
}

// "Ends in 16 d · 19 Aug" (plus the entry's own note, when present)
function boostSubtitle(boost) {
    const parts = [];
    const ms    = boost?.ends_at ? new Date(boost.ends_at) - new Date() : NaN;
    if (Number.isFinite(ms)) {
        parts.push(ms <= 0
            ? 'ending now'
            : `Ends in ${formatDurationMin(Math.floor(ms / 60_000))}`);
        const day = formatEndDate(boost.ends_at);
        if (day) parts.push(day);
    }
    if (boost?.note) parts.push(boost.note);
    return parts.join(' · ');
}


function timeAgo(date) {
    if (!date) return 'never';
    const s = Math.round((new Date() - date) / 1000);
    if (s < 15) return 'just now';
    if (s < 60) return `${s} sec ago`;
    return `${Math.round(s / 60)} min ago`;
}

// ── extension ─────────────────────────────────────────────────────────────────

// "8 Jul 2026"
function formatDay(date) {
    return `${date.getDate()} ${MONTH_NAMES[date.getMonth()].slice(0, 3)} ${date.getFullYear()}`;
}

function panelLabel(styleClass, text = '') {
    return new St.Label({
        text,
        style_class: `aiu-panel-mono ${styleClass}`,
        y_align: Clutter.ActorAlign.CENTER,
    });
}

export default class AiUsageExtension extends Extension {
    enable() {
        this._timer        = null;
        this._tokenTimer   = null;
        this._monitor      = null;
        this._monitorId    = null;
        this._data         = null;
        this._fetchedAt    = null;
        this._history      = new Map();
        this._tab          = TAB_LIMITS;
        // null means every tool together, which only the tokens tab offers.
        this._provider     = PROVIDER_CLAUDE;
        this._activityDays = ACTIVITY_PERIODS[1];
        this._providerData = null;
        this._providerTimer = null;
        this._providerFetching = false;
        this._strip        = null;
        this._tokenIndex   = null;
        this._tokenScanning = false;
        this._tokenError   = null;
        this._cancellable  = new Gio.Cancellable();
        this._scriptProcs   = new Set();
        this._cycleCalendar = new CycleCalendar();
        this._calendar     = new TokenCalendar({
            onExport: (gran) => this._exportTokens(gran),
            onRescan: () => this._scanTokens(),
            onFilter: () => this._updateTokenStatus(),
        });

        // Panel button — mirrors system-monitor-next pattern:
        // add to panel first, then attach children
        this._tray = new PanelMenu.Button(0.0);
        // The popup's left edge sits on the button's left edge; centring a wide
        // popup on the button clamps it against the screen edge instead.
        this._tray.menu.actor.setSourceAlignment(0.0);
        // Add to the right end of the left box so the clock stays centered
        Main.panel._addToPanelBox('claude-usage', this._tray, -1, Main.panel._leftBox);

        const box = new St.BoxLayout({
            style: `spacing: ${PANEL_CHIP_SPACING}px;`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._tray.add_child(box);

        box.add_child(makeClaudeIcon(22));

        this._panelBar = makePanelBar(48, 6, PANEL_BAR_SEGMENTS);
        box.add_child(this._panelBar);

        this._sessionLabel        = panelLabel('', '…');
        this._timeLabel           = panelLabel('');
        this._sessionTokensLabel  = panelLabel('aiu-panel-tokens');
        this._groupSeparator      = panelLabel('', '·');
        this._weeklyLabel         = panelLabel('');
        this._weeklyTimeLabel     = panelLabel('');
        for (const actor of [this._sessionLabel, this._timeLabel, this._sessionTokensLabel,
            this._groupSeparator, this._weeklyLabel, this._weeklyTimeLabel])
            box.add_child(actor);

        // Promotional boost chip — stays hidden while no boost is active
        this._boostBox = new St.BoxLayout({ style: 'spacing: 4px; margin-left: 5px;', y_align: Clutter.ActorAlign.CENTER });
        this._boostBox.add_child(makeBoltIcon(13));
        // Countdown stays grey like the other two, so only the bolt carries
        // the accent colour
        this._boostTimeLabel = panelLabel('');
        this._boostTimeLabel.style = 'font-size: 13px; color: #aaaaaa;';
        this._boostBox.add_child(this._boostTimeLabel);
        this._boostBox.visible = false;
        box.add_child(this._boostBox);

        // The panel gives the left box only half of what the clock leaves, so
        // the chip gives up these parts, in this order, rather than let the
        // panel ellipsize its digits.
        this._sheddable = [this._panelBar, this._sessionTokensLabel];
        this._shed = new Set();
        this._fitLaterId = 0;
        for (const panelBox of [Main.panel._leftBox, Main.panel._centerBox])
            panelBox.connectObject('notify::allocation', () => this._queueFit(), this);

        this._tray.menu.actor.add_style_class_name('aiu-boxpointer');
        this._tray.menu.box.add_style_class_name('aiu-menu-box');

        // Create the menu item once; rebuild its content on each open
        this._menuItem = new PopupMenu.PopupBaseMenuItem({ reactive: false, can_focus: false });
        this._menuRoot = vbox('aiu-root');
        this._menuItem.add_child(this._menuRoot);
        this._tray.menu.addMenuItem(this._menuItem);

        Main.panel.menuManager.addMenu(this._tray.menu);
        this._tray.menu.connect('open-state-changed', (_m, open) => {
            if (!open) return;
            this._provider = PROVIDER_CLAUDE;
            this._buildPopup();
            this._fetchProvidersIfOlder(PROVIDER_FETCH_ON_OPEN_AFTER);
        });

        this._refresh();
        this._timer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_INTERVAL, () => {
            this._refresh();
            return GLib.SOURCE_CONTINUE;
        });

        this._loadTokenStats();
        this._scanTokens();
        this._tokenTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, TOKEN_SCAN_INTERVAL, () => {
            this._scanTokens();
            return GLib.SOURCE_CONTINUE;
        });

        this._loadProviderLimits(() => this._fetchProvidersIfOlder(PROVIDER_FETCH_INTERVAL));
        this._providerTimer = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, PROVIDER_FETCH_INTERVAL, () => {
            this._fetchProviders();
            return GLib.SOURCE_CONTINUE;
        });

        // The poll only bounds how stale the display can get; the monitor makes
        // a new fetch show up at once, which is what matters at a reset.
        this._monitor = Gio.File.new_for_path(USAGE_PATH)
            .monitor_file(Gio.FileMonitorFlags.NONE, null);
        this._monitorId = this._monitor.connect('changed', (_m, _f, _o, event) => {
            if (event === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                event === Gio.FileMonitorEvent.CREATED ||
                event === Gio.FileMonitorEvent.RENAMED) {
                this._refresh();
                this._rebuildLimitsIfOpen();
            }
        });
    }

    // Rebuilding the tokens tab on every usage.json write would reset the
    // hovered cell, so only the limits tab follows the fetcher live.
    _rebuildLimitsIfOpen() {
        if (!this._tray?.menu?.isOpen) return;
        if (this._tab === TAB_LIMITS && this._provider === PROVIDER_CLAUDE) this._buildPopup();
        else this._fillStrip();
    }

    _rebuildProviderIfOpen() {
        if (!this._tray?.menu?.isOpen) return;
        if (this._tab === TAB_LIMITS && this._provider !== PROVIDER_CLAUDE) this._buildPopup();
        else this._fillStrip();
    }

    // ── data refresh ───────────────────────────────────────────────────────

    // Boosts live in their own file, so the chip updates even when usage data
    // is missing.
    _updateBoostChip() {
        if (!this._boostBox) return;

        const primary = readBoosts()[0] ?? null;
        this._boostBox.visible = primary !== null;

        const left = primary ? compactUntil(primary.ends_at) : '';
        this._boostTimeLabel.set_text(left);
    }

    // Tokens spent in the current session window, from local transcripts
    // only; hidden until the first scan lands.
    _updateTokenLabels() {
        if (!this._sessionTokensLabel) return;
        const limits = this._data ? normalizeLimits(this._data) : [];
        const show = (actor, item) => {
            const cycle = item ? this._tokenIndex?.currentCycle(item.limitId) : null;
            actor.set_text(cycle ? `· Σ${formatTokens(sumTokens(cycle.tokens))}` : '');
        };
        show(this._sessionTokensLabel, limits.find((l) => l.group === 'session'));
        this._syncSheddable();
        this._queueFit();
    }

    // ── panel width ────────────────────────────────────────────────────────

    _isWanted(part) {
        return part !== this._sessionTokensLabel || part.get_text() !== '';
    }

    _syncSheddable() {
        for (const part of this._sheddable)
            part.visible = this._isWanted(part) && !this._shed.has(part);
    }

    // Runs before the frame is drawn, so no frame shows squeezed digits.
    _queueFit() {
        if (this._fitLaterId || !this._tray) return;
        this._fitLaterId = global.compositor.get_laters().add(
            Meta.LaterType.BEFORE_REDRAW,
            () => {
                this._fitLaterId = 0;
                this._fitToPanel();
                return GLib.SOURCE_REMOVE;
            });
    }

    _fitToPanel() {
        if (!this._tray) return;
        // The panel hands the left box floor(side width) and starts the centre
        // box at ceil(side width), hence the pixel.
        const budget = Main.panel._centerBox.x - 1;
        if (budget <= 0) return;

        const [, natural] = Main.panel._leftBox.get_preferred_width(-1);
        const parts = this._sheddable.filter((part) => this._isWanted(part));
        const shown = planPanelFit(budget - Math.ceil(natural), parts.map((part) => ({
            width: part.get_preferred_width(-1)[1] + PANEL_CHIP_SPACING,
            shown: !this._shed.has(part),
        })));
        parts.forEach((part, i) => {
            if (shown[i]) this._shed.delete(part);
            else this._shed.add(part);
        });
        this._syncSheddable();
    }

    _refresh() {
        this._updateBoostChip();

        const d = readJson(USAGE_PATH);
        if (d) {
            this._data      = d;
            this._fetchedAt = fileMtime(USAGE_PATH) ?? new Date();
        }

        if (!this._data) {
            this._panelBar._pct = 0;
            this._panelBar.queue_repaint();
            this._sessionLabel.set_text('—');
            this._sessionLabel.set_style('font-size: 14px; color: #444444;');
            this._timeLabel.set_text('');
            this._groupSeparator.visible = false;
            this._weeklyLabel.set_text('');
            this._weeklyTimeLabel.set_text('');
            this._updateTokenLabels();
            return;
        }

        const limits = normalizeLimits(this._data);
        const now    = Date.now();
        for (const item of limits) {
            if (Number.isFinite(item.percent))
                recordSample(this._history, historyKey(item), item.percent, item.resets_at, now);
        }

        const sessionItem  = limits.find((l) => l.group === 'session');
        const allModels    = limits.find((l) => l.group === 'weekly' && !l.scoped);

        const session = sessionItem?.percent ?? null;
        const weekly  = allModels?.percent ?? null;
        const safe    = Math.min(100, Math.max(0, session ?? 0));
        const color   = severityColor(session ?? 0);

        this._panelBar._pct = safe;
        this._panelBar.queue_repaint();

        this._sessionLabel.set_text(fmt(session));
        this._sessionLabel.set_style(`font-size: 14px; font-weight: bold; color: ${color};`);

        const t = compactUntil(sessionItem?.resets_at);
        this._timeLabel.set_text(t ? `· ${t}` : '');
        this._timeLabel.set_style('font-size: 13px; color: #8a97ab;');

        this._groupSeparator.visible = Boolean(allModels);
        this._groupSeparator.set_style('font-size: 13px; color: #8a97ab;');

        this._weeklyLabel.set_text(allModels ? fmt(weekly) : '');
        this._weeklyLabel.set_style(`font-size: 14px; font-weight: bold; color: ${severityColor(weekly ?? 0)};`);

        const tw = compactUntil(allModels?.resets_at);
        this._weeklyTimeLabel.set_text(tw ? `· ${tw}` : '');
        this._weeklyTimeLabel.set_style('font-size: 13px; color: #8a97ab;');

        this._updateTokenLabels();
    }

    // ── token statistics ───────────────────────────────────────────────────

    // Parsing gigabytes of transcripts must never block the compositor, so it
    // runs in a niced child process that writes a small pre-aggregated JSON.
    _runScript(name, args, onDone) {
        const python = GLib.find_program_in_path('python3');
        if (!python) {
            onDone(false, 'python3 not found');
            return;
        }
        const script = GLib.build_filenamev([this.path, name]);
        // Bound to this enable() cycle: after disable() the callback must not
        // touch the state of a later enable().
        const cancellable = this._cancellable;
        let proc;
        try {
            proc = Gio.Subprocess.new(['nice', '-n', '15', python, script, ...args],
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            onDone(false, e.message);
            return;
        }
        this._scriptProcs.add(proc);
        proc.communicate_utf8_async(null, cancellable, (source, result) => {
            this._scriptProcs?.delete(source);
            let ok = false;
            let output = '';
            try {
                const [, stdout, stderr] = source.communicate_utf8_finish(result);
                ok = source.get_successful();
                output = ok ? (stdout ?? '') : (stderr ?? '');
            } catch (e) {
                output = e.message;
            }
            if (cancellable.is_cancelled()) return;
            onDone(ok, output.trim().split('\n').pop() ?? '');
        });
    }

    _loadTokenStats(onLoaded = null) {
        const cancellable = this._cancellable;
        Gio.File.new_for_path(TOKEN_STATS_PATH).load_contents_async(cancellable, (file, result) => {
            if (cancellable.is_cancelled()) return;
            try {
                const [, bytes] = file.load_contents_finish(result);
                const raw = JSON.parse(new TextDecoder().decode(bytes));
                if (raw?.hours) this._tokenIndex = new TokenIndex(raw);
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    this._tokenError = `bad stats file: ${e.message}`;
            }
            this._applyTokenStats();
            onLoaded?.();
        });
    }

    _applyTokenStats() {
        this._updateTokenLabels();
        if (this._tray?.menu?.isOpen && this._tab === TAB_TOKENS)
            this._calendar.setIndex(this._tokenIndex);
        this._updateTokenStatus();
        // The limits tab shows per-percent rates and cycles from the same index.
        if (this._provider === PROVIDER_CLAUDE) this._rebuildLimitsIfOpen();
        else this._rebuildProviderIfOpen();
    }

    _updateTokenStatus() {
        const index = this._calendar.index ?? this._tokenIndex;
        if (this._tokenScanning) {
            this._calendar.setStatus('SCANNING TRANSCRIPTS…');
        } else if (this._tokenError) {
            this._calendar.setStatus(`SCAN FAILED · ${this._tokenError}`, true);
        } else if (index) {
            const since = index.firstDate ? ` since ${formatDay(index.firstDate)}` : '';
            this._calendar.setStatus(
                `${formatCount(index.messageCount)} responses${since} · synced ${timeAgo(index.generatedAt)}`);
        }
    }

    _scanTokens() {
        if (this._tokenScanning) return;
        this._tokenScanning = true;
        this._updateTokenStatus();
        this._runScript(TOKEN_SCRIPT_NAME, [], (ok, message) => {
            this._tokenScanning = false;
            this._tokenError = ok ? null : (message || 'unknown error');
            this._loadTokenStats();
        });
    }

    _exportTokens(granularity) {
        if (!this._tokenIndex) {
            this._calendar.setStatus('NOTHING TO EXPORT YET');
            return;
        }
        const dir = GLib.get_user_special_dir(GLib.UserDirectory.DIRECTORY_DOWNLOAD) ?? HOME;
        const stamp = GLib.DateTime.new_now_local().format('%Y%m%d-%H%M%S');
        // Weekly cycles always cover every Claude model.
        const models = granularity === 'cycle' ? null : this._calendar.exportModels;
        const scope = models ? `-${this._calendar.filterName}` : '';
        const path = GLib.build_filenamev([dir, `ai-tokens-${granularity}${scope}-${stamp}.csv`]);
        const shown = path.startsWith(HOME) ? `~${path.slice(HOME.length)}` : path;

        const args = ['--csv', path, '--granularity', granularity,
            // No model has an empty name, so an empty filter exports an empty table.
            ...(models?.length === 0 ? [''] : models ?? []).flatMap((model) => ['--only', model])];

        this._calendar.setStatus(`EXPORTING ${granularity.toUpperCase()}…`);
        this._runScript(TOKEN_SCRIPT_NAME, args, (ok, message) => {
            if (ok) {
                this._calendar.setStatus(`SAVED → ${shown}`);
                Main.notify('AI Usage Limits', `Token usage (${granularity}) exported to ${shown}`);
                this._loadTokenStats(() => this._calendar.setStatus(`SAVED → ${shown}`));
            } else {
                this._calendar.setStatus(`EXPORT FAILED · ${message}`, true);
            }
        });
    }

    // ── Codex and Antigravity limits ───────────────────────────────────────

    _loadProviderLimits(onLoaded = null) {
        const cancellable = this._cancellable;
        Gio.File.new_for_path(PROVIDER_LIMITS_PATH).load_contents_async(cancellable, (file, result) => {
            if (cancellable.is_cancelled()) return;
            try {
                const [, bytes] = file.load_contents_finish(result);
                this._providerData = JSON.parse(new TextDecoder().decode(bytes));
                this._recordProviderSamples();
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    console.warn(`ai-usage: cannot read ${PROVIDER_LIMITS_PATH}: ${e.message}`);
            }
            this._rebuildProviderIfOpen();
            onLoaded?.();
        });
    }

    _recordProviderSamples() {
        for (const { key } of PROVIDERS) {
            const reading = this._providerData?.[key];
            if (!reading?.fetched_at || reading.error) continue;
            for (const item of limitGroups(key, reading).flatMap((group) => group.items)) {
                const time = reading.fetched_at * 1000;
                if (!Number.isFinite(item.percent) || this._history.get(item.key)?.at(-1)?.t === time) continue;
                // An untouched window reports "now + its length" as the reset, which
                // moves with every reading and would look like a new period each time.
                recordSample(this._history, item.key, item.percent, item.percent > 0 ? item.resets_at : null, time);
            }
        }
    }

    _fetchProviders() {
        if (this._providerFetching) return;
        this._providerFetching = true;
        this._runScript(PROVIDER_SCRIPT_NAME, [], (ok, message) => {
            this._providerFetching = false;
            if (!ok) console.warn(`ai-usage: ${PROVIDER_SCRIPT_NAME} failed: ${message}`);
            this._loadProviderLimits();
        });
    }

    _fetchProvidersIfOlder(seconds) {
        const newest = Math.max(0, ...Object.values(this._providerData ?? {})
            .map((reading) => reading?.fetched_at ?? 0));
        if (Date.now() / 1000 - newest > seconds) this._fetchProviders();
    }

    // ── popup ──────────────────────────────────────────────────────────────

    _buildHeader() {
        const header = hbox('aiu-header');
        const icon = makeClaudeIcon(20);
        header.add_child(icon);

        const title = hbox('', { style: 'spacing: 0;', y_align: Clutter.ActorAlign.CENTER });
        title.add_child(label('AI', 'aiu-title'));
        title.add_child(label('//', 'aiu-title-slash'));
        title.add_child(label('USAGE', 'aiu-title'));
        header.add_child(title);
        if (this._provider === PROVIDER_CLAUDE)
            header.add_child(label('TEAM', 'aiu-tag', { y_align: Clutter.ActorAlign.CENTER }));

        // Equal fixed-width sides keep the tabs at the true centre of the popup
        // whatever the width of the title.
        const bar = hbox('', { x_expand: true });
        header.width = HEADER_SIDE_WIDTH;
        bar.add_child(header);

        const tabs = hbox('aiu-tabs', {
            x_expand: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        for (const [key, text] of [[TAB_LIMITS, 'LIMITS'], [TAB_TOKENS, 'TOKENS']]) {
            const tab = new St.Button({
                label: text,
                style_class: `aiu-tab${this._tab === key ? ' aiu-tab-active' : ''}`,
                can_focus: true,
                track_hover: true,
            });
            tab.connect('clicked', () => {
                if (this._tab === key) return;
                this._tab = key;
                if (key === TAB_LIMITS) this._provider ??= PROVIDER_CLAUDE;
                this._buildPopup();
            });
            tabs.add_child(tab);
        }
        bar.add_child(tabs);
        bar.add_child(new St.Widget({ width: HEADER_SIDE_WIDTH }));
        return bar;
    }

    _buildPopup() {
        const calendarActor = this._calendar?.actor;
        calendarActor?.get_parent()?.remove_child(calendarActor);
        // Reuse the permanent menu item — only clear and refill its inner container
        this._menuRoot.destroy_all_children();
        const root = this._menuRoot;

        root.add_child(this._buildHeader());
        root.add_child(new St.Widget({ style_class: 'aiu-scanline', x_expand: true }));

        this._strip = hbox('aiu-strip', { x_expand: true });
        this._strip.connect('destroy', (actor) => {
            if (this._strip === actor) this._strip = null;
        });
        root.add_child(this._strip);
        this._fillStrip();

        if (this._tab === TAB_TOKENS) {
            root.add_child(calendarActor);
            this._calendar.setSource(this._provider);
            this._calendar.setIndex(this._tokenIndex);
            this._updateTokenStatus();
            const ageSec = this._tokenIndex?.generatedAt
                ? (Date.now() - this._tokenIndex.generatedAt.getTime()) / 1000 : Infinity;
            if (ageSec > TOKEN_SCAN_ON_OPEN_AFTER) this._scanTokens();
            return;
        }

        if (this._provider === PROVIDER_CLAUDE) this._buildLimits(root);
        else this._buildProviderLimits(root);
    }

    // ── provider switch ────────────────────────────────────────────────────

    // A tool nobody installed and nobody used stays out of the way.
    _visibleProviders() {
        const used = new Set(this._tokenIndex?.sources() ?? []);
        return PROVIDERS.filter(({ key }) =>
            key === PROVIDER_CLAUDE || used.has(key) || this._providerData?.[key]?.installed);
    }

    _limitItems(provider) {
        if (provider === PROVIDER_CLAUDE) return this._data ? normalizeLimits(this._data) : [];
        return limitGroups(provider, this._providerData?.[provider]).flatMap((group) => group.items);
    }

    _limitCard(provider) {
        const items = this._limitItems(provider);
        const worst = tightestLimit(items);
        if (worst) {
            const until = worst.percent > 0 ? compactUntil(worst.resets_at) : '';
            const reset = until === '↺' ? ' · resetting' : until ? ` · resets in ${until}` : '';
            const window = worst.group === 'session' ? '5-HOUR' : worst.group.toUpperCase();
            return {
                value: fmt(worst.percent),
                percent: worst.percent,
                note: worst.percent > 0 ? `${window}${reset}` : 'NOTHING USED',
            };
        }
        const reading = this._providerData?.[provider];
        if (provider === PROVIDER_CODEX && reading?.plan) {
            const week = seriesTotal(accountSeries(reading.daily, 7));
            return { value: formatTokens(week), percent: null, note: 'TOKENS IN 7 DAYS' };
        }
        return { value: '—', percent: null, note: this._providerFetching ? 'LOADING…' : 'NO READING' };
    }

    _tokenCard(provider) {
        const month = indexSeries(this._tokenIndex?.filtered(provider), ACTIVITY_PERIODS[1]);
        return { value: formatTokens(seriesTotal(month)), percent: null, note: 'TOKENS IN 30 DAYS' };
    }

    _fillStrip() {
        if (!this._strip) return;
        const providers = this._visibleProviders();
        this._strip.visible = providers.length > 1;
        const describe = this._tab === TAB_TOKENS
            ? (key) => this._tokenCard(key) : (key) => this._limitCard(key);
        const cards = providers.map(({ key, label: name }) => ({ key, name, ...describe(key) }));
        if (this._tab === TAB_TOKENS) cards.push({ key: null, name: 'ALL TOOLS', ...describe(null) });
        buildProviderStrip(this._strip, cards, this._provider, (key) => {
            if (this._provider === key) return;
            this._provider = key;
            this._buildPopup();
        });
    }

    // ── Codex and Antigravity screens ──────────────────────────────────────

    _buildProviderLimits(root) {
        const provider = this._provider;
        const reading = this._providerData?.[provider];
        if (reading?.fetched_at) {
            if (provider === PROVIDER_CODEX) this._buildCodexPlan(root, reading);
            this._buildLimitGroups(root, provider, reading);
        } else {
            root.add_child(label(
                this._providerFetching ? 'READING LIMITS…' : `NO SIGNAL — ${reading?.error ?? 'no reading yet'}`,
                'aiu-muted', { style: 'margin-bottom: 14px;' }));
        }
        root.add_child(divider());
        this._buildProviderActivity(root, provider, reading);
        root.add_child(divider());
        root.add_child(this._buildProviderFooter(reading));
    }

    _buildCodexPlan(root, reading) {
        root.add_child(label('PLAN', 'aiu-section'));
        const row = hbox('aiu-row');
        const left = vbox('', { x_expand: true });
        left.add_child(label(planName(reading.plan), 'aiu-row-title'));
        const windows = reading.limits?.length > 0;
        left.add_child(label(windows
            ? 'Limits below reset on their own; credits cover what goes beyond them'
            : 'This plan has no 5-hour or weekly window: usage is paid with workspace credits', 'aiu-row-sub'));
        row.add_child(left);

        const { available, unlimited, balance } = reading.credits ?? {};
        const [text, style] = reading.blocked ? ['LIMIT REACHED', 'aiu-state-bad']
            : unlimited ? ['UNLIMITED', 'aiu-state-good']
                : balance ? [`${balance} CREDITS`, 'aiu-state-good']
                    : available ? ['CREDITS AVAILABLE', 'aiu-state-good'] : ['NO CREDITS', 'aiu-state-dim'];
        row.add_child(label(text, `aiu-state ${style}`, { y_align: Clutter.ActorAlign.CENTER }));
        root.add_child(row);

        const cap = reading.spend_cap;
        if (cap && Number.isFinite(cap.percent)) {
            const resets = Number.isFinite(cap.resets_at) ? humanUntil(new Date(cap.resets_at * 1000).toISOString()) : '';
            root.add_child(progressRow('Spend cap',
                [`${cap.used} of ${cap.limit} ${cap.unit}`, resets].filter(Boolean).join(' · '), cap.percent));
        }
    }

    _buildLimitGroups(root, provider, reading) {
        for (const { scope, models, items } of limitGroups(provider, reading)) {
            root.add_child(label((scope || 'Limits').toUpperCase(), 'aiu-section',
                models ? { style: 'margin-bottom: 2px;' } : {}));
            if (models) root.add_child(label(models, 'aiu-muted', { style: 'margin-bottom: 12px;' }));
            for (const item of items)
                root.add_child(progressRow(item.label, this._providerLimitNote(provider, item, reading.fetched_at), item.percent));
        }
    }

    _providerLimitNote(provider, item, readAt) {
        if (item.percent === 0) return 'Nothing used, the full quota is available';
        const lines = [[humanUntil(item.resets_at), burnRateMessage(item, this._history.get(item.key) ?? [])]
            .filter(Boolean).join(' · ')];
        if (provider === PROVIDER_AGY && item.resets_at && item.minutes && this._tokenIndex) {
            // Up to the reading the percentage comes from, not up to now.
            const reset = new Date(item.resets_at).getTime();
            const end = new Date(Math.min(reset, readAt * 1000));
            const total = this._tokenIndex.filtered(provider)
                .tokensBetween(new Date(reset - item.minutes * 60_000), end, (model) => agyLimitCovers(item.id, model));
            const rate = tokensPerPercent(total, item.percent);
            if (rate !== null && total > 0)
                lines.push(`≈ ${formatTokens(rate)} tokens per 1% · ${formatTokens(total)} this cycle`);
        }
        return lines.join('\n');
    }

    _buildProviderActivity(root, provider, reading) {
        const index = this._tokenIndex?.filtered(provider) ?? null;
        // Codex reports the whole account; Antigravity has only local records.
        const account = provider === PROVIDER_CODEX && reading?.daily?.length > 0;
        const series = (days) => (account ? accountSeries(reading.daily, days) : indexSeries(index, days));
        const longest = series(ACTIVITY_PERIODS[1]);
        const allTime = account ? reading.lifetime_tokens : index?.all.total;

        root.add_child(buildActivity({
            totals: [
                ['TODAY', seriesTotal(longest, 1)],
                ['LAST 7 DAYS', seriesTotal(longest, 7)],
                ['LAST 30 DAYS', seriesTotal(longest)],
                [account ? 'LIFETIME' : 'ALL TIME', allTime ?? 0],
            ],
            series: series(this._activityDays),
            days: this._activityDays,
            scopeNote: account ? 'WHOLE ACCOUNT, EVERY DEVICE' : 'THIS MACHINE ONLY',
            models: index ? this._modelTotals(index, this._activityDays) : [],
            onDays: (days) => {
                this._activityDays = days;
                this._buildPopup();
            },
        }));
    }

    _modelTotals(index, days) {
        const today = new Date();
        return index.range(addDays(today, 1 - days), days).topModels(METRICS[0])
            .map(([key, tokens]) => [shortModelName(index.modelName(key)), tokens]);
    }

    _buildProviderFooter(reading) {
        const fetchedAt = reading?.fetched_at ? new Date(reading.fetched_at * 1000) : null;
        const stale = fetchedAt && (Date.now() - fetchedAt.getTime()) / 1000 > PROVIDER_STALE_AFTER;
        const problem = reading?.error ?? (stale ? 'reading is old' : null);
        const text = this._providerFetching ? 'SYNCING…'
            : `LAST SYNC ${timeAgo(fetchedAt).toUpperCase()}${problem ? ` · ${problem}` : ''}`;
        return this._footer(text, Boolean(problem) && !this._providerFetching, () => {
            this._fetchProviders();
            this._scanTokens();
            this._buildPopup();
        });
    }

    _footer(text, alert, onRefresh) {
        const footer = hbox('aiu-footer');
        footer.add_child(label(text, alert ? 'aiu-alert' : 'aiu-muted', { y_align: Clutter.ActorAlign.CENTER }));
        footer.add_child(new St.Widget({ x_expand: true }));
        const refreshBtn = new St.Button({
            label: '↻',
            style_class: 'aiu-icon-button',
            can_focus: true,
            track_hover: true,
        });
        refreshBtn.connect('clicked', onRefresh);
        footer.add_child(refreshBtn);
        return footer;
    }

    _buildLimits(root) {
        // ── Temporary boosts ──────────────────────────────────────────────
        const boosts = readBoosts();
        if (boosts.length > 0) {
            const boostHeading = hbox('', { style: 'spacing: 8px;' });
            boostHeading.add_child(makeBoltIcon(14));
            boostHeading.add_child(label('TEMPORARY BOOSTS', 'aiu-section',
                { style: `color: ${BOOST_COLOR};`, x_expand: true }));
            root.add_child(boostHeading);

            for (const boost of boosts) {
                const row = hbox('aiu-row');

                const left = vbox('', { x_expand: true });
                left.add_child(label(boost.label, 'aiu-row-title'));
                const subtitle = boostSubtitle(boost);
                if (subtitle)
                    left.add_child(label(subtitle, 'aiu-row-sub'));
                row.add_child(left);

                const pct = boostPercentText(boost);
                if (pct)
                    row.add_child(label(pct, 'aiu-boost-value', { y_align: Clutter.ActorAlign.CENTER }));

                root.add_child(row);
            }

            root.add_child(label(
                "When each promotion ends, limits return to your plan's standard amounts.",
                'aiu-muted', { style: 'margin-bottom: 14px;' }));
            root.add_child(divider());
        }

        const d = this._data;
        if (!d) {
            root.add_child(label('NO SIGNAL — waiting for fetch-usage.sh', 'aiu-muted'));
            return;
        }

        const limits = normalizeLimits(d);

        // ── Extra usage spend ────────────────────────────────────────────
        const spentText = spentAmountText(d);
        if (spentText) {
            const spendRow = hbox('aiu-row');
            const spendLeft = vbox('', { x_expand: true });
            spendLeft.add_child(label('Extra usage spend', 'aiu-row-title'));
            spendLeft.add_child(label('Charged beyond your plan limits this cycle', 'aiu-row-sub'));
            spendRow.add_child(spendLeft);
            spendRow.add_child(label(spentText, 'aiu-money', { y_align: Clutter.ActorAlign.CENTER }));
            root.add_child(spendRow);
            root.add_child(divider());
        }

        // Group descriptors by `group`, preserving first-seen order,
        // then float the session group to the top.
        const byGroup = new Map();
        for (const item of limits) {
            const g = item.group ?? 'other';
            if (!byGroup.has(g)) byGroup.set(g, []);
            byGroup.get(g).push(item);
        }
        const seen = [...byGroup.keys()];
        const orderedGroups = [
            ...seen.filter((g) => g === 'session'),
            ...seen.filter((g) => g !== 'session'),
        ];

        for (const g of orderedGroups) {
            const items = byGroup.get(g);
            if (!items || items.length === 0) continue;

            root.add_child(label(sectionHeading(g).toUpperCase(), 'aiu-section'));

            for (const item of items) {
                const history = this._history.get(historyKey(item)) ?? [];
                const rate = this._tokensPerPercentText(item);
                root.add_child(progressRow(
                    item.label,
                    rate ? `${burnRateMessage(item, history)}\n${rate}` : burnRateMessage(item, history),
                    item.percent,
                ));
            }
        }

        this._buildCycles(root, boosts.length > 0);

        // ── Additional features ───────────────────────────────────────────
        if (d.daily_routines) {
            root.add_child(label('ADDITIONAL FEATURES', 'aiu-section aiu-section-magenta'));

            const used  = d.daily_routines.used  ?? 0;
            const limit = d.daily_routines.limit ?? 25;
            const pct   = limit > 0 ? (used / limit) * 100 : 0;
            root.add_child(progressRow(
                'Daily included routine runs',
                d.daily_routines.subtitle ?? '',
                pct,
                `${used} / ${limit}`,
            ));
        }

        // ── Footer ────────────────────────────────────────────────────────
        root.add_child(divider());

        const ageSec = this._fetchedAt
            ? (Date.now() - this._fetchedAt.getTime()) / 1000 : Infinity;
        const stale  = ageSec > STALE_AFTER;
        root.add_child(this._footer(
            `LAST SYNC ${timeAgo(this._fetchedAt).toUpperCase()}${stale ? ' · FETCHER STALLED' : ''}`,
            stale, () => {
                this._fetchNow();
                // Rebuild immediately so "Last updated" timestamp refreshes at once
                this._refresh();
                this._buildPopup();
            }));
    }

    // "≈ 47.9M tokens per 1% · 4.41B this cycle" — local transcripts only, so
    // usage from other machines or claude.ai makes the real figure higher.
    _tokensPerPercentText(item) {
        const cycle = this._tokenIndex?.currentCycle(item.limitId);
        if (!cycle) return '';
        const total = sumTokens(cycle.tokens);
        const rate = tokensPerPercent(total, item.percent);
        if (rate === null || total <= 0) return '';
        return `≈ ${formatTokens(rate)} tokens per 1% · ${formatTokens(total)} this cycle`;
    }

    _buildCycles(root, compact) {
        const calendar = this._cycleCalendar.build(this._tokenIndex, compact);
        if (calendar.get_n_children() === 0) return;
        root.add_child(calendar);
        root.add_child(label(
            'Tokens come from this machine only; percent is the latest reading of the cycle.',
            'aiu-muted', { style: 'margin: 6px 0 14px 0;' }));
    }

    _fetchNow() {
        try {
            const cancellable = this._cancellable;
            const proc = Gio.Subprocess.new(['/bin/bash', FETCH_SCRIPT], Gio.SubprocessFlags.NONE);
            proc.wait_async(cancellable, (source, result) => {
                try { source.wait_finish(result); } catch (_) {}
                if (cancellable.is_cancelled()) return;
                this._refresh();
                this._rebuildLimitsIfOpen();
            });
        } catch (_) {}
    }

    // ── cleanup ────────────────────────────────────────────────────────────

    disable() {
        for (const id of [this._timer, this._tokenTimer, this._providerTimer]) {
            if (id !== null) GLib.source_remove(id);
        }
        this._timer      = null;
        this._tokenTimer = null;
        this._providerTimer = null;
        this._cancellable?.cancel();
        this._cancellable = null;
        Main.panel._leftBox.disconnectObject(this);
        Main.panel._centerBox.disconnectObject(this);
        if (this._fitLaterId) global.compositor.get_laters().remove(this._fitLaterId);
        this._fitLaterId = 0;
        this._sheddable  = null;
        this._shed       = null;
        // A scan left running would keep writing the shared index after disable().
        // SIGTERM rather than SIGKILL lets provider-limits.py stop the tools it started.
        for (const proc of this._scriptProcs ?? []) proc.send_signal(SIGTERM);
        this._scriptProcs = null;
        if (this._monitor) {
            if (this._monitorId) this._monitor.disconnect(this._monitorId);
            this._monitor.cancel();
            this._monitor   = null;
            this._monitorId = null;
        }
        this._calendar?.destroy();
        this._calendar      = null;
        this._cycleCalendar = null;
        this._tray?.destroy();
        this._tray          = null;
        this._menuItem      = null;
        this._menuRoot      = null;
        this._strip         = null;
        this._providerData  = null;
        this._panelBar        = null;
        this._sessionLabel    = null;
        this._timeLabel       = null;
        this._groupSeparator  = null;
        this._weeklyLabel     = null;
        this._weeklyTimeLabel = null;
        this._boostBox        = null;
        this._boostTimeLabel  = null;
        this._sessionTokensLabel = null;
        this._tokenIndex      = null;
        this._data          = null;
        this._fetchedAt     = null;
        this._history       = null;
    }
}
