import Cairo from 'cairo';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import { hexToRgb, severityColor } from './colors.js';
import { PROVIDER_AGY, PROVIDER_CODEX } from './providers.js';

const CLAUDE_COLOR = '#D4875F';
const CODEX_COLOR  = '#D8E4F0';
const AGY_COLOR    = '#6FA8FF';
// The same mint as the low-usage severity green; the bolt icon tells them apart.
export const BOOST_COLOR = '#7ED99F';
const BAR_TRACK    = '#111A24';
const BAR_WIDTH    = 320; // px, popup progress bar
const BAR_SEGMENTS = 32;

// ── Claude starburst icon ─────────────────────────────────────────────────────

export function makeClaudeIcon(size) {
    const area = new St.DrawingArea({
        width: size,
        height: size,
        y_align: Clutter.ActorAlign.CENTER,
    });
    area.connect('repaint', (widget) => {
        const cr = widget.get_context();
        cr.translate(size / 2, size / 2);
        const [ir, ig, ib] = hexToRgb(CLAUDE_COLOR);
        cr.setSourceRGBA(ir, ig, ib, 1.0);

        const n  = 12;
        const hw = size * 0.065;   // petal half-width
        const ty = -size * 0.44;   // petal top (from center)
        const by =  size * 0.065;  // petal bottom (from center, extends past center)
        const ph = by - ty;        // petal height
        const r  = hw;             // corner radius = half-width → rounded caps

        for (let i = 0; i < n; i++) {
            cr.save();
            cr.rotate((i / n) * 2 * Math.PI);

            const x = -hw, y = ty, w = hw * 2, h = ph;
            cr.newPath();
            cr.moveTo(x + r, y);
            cr.lineTo(x + w - r, y);
            cr.arc(x + w - r, y + r, r, -Math.PI / 2, 0);
            cr.lineTo(x + w, y + h - r);
            cr.arc(x + w - r, y + h - r, r, 0, Math.PI / 2);
            cr.lineTo(x + r, y + h);
            cr.arc(x + r, y + h - r, r, Math.PI / 2, Math.PI);
            cr.lineTo(x, y + r);
            cr.arc(x + r, y + r, r, Math.PI, 3 * Math.PI / 2);
            cr.closePath();
            cr.fill();

            cr.restore();
        }

        cr.$dispose();
    });
    return area;
}

// ── other tools' icons ────────────────────────────────────────────────────────

function strokedIcon(size, color, draw) {
    const area = new St.DrawingArea({ width: size, height: size, y_align: Clutter.ActorAlign.CENTER });
    area.connect('repaint', (widget) => {
        const cr = widget.get_context();
        cr.setSourceRGBA(...hexToRgb(color), 1.0);
        cr.setLineCap(Cairo.LineCap.ROUND);
        cr.setLineWidth(size * 0.09);
        draw(cr);
        cr.$dispose();
    });
    return area;
}

// Six interlocked petals.
function makeCodexIcon(size) {
    return strokedIcon(size, CODEX_COLOR, (cr) => {
        cr.translate(size / 2, size / 2);
        for (let i = 0; i < 6; i++) {
            cr.save();
            cr.rotate(i * Math.PI / 3);
            cr.newPath();
            cr.arc(0, -size * 0.23, size * 0.19, -Math.PI * 1.05, Math.PI * 0.3);
            cr.stroke();
            cr.restore();
        }
    });
}

// A lifted arch.
function makeAgyIcon(size) {
    return strokedIcon(size, AGY_COLOR, (cr) => {
        cr.setLineWidth(size * 0.15);
        cr.moveTo(size * 0.12, size * 0.86);
        cr.curveTo(size * 0.36, size * 0.72, size * 0.30, size * 0.12, size * 0.5, size * 0.12);
        cr.curveTo(size * 0.70, size * 0.12, size * 0.64, size * 0.72, size * 0.88, size * 0.86);
        cr.stroke();
    });
}

export function makeProviderIcon(provider, size) {
    if (provider === PROVIDER_CODEX) return makeCodexIcon(size);
    if (provider === PROVIDER_AGY) return makeAgyIcon(size);
    return makeClaudeIcon(size);
}

// ── boost bolt icon ───────────────────────────────────────────────────────────

// Bolt outline in a unit square, scaled to the requested size.
const BOLT_PATH = [
    [0.60, 0.00], [0.17, 0.57], [0.45, 0.57],
    [0.37, 1.00], [0.83, 0.41], [0.53, 0.41],
];

export function makeBoltIcon(size, color = BOOST_COLOR) {
    const area = new St.DrawingArea({
        width: size,
        height: size,
        y_align: Clutter.ActorAlign.CENTER,
    });
    area.connect('repaint', (widget) => {
        const cr = widget.get_context();
        const [r, g, b] = hexToRgb(color);
        cr.setSourceRGBA(r, g, b, 1.0);

        cr.newPath();
        BOLT_PATH.forEach(([x, y], i) => {
            if (i === 0) cr.moveTo(x * size, y * size);
            else cr.lineTo(x * size, y * size);
        });
        cr.closePath();
        cr.fill();

        cr.$dispose();
    });
    return area;
}

// ── horizontal progress bar (Cairo) ──────────────────────────────────────────

// Segmented "power cell" bar: whole segments light up, the partial one is
// drawn proportionally so small changes stay visible. Each segment keeps the
// severity colour of its own position, so the lit edge matches the number.
export function makePanelBar(w, h, segments) {
    const area = new St.DrawingArea({
        width: w,
        height: h,
        y_align: Clutter.ActorAlign.CENTER,
    });
    area._pct = 0;
    const segmentColors = Array.from({ length: segments },
        (_, i) => hexToRgb(severityColor((i + 0.5) / segments * 100)));

    area.connect('repaint', (widget) => {
        const cr   = widget.get_context();
        const gap  = segments >= 16 ? 3 : 1.5;
        const segW = (w - gap * (segments - 1)) / segments;
        const lit  = Math.max(0, Math.min(1, widget._pct / 100)) * segments;
        const [tr, tg, tb] = hexToRgb(BAR_TRACK);

        for (let i = 0; i < segments; i++) {
            const x = i * (segW + gap);
            cr.setSourceRGBA(tr, tg, tb, 1.0);
            cr.rectangle(x, 0, segW, h);
            cr.fill();

            const fraction = Math.max(0, Math.min(1, lit - i));
            if (fraction > 0) {
                const [rr, gg, bb] = segmentColors[i];
                cr.setSourceRGBA(rr, gg, bb, 1.0);
                cr.rectangle(x, 0, segW * fraction, h);
                cr.fill();
            }
        }

        cr.$dispose();
    });

    return area;
}

// ── popup helpers ─────────────────────────────────────────────────────────────

export function label(text, styleClass, props = {}) {
    return new St.Label({ text, style_class: styleClass, ...props });
}

export function hbox(styleClass = '', props = {}) {
    return new St.BoxLayout({ style_class: styleClass, ...props });
}

export function vbox(styleClass = '', props = {}) {
    return new St.BoxLayout({
        orientation: Clutter.Orientation.VERTICAL,
        style_class: styleClass,
        ...props,
    });
}

export function divider() {
    return new St.Widget({ style_class: 'aiu-divider', x_expand: true });
}

//   [Title            ]  [▮▮▮▮▮▮▯▯▯▯▯▯]  X% used
//   [Subtitle         ]
export function progressRow(title, subtitle, pct, rightText) {
    const hasPct      = Number.isFinite(pct);
    const safe        = hasPct ? Math.min(100, Math.max(0, pct)) : 0;
    const color       = severityColor(safe);
    const displayText = rightText !== undefined
        ? rightText
        : (hasPct ? `${Math.round(pct)}% used` : '—');

    const root = hbox('aiu-row');

    const left = vbox('', { x_expand: true });
    left.add_child(label(title, 'aiu-row-title'));
    if (subtitle)
        left.add_child(label(subtitle, 'aiu-row-sub'));
    root.add_child(left);

    const barArea = makePanelBar(BAR_WIDTH, 8, BAR_SEGMENTS);
    barArea._pct = safe;

    const right = hbox('', { style: 'spacing: 12px;', y_align: Clutter.ActorAlign.CENTER });
    right.add_child(barArea);
    const value = label(displayText, 'aiu-row-value');
    value.style = `color: ${hasPct ? color : '#55697e'};`;
    right.add_child(value);
    root.add_child(right);

    return root;
}
