export const REVEAL_MARGIN = 16;

// Decides which optional panel parts stay visible. `spare` is the panel width
// left over (negative when the box is too wide); `parts` are listed in the
// order they are given up, each with its `width` and whether it is `shown`.
// A part comes back only when it fits with REVEAL_MARGIN to spare, so a width
// that jitters around zero cannot make it blink.
export function planPanelFit(spare, parts, revealMargin = REVEAL_MARGIN) {
    const shown = parts.map((part) => part.shown);
    let room = spare;

    for (let i = 0; i < parts.length && room < 0; i++) {
        if (!shown[i]) continue;
        shown[i] = false;
        room += parts[i].width;
    }

    for (let i = parts.length - 1; i >= 0; i--) {
        if (shown[i]) continue;
        if (room < parts[i].width + revealMargin) break;
        shown[i] = true;
        room -= parts[i].width;
    }

    return shown;
}
