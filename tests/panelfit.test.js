import System from 'system';
import { planPanelFit, REVEAL_MARGIN } from '../panelfit.js';

let failures = 0;
function eq(actual, expected, name) {
    const a = JSON.stringify(actual), e = JSON.stringify(expected);
    if (a !== e) { failures++; print(`FAIL ${name}: ${a} !== ${e}`); }
}

const bar = (shown) => ({ width: 55, shown });
const tokens = (shown) => ({ width: 63, shown });

eq(planPanelFit(30, [bar(true), tokens(true)]), [true, true], 'everything fits');
eq(planPanelFit(0, [bar(true), tokens(true)]), [true, true], 'exact fit keeps everything');
eq(planPanelFit(-1, [bar(true), tokens(true)]), [false, true], 'first part goes first');
eq(planPanelFit(-55, [bar(true), tokens(true)]), [false, true], 'one part is enough');
eq(planPanelFit(-56, [bar(true), tokens(true)]), [false, false], 'second part goes when needed');
eq(planPanelFit(-500, [bar(true), tokens(true)]), [false, false], 'nothing left to give up');

eq(planPanelFit(54, [bar(false), tokens(true)]), [false, true], 'no blinking right after a hide');
eq(planPanelFit(55 + REVEAL_MARGIN - 1, [bar(false), tokens(true)]), [false, true], 'margin not reached');
eq(planPanelFit(55 + REVEAL_MARGIN, [bar(false), tokens(true)]), [true, true], 'margin reached');

eq(planPanelFit(63 + REVEAL_MARGIN, [bar(false), tokens(false)]), [false, true], 'most important part returns first');
eq(planPanelFit(200, [bar(false), tokens(false)]), [true, true], 'plenty of room brings both back');
eq(planPanelFit(90, [bar(false), tokens(false)]), [false, true], 'a cheaper part never jumps the queue');

eq(planPanelFit(-10, []), [], 'no parts');
eq(planPanelFit(-10, [tokens(true)]), [false], 'single part');

if (failures > 0) {
    print(`${failures} failure(s)`);
    System.exit(1);
}
print('panelfit: ok');
