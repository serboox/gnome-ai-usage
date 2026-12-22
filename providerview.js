import St from 'gi://St';
import Clutter from 'gi://Clutter';

import { severityColor } from './colors.js';
import { ACTIVITY_PERIODS, chartCeiling } from './providers.js';
import { MONTH_NAMES, formatCount, formatTokens } from './tokens.js';
import { hbox, label, makeProviderIcon, vbox } from './widgets.js';

const CHART_WIDTH  = 900;
const CHART_HEIGHT = 96;
const CHART_GAP    = 3;
const CUT_MARK     = 4; // px, on top of a bar taller than the scale
const MIN_BAR      = 2; // px, so a quiet day differs from an empty one
const METER_WIDTH  = 320;
const MAX_MODELS   = 5;

const CENTER = { y_align: Clutter.ActorAlign.CENTER };

function shortDate(date) {
    return `${date.getDate()} ${MONTH_NAMES[date.getMonth()].slice(0, 3)}`;
}

function button(child, styleClass, onClick, props = {}) {
    const btn = new St.Button({ child, style_class: styleClass, can_focus: true, track_hover: true, ...props });
    btn.connect('clicked', () => onClick());
    return btn;
}

// ── provider switch ──────────────────────────────────────────────────────────

function stripCard(card, active, onSelect) {
    const row = hbox('aiu-provider-row', { x_expand: true });
    if (card.key !== null) row.add_child(makeProviderIcon(card.key, 20));

    const text = vbox('', { x_expand: true, ...CENTER });
    text.add_child(label(card.name, 'aiu-provider-name'));
    text.add_child(label(card.note, 'aiu-provider-note'));
    row.add_child(text);

    const value = label(card.value, 'aiu-provider-value', CENTER);
    if (card.percent !== null) value.style = `color: ${severityColor(card.percent)};`;
    row.add_child(value);

    return button(row, `aiu-provider${active ? ' aiu-provider-active' : ''}`, onSelect, { x_expand: true });
}

// Refills `strip` in place, so a new reading does not disturb the screen below it.
export function buildProviderStrip(strip, cards, selected, onSelect) {
    strip.destroy_all_children();
    strip.layout_manager.homogeneous = true;
    for (const card of cards)
        strip.add_child(stripCard(card, card.key === selected, () => onSelect(card.key)));
}

// ── token activity ───────────────────────────────────────────────────────────

function totalsRow(totals) {
    const row = hbox('aiu-cards');
    row.layout_manager.homogeneous = true;
    for (const [title, tokens] of totals) {
        const card = vbox('aiu-card aiu-card-text', { x_expand: true });
        card.add_child(label(title, 'aiu-card-label'));
        card.add_child(label(formatTokens(tokens), 'aiu-card-value'));
        row.add_child(card);
    }
    return row;
}

function chart(series, readout) {
    const peak = series.reduce((best, day) => (day.tokens > best.tokens ? day : best));
    const ceiling = chartCeiling(series.map((day) => day.tokens));
    const slot = Math.floor(CHART_WIDTH / series.length);
    const box = hbox('aiu-chart', { height: CHART_HEIGHT });
    const idle = peak.tokens > 0
        ? `PEAK ${formatTokens(peak.tokens)} ON ${shortDate(peak.date).toUpperCase()}${peak.tokens > ceiling ? ' · BAR CUT TO FIT' : ''}`
        : 'NO TOKENS IN THIS PERIOD';
    readout.text = idle;

    for (const { date, tokens } of series) {
        const share = tokens > 0 ? Math.min(1, tokens / ceiling) : 0;
        const height = tokens > 0 ? Math.max(MIN_BAR, Math.round(share * CHART_HEIGHT)) : 1;
        const bar = new St.Widget({
            style_class: tokens > 0 ? 'aiu-chart-bar' : 'aiu-chart-empty',
            width: slot - CHART_GAP,
            height,
            y_align: Clutter.ActorAlign.END,
            y_expand: true,
        });
        if (tokens > ceiling) {
            bar.add_child(new St.Widget({
                style_class: 'aiu-chart-cut', width: slot - CHART_GAP, height: CUT_MARK,
            }));
        }
        // The whole column reacts, so a short bar is as easy to hit as a tall one.
        const column = new St.BoxLayout({
            style_class: 'aiu-chart-column', width: slot, height: CHART_HEIGHT, reactive: true, track_hover: true,
        });
        column.add_child(bar);
        column.connect('notify::hover', () => {
            readout.text = column.hover ? `${shortDate(date)} · ${formatCount(tokens)} tokens` : idle;
        });
        box.add_child(column);
    }
    return box;
}

function chartAxis(series) {
    const row = hbox('', { width: Math.floor(CHART_WIDTH / series.length) * series.length });
    row.add_child(label(shortDate(series[0].date), 'aiu-legend-label', { x_expand: true }));
    row.add_child(label('today', 'aiu-legend-label'));
    return row;
}

function modelRow(name, tokens, whole) {
    const row = hbox('aiu-model-row');
    row.add_child(label(name, 'aiu-row-title', { x_expand: true, ...CENTER }));
    const meter = new St.Widget({ style_class: 'aiu-model-meter', width: METER_WIDTH, ...CENTER });
    meter.add_child(new St.Widget({
        style_class: 'aiu-model-fill',
        width: Math.max(MIN_BAR, Math.round(tokens / whole * METER_WIDTH)),
    }));
    row.add_child(meter);
    row.add_child(label(`${formatTokens(tokens)} · ${Math.round(tokens / whole * 100)}%`, 'aiu-model-value', CENTER));
    return row;
}

export function buildActivity({ totals, series, days, scopeNote, models, onDays }) {
    const root = vbox('aiu-activity');

    const head = hbox('aiu-toolbar');
    head.add_child(label('TOKEN ACTIVITY', 'aiu-footer-label', CENTER));
    head.add_child(label(scopeNote, 'aiu-legend-label', { x_expand: true, ...CENTER }));
    for (const period of ACTIVITY_PERIODS) {
        head.add_child(button(label(`${period} DAYS`, ''),
            `aiu-chip${period === days ? ' aiu-chip-active' : ''}`, () => onDays(period)));
    }
    root.add_child(head);
    root.add_child(totalsRow(totals));

    const readout = label('', 'aiu-chart-readout');
    root.add_child(readout);
    root.add_child(chart(series, readout));
    root.add_child(chartAxis(series));

    const whole = models.reduce((sum, [, tokens]) => sum + tokens, 0);
    root.add_child(label(`MODELS · LAST ${days} DAYS · THIS MACHINE`, 'aiu-detail-heading'));
    if (whole === 0) {
        root.add_child(label('No local sessions in this period.', 'aiu-muted'));
        return root;
    }
    for (const [name, tokens] of models.slice(0, MAX_MODELS)) root.add_child(modelRow(name, tokens, whole));
    return root;
}
