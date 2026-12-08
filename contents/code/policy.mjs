// Presentation rules: what a grouped window should look like.
// Pure decisions only, the controller applies them to real windows.

import * as Util from "./util.mjs";

export var HIDE_COVER = 0;
export var HIDE_MINIMIZE = 1;

// Only the active tab is a regular window: the others are hidden from the window
// switcher and either minimized or merely covered by the active tab. Windows keep
// their own task bar state in every case: the task manager lists each tab, so that
// an application is never reported as not running while one of its windows is a
// hidden tab, and a tab can be brought forward by clicking its task bar entry.
export function desiredState(member, isActive, hideMode, collapsed) {
    if (isActive) {
        return {
            minimized: !!collapsed,
            skipTaskbar: member.flags.skipTaskbar,
            skipSwitcher: member.flags.skipSwitcher
        };
    }
    return {
        minimized: !!collapsed || hideMode === HIDE_MINIMIZE,
        skipTaskbar: member.flags.skipTaskbar,
        skipSwitcher: true
    };
}

// Title bar buttons, as KWin's ButtonsOnLeft / ButtonsOnRight settings list them:
// one letter per button, "_" for a spacer. A Breeze button is a little narrower
// than the title bar is high (about 0.85 of it); allowing the full height leaves a
// few pixels of room for themes with wider buttons, since a strip that covers part
// of a button makes it unclickable while a gap is only cosmetic. The decoration
// keeps a small margin at its ends.
export var DEFAULT_BUTTONS_ON_LEFT = "MS";
export var DEFAULT_BUTTONS_ON_RIGHT = "HIAX";
var BUTTON_WIDTH = 1.0;     // of the title bar height
var SPACER_WIDTH = 0.4;     // of a button
var TITLEBAR_EDGE = 6;      // px between the outermost button and the window edge
// Without a title bar from KWin the application draws its own, buttons usually at
// the right end, out of reach of KWin's settings.
var CLIENT_DECORATION_RIGHT = 150;

// The width the buttons in `layout` take on the title bar of `window`. Buttons the
// decoration does not draw for this window take no space: context help on a window
// without it, on-all-desktops with a single desktop, and what the window cannot do.
export function buttonSpace(layout, window, titleHeight, desktopCount) {
    var buttons = 0;
    var text = String(layout || "");
    for (var i = 0; i < text.length; ++i) {
        var letter = text.charAt(i);
        if (letter === "_") {
            buttons += SPACER_WIDTH;
        } else if (letter === "H" && !window.providesContextHelp) {
            continue;
        } else if (letter === "S" && desktopCount < 2) {
            continue;
        } else if ((letter === "I" && window.minimizable === false)
                   || (letter === "A" && window.maximizable === false)
                   || (letter === "X" && window.closeable === false)) {
            continue;
        } else {
            buttons += 1;
        }
    }
    return buttons > 0 ? Math.round(buttons * titleHeight * BUTTON_WIDTH + TITLEBAR_EDGE) : 0;
}

// The tab strip covers the title bar at `geometry` between the buttons at its two
// ends, which stay clickable. An inset from the settings (0 or more) replaces the
// space worked out from the button layout.
export function barRect(geometry, window, config, desktopCount) {
    var titleHeight = Util.titlebarHeight(window);
    var hasTitlebar = titleHeight > 8;
    var height = hasTitlebar ? titleHeight : config.barHeight;
    var left = config.leftInset >= 0 ? config.leftInset
             : hasTitlebar ? buttonSpace(config.buttonsOnLeft, window, titleHeight, desktopCount || 1) : 0;
    var right = config.rightInset >= 0 ? config.rightInset
              : hasTitlebar ? buttonSpace(config.buttonsOnRight, window, titleHeight, desktopCount || 1)
              : CLIENT_DECORATION_RIGHT;
    var width = Math.max(160, Math.round(geometry.width - left - right));
    return Util.rect(Math.round(geometry.x + left), Math.round(geometry.y), width, Math.round(height));
}

// The strip belongs to a group that is on screen: a collapsed group has every tab
// minimized, so there is nothing to switch between.
export function barVisible(group) {
    return !!group && group.members.length > 1 && !group.collapsed;
}
