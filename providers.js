import { GRAN_DAY, addDays, dayKey } from './tokens.js';

export const PROVIDER_CLAUDE = 'claude';
export const PROVIDER_CODEX  = 'codex';
export const PROVIDER_AGY    = 'agy';

// Claude comes first and is the default everywhere.
export const PROVIDERS = [
    { key: PROVIDER_CLAUDE, label: 'CLAUDE' },
    { key: PROVIDER_CODEX,  label: 'CODEX' },
    { key: PROVIDER_AGY,    label: 'ANTIGRAVITY' },
];

export const ACTIVITY_PERIODS = [14, 30, 90];

const GROUP_ORDER = ['session', 'weekly', 'other'];
const PLAN_NAMES = {
    self_serve_business_usage_based: 'Business · pay as you go',
    enterprise_cbp_usage_based:      'Enterprise · pay as you go',
    self_serve_business_prolite:     'Business · Pro Lite',
    prolite:                         'Pro Lite',
    promax:                          'Pro Max',
};

export function planName(plan) {
    if (!plan || plan === 'unknown') return 'Unknown plan';
    return PLAN_NAMES[plan] ??
        plan.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

// "5-hour limit" / "Weekly limit" / "3-day limit"
export function windowName(minutes) {
    if (!Number.isFinite(minutes) || minutes <= 0) return 'Limit';
    if (minutes === 7 * 24 * 60) return 'Weekly limit';
    if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}-day limit`;
    if (minutes % 60 === 0) return `${minutes / 60}-hour limit`;
    return `${minutes}-minute limit`;
}

// Rows of provider-limits.json as the limit descriptors the popup draws,
// grouped by what they apply to: [{scope, models, items: [...]}].
export function limitGroups(provider, reading) {
    const groups = new Map();
    for (const row of reading?.limits ?? []) {
        const scope = row.scope ?? '';
        if (!groups.has(scope)) groups.set(scope, { scope, models: row.models ?? '', items: [] });
        groups.get(scope).items.push({
            group:     row.group,
            label:     windowName(row.window_minutes),
            percent:   Number.isFinite(row.percent) ? row.percent : null,
            resets_at: Number.isFinite(row.resets_at) ? new Date(row.resets_at * 1000).toISOString() : null,
            minutes:   row.window_minutes,
            id:        row.id ?? null,
            key:       `${provider}:${scope}:${row.window_minutes}`,
        });
    }
    for (const group of groups.values())
        group.items.sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
    return [...groups.values()];
}

// The limit closest to running out; null when nothing has a reading.
export function tightestLimit(items) {
    return items.filter((item) => Number.isFinite(item.percent))
        .reduce((worst, item) => (worst === null || item.percent > worst.percent ? item : worst), null);
}

// Antigravity meters Gemini models apart from the Claude and GPT ones.
export function agyLimitCovers(limitId, model) {
    return String(limitId).startsWith('gemini') === String(model).startsWith('gemini');
}

function lastDays(count, today) {
    return Array.from({ length: count }, (_, i) => addDays(today, i - count + 1));
}

// [{date, tokens}] for the last `count` days, oldest first, gaps filled with zeros.
export function accountSeries(daily, count, today = new Date()) {
    const byDay = new Map(daily ?? []);
    return lastDays(count, today).map((date) => ({ date, tokens: byDay.get(dayKey(date)) ?? 0 }));
}

export function indexSeries(index, count, today = new Date()) {
    return lastDays(count, today).map((date) => ({
        date, tokens: index?.get(GRAN_DAY, dayKey(date)).total ?? 0,
    }));
}

const OUTLIER_RATIO = 4;
const MAX_OUTLIERS  = 2;
const OUTLIER_HEADROOM = 1.25;

// Top of the chart scale. One or two days far above all others would flatten
// the rest, so the scale ends above the next day and those bars are cut.
export function chartCeiling(values) {
    const sorted = values.filter((v) => v > 0).sort((a, b) => b - a);
    let skipped = 0;
    while (skipped < MAX_OUTLIERS && sorted[skipped] > OUTLIER_RATIO * sorted[skipped + 1]) skipped++;
    return skipped > 0 ? sorted[skipped] * OUTLIER_HEADROOM : sorted[0] ?? 0;
}

export function seriesTotal(series, count = series.length) {
    return series.slice(-count).reduce((sum, day) => sum + day.tokens, 0);
}
