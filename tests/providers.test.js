import System from 'system';
import * as P from '../providers.js';
import { TokenIndex, GRAN_DAY, modelLine } from '../tokens.js';

let failures = 0;
function eq(actual, expected, name) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e) { failures++; print(`FAIL ${name}: ${a} !== ${e}`); }
}

eq(P.PROVIDERS[0].key, P.PROVIDER_CLAUDE, 'claude comes first');
eq(['claude-opus-5-6', 'gpt-6.2-sol', 'gemini-4-neon', 'gpt-5.5', 'unknown', null].map(modelLine),
    ['opus', 'sol', 'neon', 'gpt-5.5', 'unknown', ''], 'model line');
eq([300, 10080, 4320, 45, null].map(P.windowName),
    ['5-hour limit', 'Weekly limit', '3-day limit', '45-minute limit', 'Limit'], 'window names');
eq([P.planName('self_serve_business_usage_based'), P.planName('edu_pro'), P.planName(null)],
    ['Business · pay as you go', 'Edu Pro', 'Unknown plan'], 'plan names');

const groups = P.limitGroups('agy', { limits: [
    { group: 'weekly', scope: 'Gemini', percent: 40, resets_at: 1000, window_minutes: 10080, id: 'gemini-weekly' },
    { group: 'session', scope: 'Gemini', percent: null, resets_at: null, window_minutes: 300, id: 'gemini-5h' },
    { group: 'weekly', scope: 'Other', percent: 70, resets_at: 1000, window_minutes: 10080, id: '3p-weekly' },
] });
eq(groups.map((g) => [g.scope, g.items.map((i) => i.group)]),
    [['Gemini', ['session', 'weekly']], ['Other', ['weekly']]], 'grouped by scope, session first');
eq(groups[0].items[1].resets_at, '1970-01-01T00:16:40.000Z', 'reset as ISO');
eq(P.tightestLimit(groups.flatMap((g) => g.items)).percent, 70, 'tightest limit');
eq(P.tightestLimit([{ percent: null }]), null, 'no reading, no tightest limit');
eq(P.limitGroups('codex', undefined), [], 'no reading');
eq([P.agyLimitCovers('gemini-5h', 'gemini-4-neon'), P.agyLimitCovers('3p-5h', 'gemini-4-neon'),
    P.agyLimitCovers('3p-5h', 'claude-sonnet-5-5')], [true, false, true], 'quota pools');

const today = new Date(2026, 11, 22, 15);
const series = P.accountSeries([['2026-12-22', 5], ['2026-12-20', 7], ['2026-11-01', 100]], 3, today);
eq(series.map((d) => d.tokens), [7, 0, 5], 'gaps are zero, old days are cut');
eq([P.seriesTotal(series), P.seriesTotal(series, 1)], [12, 5], 'series totals');

eq(P.chartCeiling([245, 12, 4, 3]), 15, 'one outlier is cut');
eq(P.chartCeiling([122, 107, 76, 1]), 122, 'a gradual series is not cut');
eq([P.chartCeiling([]), P.chartCeiling([0, 9])], [0, 9], 'empty and single day');

const index = new TokenIndex({
    first_ts: 1, last_ts: 2, messages: 4,
    models: {
        'claude/claude-opus-5-6': { source: 'claude', model: 'claude-opus-5-6' },
        'claude/claude-sonnet-5-6': { source: 'claude', model: 'claude-sonnet-5-6' },
        'agy/claude-sonnet-5-5': { source: 'agy', model: 'claude-sonnet-5-5' },
    },
    hours: {
        '2026-12-20T01': { 'claude/claude-opus-5-6': [1, 0, 0, 0, 1] },
        '2026-12-22T05': { 'claude/claude-sonnet-5-6': [10, 0, 0, 0, 2], 'agy/claude-sonnet-5-5': [0, 0, 0, 100, 1] },
    },
});
eq(index.filtered(), index, 'no filter is the same index');
eq(index.filtered('claude').all.total, 11, 'one tool');
eq(index.filtered('claude') === index.filtered('claude'), true, 'filtered index is cached');
eq(index.filtered(null, 'sonnet').all.total, 110, 'one model line of every tool');
eq(index.filtered('claude', 'sonnet').get(GRAN_DAY, '2026-12-22').total, 10, 'both filters');
eq([index.filtered('agy').messageCount, index.filtered('agy').firstDate.getTime()],
    [1, new Date(2026, 11, 22, 5).getTime()], 'count and first date follow the filter');
eq([index.filtered('codex').all.total, index.filtered('codex').firstDate], [0, null], 'unused tool');
eq(index.modelLines(), [['sonnet', 110], ['opus', 1]], 'model lines by use');
const at = (hour, minute = 0) => new Date(2026, 11, 22, hour, minute);
eq(index.tokensBetween(at(5, 45), at(9), (m) => m.includes('5-5')), 25, 'a partial first hour counts in proportion');
eq(index.tokensBetween(at(0), at(5, 30), () => true), 55, 'a partial last hour counts in proportion');
eq(index.tokensBetween(at(6), at(9), () => true), 0, 'nothing in the window');

print(failures ? `${failures} failure(s)` : 'providers: all passed');
System.exit(failures ? 1 : 0);
