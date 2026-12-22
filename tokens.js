export const KIND_INPUT       = 0;
export const KIND_CACHE_WRITE = 1;
export const KIND_CACHE_READ  = 2;
export const KIND_OUTPUT      = 3;
export const FIELD_MESSAGES   = 4;
export const KIND_COUNT       = 4;

export const KINDS = [
    { index: KIND_INPUT,       key: 'input',       label: 'INPUT' },
    { index: KIND_CACHE_WRITE, key: 'cache_write', label: 'CACHE WRITE' },
    { index: KIND_CACHE_READ,  key: 'cache_read',  label: 'CACHE READ' },
    { index: KIND_OUTPUT,      key: 'output',      label: 'OUTPUT' },
];

export const METRICS = [
    { key: 'all',    label: 'ALL',    kinds: [KIND_INPUT, KIND_CACHE_WRITE, KIND_CACHE_READ, KIND_OUTPUT] },
    { key: 'input',  label: 'IN',     kinds: [KIND_INPUT, KIND_CACHE_WRITE, KIND_CACHE_READ] },
    { key: 'output', label: 'OUT',    kinds: [KIND_OUTPUT] },
    { key: 'fresh',  label: 'NO CACHE', kinds: [KIND_INPUT, KIND_OUTPUT] },
];

export const GRAN_HOUR  = 'hour';
export const GRAN_BLOCK = 'block';
export const GRAN_DAY   = 'day';
export const GRAN_WEEK  = 'week';
export const GRAN_MONTH = 'month';
export const GRAN_YEAR  = 'year';

export const LIMIT_SESSION    = 'session';
export const LIMIT_WEEKLY_ALL = 'weekly_all';
// Below this the integer utilization is too coarse for a per-percent figure.
export const MIN_PERCENT_FOR_RATE = 1;

export const BLOCK_HOURS = 4;
export const HEAT_LEVELS = 8;

// Warm colours (levels 6..8) are kept for the top quarter of periods so a
// hot tile still means "unusually heavy", not "slightly above median".
const HEAT_QUANTILES = [0.15, 0.33, 0.5, 0.62, 0.75, 0.87, 0.95];
// Below this many samples quantiles are meaningless, so the scale falls back
// to even steps on a log axis between the smallest and largest value.
const MIN_QUANTILE_SAMPLES = 12;

export const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
    'August', 'September', 'October', 'November', 'December'];
export const WEEKDAYS = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

const HOUR_MS = 3600 * 1000;

const pad2 = (n) => String(n).padStart(2, '0');

export function dayKey(date) {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

export function hourKey(date, hour = date.getHours()) {
    return `${dayKey(date)}T${pad2(hour)}`;
}

export function monthKey(year, month) {
    return `${year}-${pad2(month + 1)}`;
}

export function blockKey(date, block) {
    return `${dayKey(date)}B${block}`;
}

// Monday of the week that contains `date`, at local midnight.
export function startOfWeek(date) {
    const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    return d;
}

export function addDays(date, days) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export function daysInMonth(year, month) {
    return new Date(year, month + 1, 0).getDate();
}

function parseDayKey(key) {
    const [y, m, d] = key.split('-').map(Number);
    return new Date(y, m - 1, d);
}

function hourStart(key) {
    const date = parseDayKey(key.slice(0, 10));
    date.setHours(Number(key.slice(11, 13)));
    return date;
}

// 842 · 12k · 3.4M · 217M · 1.70B — three significant digits at most.
export function formatTokens(value) {
    if (!Number.isFinite(value) || value <= 0) return '0';
    const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'k']];
    for (const [size, suffix] of units) {
        if (value >= size * 0.9995) {
            const scaled = value / size;
            const digits = scaled >= 100 ? 0 : (scaled >= 10 ? 1 : 2);
            return `${Number(scaled.toFixed(digits))}${suffix}`;
        }
    }
    return String(Math.round(value));
}

// Convert a minor-unit integer amount (cents) into a "$708.71"-style string.
export function formatMoney(amountMinor, exponent, currency) {
    if (!Number.isFinite(amountMinor)) return null;
    const exp    = Number.isFinite(exponent) ? exponent : 2;
    const amount = amountMinor / Math.pow(10, exp);
    const symbol = (currency ?? 'USD') === 'USD' ? '$' : `${currency ?? ''} `;
    return `${symbol}${amount.toFixed(exp)}`;
}

export function formatCount(value) {
    return Math.round(value ?? 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

// "Sonnet 5" / "claude-sonnet-5" → "sonnet"; mirrors model_family() in token-stats.py.
export function modelFamily(name) {
    const words = String(name ?? '').toLowerCase().match(/[a-z]+/g) ?? [];
    return words.find((word) => word !== 'claude') ?? null;
}

const VENDOR_WORDS = new Set(['claude', 'gemini', 'gpt']);

// The product line a model belongs to: "claude-opus-5-6" → "opus",
// "gpt-6.2-sol" → "sol", "gemini-4-neon" → "neon", "gpt-5.5" → "gpt-5.5".
export function modelLine(name) {
    const text = String(name ?? '').toLowerCase();
    return (text.match(/[a-z]+/g) ?? []).find((word) => !VENDOR_WORDS.has(word)) ?? text;
}

// Same ids as token-stats.py: "session", "weekly_all", "weekly:<model family>".
export function limitId(group, modelName = null) {
    if (group === 'session') return LIMIT_SESSION;
    if (group !== 'weekly') return null;
    const family = modelFamily(modelName);
    return family ? `weekly:${family}` : LIMIT_WEEKLY_ALL;
}

export function sumTokens(tokens) {
    return (tokens ?? []).slice(0, KIND_COUNT).reduce((sum, value) => sum + (value ?? 0), 0);
}

export function tokensPerPercent(tokens, percent) {
    if (!Number.isFinite(percent) || percent < MIN_PERCENT_FOR_RATE) return null;
    return tokens / percent;
}

export class Aggregate {
    constructor() {
        this.values = new Array(KIND_COUNT + 1).fill(0);
        this.models = new Map();
    }

    add(values, model = null) {
        for (let i = 0; i <= KIND_COUNT; i++) this.values[i] += values[i] ?? 0;
        if (model === null) return;
        let bucket = this.models.get(model);
        if (!bucket) {
            bucket = new Array(KIND_COUNT + 1).fill(0);
            this.models.set(model, bucket);
        }
        for (let i = 0; i <= KIND_COUNT; i++) bucket[i] += values[i] ?? 0;
    }

    merge(other) {
        if (!other) return this;
        for (const [model, values] of other.models) this.add(values, model);
        return this;
    }

    get messages() {
        return this.values[FIELD_MESSAGES];
    }

    metric(metric) {
        return metric.kinds.reduce((sum, kind) => sum + this.values[kind], 0);
    }

    get total() {
        return this.metric(METRICS[0]);
    }

    // [[model, total], ...] sorted by the chosen metric, largest first.
    topModels(metric) {
        return [...this.models.entries()]
            .map(([model, values]) => [model, metric.kinds.reduce((s, k) => s + values[k], 0)])
            .filter(([, value]) => value > 0)
            .sort((a, b) => b[1] - a[1]);
    }
}

export const EMPTY_AGGREGATE = new Aggregate();

// Maps a value onto 0..HEAT_LEVELS; level 0 is reserved for "no usage at all".
export class HeatScale {
    constructor(values) {
        const sorted = values.filter((v) => v > 0).sort((a, b) => a - b);
        this.max = sorted.length ? sorted[sorted.length - 1] : 0;
        this.min = sorted.length ? sorted[0] : 0;
        this.thresholds = HeatScale._thresholds(sorted);
        this.count = sorted.length;
        this.mean = sorted.length ? sorted.reduce((s, v) => s + v, 0) / sorted.length : 0;
        this._sorted = sorted;
    }

    // 1-based position among active periods, largest first; null for no usage.
    rank(value) {
        if (!(value > 0)) return null;
        let lo = 0;
        let hi = this._sorted.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (this._sorted[mid] <= value) lo = mid + 1;
            else hi = mid;
        }
        return this._sorted.length - lo + 1;
    }

    static _thresholds(sorted) {
        if (sorted.length === 0) return [];
        if (sorted.length >= MIN_QUANTILE_SAMPLES) {
            return HEAT_QUANTILES.map((q) => {
                const pos = q * (sorted.length - 1);
                const lo = Math.floor(pos);
                const hi = Math.ceil(pos);
                return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
            });
        }
        const lo = Math.log(sorted[0]);
        const hi = Math.log(sorted[sorted.length - 1]);
        if (hi === lo) return [];
        const steps = HEAT_LEVELS - 1;
        return Array.from({ length: steps }, (_, i) => Math.exp(lo + (hi - lo) * (i + 1) / (steps + 1)));
    }

    level(value) {
        if (!(value > 0)) return 0;
        if (this.thresholds.length === 0) return HEAT_LEVELS;
        let level = 1;
        for (const threshold of this.thresholds) {
            if (value > threshold) level++;
        }
        return Math.min(level, HEAT_LEVELS);
    }

    // The value above which a cell reaches the hottest level.
    get hotThreshold() {
        return this.thresholds[this.thresholds.length - 1] ?? this.max;
    }
}

export class TokenIndex {
    constructor(payload) {
        this.generatedAt = Number.isFinite(payload?.generated_at) ? new Date(payload.generated_at * 1000) : null;
        this.firstDate   = Number.isFinite(payload?.first_ts) ? new Date(payload.first_ts * 1000) : null;
        this.lastDate    = Number.isFinite(payload?.last_ts) ? new Date(payload.last_ts * 1000) : null;
        this.messageCount = payload?.messages ?? 0;
        this._models = new Map(Object.entries(payload?.models ?? {}));
        this._payload = payload;
        this._filtered = new Map();

        this._maps = new Map([
            [GRAN_HOUR, new Map()], [GRAN_BLOCK, new Map()], [GRAN_DAY, new Map()],
            [GRAN_WEEK, new Map()], [GRAN_MONTH, new Map()], [GRAN_YEAR, new Map()],
        ]);
        this._scales = new Map();
        this.all = new Aggregate();
        this._cycles = payload?.cycles ?? {};
        this.spendUnit = payload?.spend_unit ?? null;

        for (const [key, models] of Object.entries(payload?.hours ?? {})) {
            const day = key.slice(0, 10);
            const hour = Number(key.slice(11, 13));
            const date = parseDayKey(day);
            const keys = [
                [GRAN_HOUR, key],
                [GRAN_BLOCK, `${day}B${Math.floor(hour / BLOCK_HOURS)}`],
                [GRAN_DAY, day],
                [GRAN_WEEK, dayKey(startOfWeek(date))],
                [GRAN_MONTH, day.slice(0, 7)],
                [GRAN_YEAR, day.slice(0, 4)],
            ];
            for (const [model, values] of Object.entries(models ?? {})) {
                if (!Array.isArray(values)) continue;
                for (const [gran, k] of keys) this._bucket(gran, k).add(values, model);
                this.all.add(values, model);
            }
        }
    }

    _bucket(gran, key) {
        const map = this._maps.get(gran);
        let agg = map.get(key);
        if (!agg) {
            agg = new Aggregate();
            map.set(key, agg);
        }
        return agg;
    }

    get(gran, key) {
        return this._maps.get(gran)?.get(key) ?? EMPTY_AGGREGATE;
    }

    years() {
        return [...this._maps.get(GRAN_YEAR).keys()].map(Number).sort((a, b) => a - b);
    }

    scale(gran, metric) {
        const cacheKey = `${gran}:${metric.key}`;
        let scale = this._scales.get(cacheKey);
        if (!scale) {
            const values = [...this._maps.get(gran).values()].map((agg) => agg.metric(metric));
            scale = new HeatScale(values);
            this._scales.set(cacheKey, scale);
        }
        return scale;
    }

    // Sum over [start, end) in whole local days.
    range(start, days) {
        const agg = new Aggregate();
        for (let i = 0; i < days; i++) agg.merge(this.get(GRAN_DAY, dayKey(addDays(start, i))));
        return agg;
    }

    // Oldest first; each is {start, end, percent, final, tokens, ...} with epoch seconds.
    cycles(id) {
        return Array.isArray(this._cycles[id]) ? this._cycles[id] : [];
    }

    currentCycle(id, now = Date.now()) {
        const seconds = now / 1000;
        return this.cycles(id).find((c) => c.start <= seconds && seconds < c.end) ?? null;
    }

    // The same index narrowed to one tool and/or one model line; null means any.
    // Everything derived from it (heat scales, ranks, first date) follows the filter.
    filtered(source = null, line = null) {
        if (source === null && line === null) return this;
        const cacheKey = `${source}|${line}`;
        let index = this._filtered.get(cacheKey);
        if (!index) {
            index = new TokenIndex(this._filteredPayload(source, line));
            this._filtered.set(cacheKey, index);
        }
        return index;
    }

    _filteredPayload(source, line) {
        const hours = {};
        let messages = 0;
        for (const [hour, models] of Object.entries(this._payload?.hours ?? {})) {
            const kept = Object.entries(models ?? {}).filter(([key]) =>
                (source === null || this.sourceOf(key) === source) &&
                (line === null || modelLine(this.modelName(key)) === line));
            if (kept.length === 0) continue;
            hours[hour] = Object.fromEntries(kept);
            messages += kept.reduce((sum, [, values]) => sum + (values[FIELD_MESSAGES] ?? 0), 0);
        }
        const keys = Object.keys(hours).sort();
        const seconds = (key) => (key ? hourStart(key).getTime() / 1000 : null);
        return {
            ...this._payload, hours, messages,
            first_ts: seconds(keys[0]),
            last_ts: seconds(keys[keys.length - 1]),
        };
    }

    // [[line, tokens], ...], most used first.
    modelLines() {
        const totals = new Map();
        for (const [key, tokens] of this.all.topModels(METRICS[0])) {
            const line = modelLine(this.modelName(key));
            totals.set(line, (totals.get(line) ?? 0) + tokens);
        }
        return [...totals.entries()].sort((a, b) => b[1] - a[1]);
    }

    sources() {
        return [...new Set([...this.all.models.keys()].map((key) => this.sourceOf(key)))];
    }

    // Tokens in [start, end) of the models `accepts` approves. The index is hourly,
    // so an hour that is only partly inside counts in proportion.
    tokensBetween(start, end, accepts) {
        const [from, to] = [hourKey(start), hourKey(end)];
        let total = 0;
        for (const [hour, agg] of this._maps.get(GRAN_HOUR)) {
            if (hour < from || hour > to) continue;
            const begins = hourStart(hour).getTime();
            const inside = Math.min(end.getTime(), begins + HOUR_MS) - Math.max(start.getTime(), begins);
            if (inside <= 0) continue;
            for (const [key, values] of agg.models)
                if (accepts(this.modelName(key))) total += sumTokens(values) * inside / HOUR_MS;
        }
        return total;
    }

    sourceOf(key) {
        return this._models.get(key)?.source ?? 'unknown';
    }

    modelName(key) {
        return this._models.get(key)?.model ?? key;
    }
}

// Short display name: "claude-opus-5-5" → "opus 5.5", "claude-haiku-4-5-20251001" → "haiku 4.5".
export function shortModelName(model) {
    const name = String(model ?? '').replace(/^claude-/, '').replace(/-\d{8}$/, '');
    const match = name.match(/^([a-z]+)-(\d+)(?:-(\d+))?$/);
    if (match) return `${match[1]} ${match[2]}${match[3] ? `.${match[3]}` : ''}`;
    return name;
}

// Week slots of a year, counted from the Monday on or before 1 January.
export function yearSlots(year) {
    const base = startOfWeek(new Date(year, 0, 1));
    const next = new Date(year + 1, 0, 1);
    return { base, count: Math.ceil((utcDay(next) - utcDay(base)) / DAY_MS / 7) };
}

const DAY_MS = 24 * 3600 * 1000;

// Calendar-day arithmetic in UTC, so a DST change (a 23- or 25-hour day) never
// shifts a week into the neighbouring slot.
function utcDay(date) {
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

export function slotOf(date, base) {
    const monday = startOfWeek(new Date(date.getFullYear(), date.getMonth(), date.getDate()));
    return Math.round((utcDay(monday) - utcDay(base)) / DAY_MS / 7);
}

// The calendar year whose grid holds the week of `date`: a week starting on
// 29 December belongs to the next year's first slot.
export function gridYear(date) {
    const year = date.getFullYear();
    const monday = startOfWeek(new Date(year, date.getMonth(), date.getDate()));
    return utcDay(monday) >= utcDay(yearSlots(year + 1).base) ? year + 1 : year;
}
