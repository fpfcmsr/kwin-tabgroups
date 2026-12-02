// Drop target detection while a window is being moved with the mouse.
// Time is injected (`now`) so the arming rule can be tested without a compositor.

import * as Util from "./util.mjs";

export function makeState() {
    return {
        dragging: null,
        candidate: null,      // { window, geometry }
        candidateSince: 0,
        armed: false
    };
}

export function begin(state, window) {
    state.dragging = window;
    state.candidate = null;
    state.candidateSince = 0;
    state.armed = false;
}

export function reset(state) {
    state.dragging = null;
    state.candidate = null;
    state.candidateSince = 0;
    state.armed = false;
}

// Points sampled across the dragged window, per side, to see what lies under it.
var GRID = 16;

// The candidate that the dragged window visibly lies over, with the part of the
// dragged window it covers (0..1). `candidates` are ordered topmost first, as they
// are stacked on screen, and each part of the dragged window counts only for the
// topmost candidate under it: a large window further down does not win over the
// window that is in front of it, which is the one the user sees under the drag.
export function bestCandidate(geometry, candidates) {
    var counts = [];
    for (var c = 0; c < candidates.length; ++c) {
        counts.push(0);
    }
    for (var gx = 0; gx < GRID; ++gx) {
        for (var gy = 0; gy < GRID; ++gy) {
            var x = geometry.x + (gx + 0.5) * geometry.width / GRID;
            var y = geometry.y + (gy + 0.5) * geometry.height / GRID;
            for (var i = 0; i < candidates.length; ++i) {
                if (Util.contains(candidates[i].geometry, x, y)) {
                    ++counts[i];
                    break;
                }
            }
        }
    }
    var best = null;
    var bestCount = 0;
    for (var j = 0; j < candidates.length; ++j) {
        if (counts[j] > bestCount) {
            bestCount = counts[j];
            best = candidates[j];
        }
    }
    return { candidate: best, ratio: bestCount / (GRID * GRID) };
}

// Feeds a new geometry for the dragged window. Returns the armed target, or null
// while the window is still being moved around.
export function update(state, geometry, now, candidates, config) {
    var best = bestCandidate(geometry, candidates);
    if (!best.candidate || best.ratio < config.overlap) {
        state.candidate = null;
        state.candidateSince = 0;
        state.armed = false;
        return null;
    }
    if (!state.candidate || state.candidate.window !== best.candidate.window) {
        state.candidate = best.candidate;
        state.candidateSince = now;
        state.armed = false;
        return null;
    }
    if (!state.armed && (now - state.candidateSince) >= config.dwell) {
        state.armed = true;
    }
    return state.armed ? state.candidate : null;
}
