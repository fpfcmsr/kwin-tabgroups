// Wires the KWin window model to the group store, the presentation policy and the
// tab strip UI. Everything the script does to real windows happens here.

import * as Util from "./util.mjs";
import * as Model from "./model.mjs";
import * as Policy from "./policy.mjs";
import * as Drag from "./drag.mjs";
import * as State from "./state.mjs";
import * as Titlebar from "./titlebar.mjs";

var ui = null;
var ws = null;
var config = null;

var store = Model.createStore();
var registry = [];        // windows that may become tabs
var hooks = [];           // { window, handlers }
var drag = Drag.makeState();
var moving = null;        // group whose visible tab is being moved or resized
var options = null;       // KWin's Options object, for the title bar actions
var MAXIMIZE_AREA = 2;    // KWin::clientAreaOption::MaximizeArea
var operationActions = {}; // WindowOperation value -> title bar action
var commandActions = {};   // MouseCommand value -> title bar action
var covers = [];          // open menus, popups, notifications and OSDs (see isCover)
var prompt = null;       // { target, dragged } while the user is asked
var pendingDrop = null;   // { target, dragged } while a finished move may still snap
var SNAP_DELAY = 250;     // ms a drop waits for a maximize, see dropUnlessSnapped
var suppress = false;     // true while the script itself changes window state
var scheduler = null;     // function (delay, callback), provided by the QML side
var shuttingDown = false;
var overlayCaption = "tabgroups-overlay";   // replaced by init()
var overlayWindow = null;
var originalFlags = {};     // window identity -> the task bar state the window came with
var settings = null;         // QML Settings object used for both records
var restoreRecord = null;   // parsed "how to rebuild these groups later" record
var pendingRestore = null;  // { items: [{ entry, group }] } still waiting for their windows

// ------------------------------------------------------------------ lifecycle

// The QML workspace wrapper exposes `windows` as a list property, the JavaScript
// one exposes windowList(). Support both.
function allWindows() {
    var result = [];
    var source = ws.windows;
    if (source) {
        if (typeof source.length === "number") {
            for (var i = 0; i < source.length; ++i) {
                result.push(source[i]);
            }
        } else {
            for (var j = 0; source[j] !== undefined; ++j) {
                result.push(source[j]);
            }
        }
        return result;
    }
    if (typeof ws.windowList === "function") {
        return ws.windowList();
    }
    return result;
}

export function init(api) {
    // KWin can hand the module of a previous run to the next one (the script was
    // turned off and on again), so it starts from scratch.
    shuttingDown = false;
    saveScheduled = false;
    ui = api.ui;
    ws = api.workspace;
    config = api.config;
    settings = api.settings || null;
    scheduler = api.schedule;
    options = api.options || null;
    operationActions = Titlebar.resolve(Titlebar.OPERATIONS, options);
    commandActions = Titlebar.resolve(Titlebar.COMMANDS, options);
    if (Object.keys(operationActions).length === 0) {
        console.warn("tabgroups: KWin did not report its title bar action values, strip clicks do nothing");
    }
    if (api.overlayCaption) {
        overlayCaption = api.overlayCaption;
    }

    ws.windowAdded.connect(onWindowAdded);
    ws.windowRemoved.connect(onWindowRemoved);
    ws.windowActivated.connect(onWindowActivated);

    var list = allWindows();
    for (var i = 0; i < list.length; ++i) {
        registerWindow(list[i]);
        trackCover(list[i]);
    }
    restoreSession();
    if (config.restoreAfterRestart) {
        loadRestoreRecord();
        startPendingRestore();
    }
    refresh();
}

export function reloadConfig(next) {
    config = next;
    if (restoreRecord) {
        State.pruneExpired(restoreRecord, config, Date.now());
    }
    if (config.restoreAfterRestart && !pendingRestore) {
        startPendingRestore();
    }
    for (var i = 0; i < store.groups.length; ++i) {
        applyGroup(store.groups[i]);   // e.g. inactive tabs are now covered, not minimized
    }
    refresh();
}

// Unloading the script must leave the session as it was. KWin keeps the module
// alive after an unload, so everything it is connected to has to be let go:
// otherwise the old copy keeps grouping windows, with no strip to show it.
export function shutdown() {
    shuttingDown = true;
    ws.windowAdded.disconnect(onWindowAdded);
    ws.windowRemoved.disconnect(onWindowRemoved);
    ws.windowActivated.disconnect(onWindowActivated);
    persist();   // the last state is what a reload rebuilds from
    var groups = store.groups.slice();
    for (var i = 0; i < groups.length; ++i) {
        dissolveGroup(groups[i], true);
    }
    for (var j = 0; j < hooks.length; ++j) {
        disconnect(hooks[j]);
    }
    hooks = [];
    registry = [];
    while (covers.length > 0) {
        untrackCover(covers[0]);
    }
    store = Model.createStore();
    Drag.reset(drag);
    moving = null;
    prompt = null;
    pendingDrop = null;
    setView({ visible: false, geometry: null, tabs: [], hint: "", prompt: null });
}

// ------------------------------------------------------------------ persistence

var saveScheduled = false;

function windowById(id) {
    for (var i = 0; i < registry.length; ++i) {
        if (String(registry[i].internalId) === id) {
            return registry[i];
        }
    }
    return null;
}

function groupForSignature(signature) {
    for (var i = 0; i < store.groups.length; ++i) {
        if (State.groupSignature(store.groups[i]) === signature) {
            return store.groups[i];
        }
    }
    return null;
}

function persist() {
    if (!settings) {
        return;
    }
    try {
        settings.session = JSON.stringify(State.sessionSnapshot(store));
        settings.restore = JSON.stringify(refreshedRestoreRecord());
        settings.sync();
    } catch (error) {
        console.warn("tabgroups: could not store state: " + error);
    }
}

function schedulePersist() {
    if (saveScheduled) {
        return;
    }
    saveScheduled = true;
    schedule(400, function () {
        saveScheduled = false;
        persist();
    });
}

// The restore record describes every group we know of: the live ones (fresh) and
// the ones whose windows are gone (kept until their time to live runs out), so
// that a restart can rebuild them. Deliberate ungrouping drops the entry.
function refreshedRestoreRecord() {
    var now = Date.now();
    var stale = [];
    if (restoreRecord && restoreRecord.groups) {
        for (var i = 0; i < restoreRecord.groups.length; ++i) {
            var entry = restoreRecord.groups[i];
            if (!groupForSignature(State.entrySignature(entry))) {
                stale.push(entry);
            }
        }
    }
    var combined = State.restoreSnapshot(store, now).groups.concat(stale);
    combined.sort(function (a, b) {
        return (b.savedAt || 0) - (a.savedAt || 0);
    });
    var seen = [];
    var kept = [];
    for (var j = 0; j < combined.length && kept.length < 8; ++j) {
        var signature = State.entrySignature(combined[j]);
        if (seen.indexOf(signature) >= 0) {
            continue;
        }
        seen.push(signature);
        kept.push(combined[j]);
    }
    restoreRecord = State.pruneExpired({ version: State.VERSION, groups: kept }, config, now);
    return restoreRecord;
}

function forgetRestoreEntry(group) {
    if (restoreRecord) {
        State.forgetGroup(restoreRecord, group);
    }
}

// Rebuilds the groups that were open when the script last ran. Only windows that
// are still open take part; a group that lost members keeps the rest.
function restoreSession() {
    if (!settings || !settings.session) {
        return;
    }
    var saved = null;
    try {
        saved = JSON.parse(settings.session);
    } catch (error) {
        return;
    }
    var plan = State.sessionPlan(saved, windowById);
    for (var i = 0; i < plan.length; ++i) {
        var item = plan[i];
        var group = null;
        for (var j = 0; j < item.members.length; ++j) {
            if (!group) {
                group = Model.createGroup(store, item.members[j], item.geometry);
            } else {
                Model.addMember(group, item.members[j], item.geometry);
            }
        }
        group.geometry = item.geometry;
        group.activeIndex = Math.min(item.activeIndex, group.members.length - 1);
        applyGroup(group);
    }
}

function loadRestoreRecord() {
    restoreRecord = null;
    if (!settings || !settings.restore) {
        return;
    }
    try {
        restoreRecord = State.pruneExpired(JSON.parse(settings.restore), config, Date.now());
    } catch (error) {
        restoreRecord = null;
    }
}

// Best effort restore after a restart: groups whose windows no longer exist are
// matched against the windows that are appearing now.
function startPendingRestore() {
    if (!config.restoreAfterRestart || !restoreRecord || !restoreRecord.groups || restoreRecord.groups.length === 0) {
        return;
    }
    var pending = [];
    for (var i = 0; i < restoreRecord.groups.length; ++i) {
        var entry = restoreRecord.groups[i];
        if (!groupForSignature(State.entrySignature(entry))) {
            pending.push({ entry: entry, group: null });
        }
    }
    if (pending.length === 0) {
        return;
    }
    pendingRestore = { items: pending };
    resolvePendingRestore();
}

// Windows of a restarted session appear one at a time, so a saved group is
// rebuilt as soon as two of its windows are back and then grows while the rest
// arrive. An entry is only forgotten once all of its members are accounted for.
function resolvePendingRestore() {
    if (!pendingRestore) {
        return;
    }
    var now = Date.now();
    var ttl = config.restoreWindowMinutes * 60000;
    var taken = [];
    var entries = [];
    for (var i = 0; i < pendingRestore.items.length; ++i) {
        entries.push(pendingRestore.items[i].entry);
    }
    var results = State.coldMatches(entries, registry.slice(), config, now, taken);
    var changed = false;
    for (var j = 0; j < results.length; ++j) {
        var result = results[j];
        var item = null;
        for (var k = 0; k < pendingRestore.items.length; ++k) {
            if (pendingRestore.items[k].entry === result.entry) {
                item = pendingRestore.items[k];
                break;
            }
        }
        if (!item) {
            continue;
        }
        var fresh = [];
        for (var m = 0; m < result.members.length; ++m) {
            // A window that is already a tab (of this group or another one) stays
            // where it is: a window belongs to one group only.
            if (!Model.contains(store, result.members[m].window)) {
                fresh.push(result.members[m]);
            }
        }
        if (!item.group && fresh.length >= 2) {
            item.group = Model.createGroup(store, memberFromSlot(fresh[0]), result.entry.geometry);
            for (var n = 1; n < fresh.length; ++n) {
                Model.addMember(item.group, memberFromSlot(fresh[n]), result.entry.geometry);
            }
            changed = true;
        } else if (item.group) {
            for (var q = 0; q < fresh.length; ++q) {
                Model.addMember(item.group, memberFromSlot(fresh[q]), item.group.geometry);
                changed = true;
            }
        }
        if (item.group) {
            item.group.activeIndex = Math.min(result.entry.activeIndex || 0, item.group.members.length - 1);
            applyGroup(item.group);
        }
        if (result.complete || (now - (result.entry.savedAt || 0)) > ttl) {
            pendingRestore.items.splice(pendingRestore.items.indexOf(item), 1);
            changed = true;
        }
    }
    if (pendingRestore.items.length === 0) {
        pendingRestore = null;
    }
    if (changed) {
        persist();
        refresh();
    }
}

function memberFromSlot(member) {
    return {
        window: member.window,
        restore: member.slot.geometry,
        flags: originalFlagsOf(member.window)
    };
}

// ------------------------------------------------------------------ registry

export function registerWindow(window) {
    if (!window || findHook(window) || !isGroupable(window)) {
        return;
    }
    registry.push(window);
    connectWindow(window);
}

export function isGroupable(window) {
    if (!window.managed || window.deleted) {
        return false;
    }
    if (window.pid <= 0) {
        return false;   // KWin's own internal windows have no client process
    }
    if (window.dock || window.desktopWindow || window.popupWindow || window.appletPopup) {
        return false;
    }
    if (window.inputMethod || window.outline || window.splash) {
        return false;
    }
    if (window.notification || window.criticalNotification || window.onScreenDisplay) {
        return false;
    }
    if (window.comboBox || window.dndIcon || window.tooltip || window.menu) {
        return false;
    }
    if (window.popupMenu || window.dropdownMenu) {
        return false;
    }
    if (window.caption === overlayCaption) {
        return false;   // our own tab strip
    }
    return window.normalWindow || window.dialog || window.utility || window.toolbar;
}

export function connectWindow(window) {
    var handlers = {
        started: function () { onInteractiveStarted(window); },
        stepped: function (geometry) { onInteractiveStepped(window, geometry); },
        finished: function () { onInteractiveFinished(window); },
        geometry: function () { onFrameGeometryChanged(window); },
        minimized: function () { onMinimizedChanged(window); },
        maximized: function () { onMaximizedChanged(window); },
        attention: function () { refreshMember(window); },
        caption: function () { refreshMember(window); },
        fullscreen: function () { refresh(); },
        placement: function () { onPlacementChanged(window); },
        closed: function () { onWindowClosed(window); }
    };
    window.interactiveMoveResizeStarted.connect(handlers.started);
    window.interactiveMoveResizeStepped.connect(handlers.stepped);
    window.interactiveMoveResizeFinished.connect(handlers.finished);
    window.frameGeometryChanged.connect(handlers.geometry);
    window.minimizedChanged.connect(handlers.minimized);
    window.maximizedChanged.connect(handlers.maximized);
    window.demandsAttentionChanged.connect(handlers.attention);
    window.captionChanged.connect(handlers.caption);
    window.fullScreenChanged.connect(handlers.fullscreen);
    window.desktopsChanged.connect(handlers.placement);
    window.activitiesChanged.connect(handlers.placement);
    window.closed.connect(handlers.closed);
    hooks.push({ window: window, handlers: handlers });
}

export function disconnect(hook) {
    hook.window.interactiveMoveResizeStarted.disconnect(hook.handlers.started);
    hook.window.interactiveMoveResizeStepped.disconnect(hook.handlers.stepped);
    hook.window.interactiveMoveResizeFinished.disconnect(hook.handlers.finished);
    hook.window.frameGeometryChanged.disconnect(hook.handlers.geometry);
    hook.window.minimizedChanged.disconnect(hook.handlers.minimized);
    hook.window.maximizedChanged.disconnect(hook.handlers.maximized);
    hook.window.demandsAttentionChanged.disconnect(hook.handlers.attention);
    hook.window.captionChanged.disconnect(hook.handlers.caption);
    hook.window.fullScreenChanged.disconnect(hook.handlers.fullscreen);
    hook.window.desktopsChanged.disconnect(hook.handlers.placement);
    hook.window.activitiesChanged.disconnect(hook.handlers.placement);
    hook.window.closed.disconnect(hook.handlers.closed);
}

export function findHook(window) {
    for (var i = 0; i < hooks.length; ++i) {
        if (hooks[i].window === window) {
            return hooks[i];
        }
    }
    return null;
}

export function unregisterWindow(window) {
    delete originalFlags[String(window.internalId)];
    var hook = findHook(window);
    if (hook) {
        disconnect(hook);
        hooks.splice(hooks.indexOf(hook), 1);
    }
    var index = registry.indexOf(window);
    if (index >= 0) {
        registry.splice(index, 1);
    }
}

export function onWindowAdded(window) {
    if (shuttingDown) {
        return;
    }
    registerWindow(window);
    if (trackCover(window)) {
        refresh();
    }
    resolveOverlay();
    if (pendingRestore) {
        resolvePendingRestore();
    }
}

export function onWindowRemoved(window) {
    if (shuttingDown) {
        return;
    }
    unregisterWindow(window);
    untrackCover(window);
    refresh();
}

// ------------------------------------------------------------------ menus and popups

// The strip is kept above every other window, so it would cover a panel menu, a
// popup or a notification that opens over the title bar of a group. It steps
// aside while one of these overlaps it.
export function isCover(window) {
    if (!window || window.deleted || window.caption === overlayCaption) {
        return false;
    }
    return !!(window.popupWindow || window.appletPopup || window.popupMenu || window.dropdownMenu
              || window.menu || window.comboBox || window.tooltip || window.notification
              || window.criticalNotification || window.onScreenDisplay);
}

function trackCover(window) {
    if (!isCover(window) || covers.indexOf(window) >= 0) {
        return false;
    }
    covers.push(window);
    window.frameGeometryChanged.connect(refresh);   // a popup can be placed after it appears
    return true;
}

function untrackCover(window) {
    var index = covers.indexOf(window);
    if (index < 0) {
        return;
    }
    covers.splice(index, 1);
    window.frameGeometryChanged.disconnect(refresh);
}

function coveredBy(rect) {
    for (var i = 0; i < covers.length; ++i) {
        var window = covers[i];
        if (!window.deleted && !window.minimized && Util.intersectionArea(rect, Util.geometryOf(window)) > 0) {
            return window;
        }
    }
    return null;
}

export function onWindowClosed(window) {
    var group = Model.groupForWindow(store, window);
    unregisterWindow(window);
    if (prompt && (prompt.target === window || prompt.dragged === window)) {
        prompt = null;   // nothing left to ask about
    }
    if (drag.dragging === window) {
        Drag.reset(drag);   // closed in the middle of a move: no finish signal follows
        moving = null;
    }
    if (group) {
        removeFromGroup(group, window);
    }
    refresh();
}

export function onWindowActivated() {
    if (shuttingDown || suppress) {
        return;   // a consequence of our own state changes, the caller refreshes
    }
    if (prompt && ws.activeWindow !== prompt.target && ws.activeWindow !== prompt.dragged) {
        prompt = null;   // the user moved on without answering
    }
    adoptActiveWindow();
    refresh();
}

// The strip shows the tabs of a group and nothing else, so a title or attention
// change of a window that is not in one has nothing to update.
function refreshMember(window) {
    if (Model.contains(store, window)) {
        refresh();
    }
}

// KWin is the authority on which window has the focus. When it activates another
// tab of a group - a task bar entry, the window switcher, the application itself -
// that tab becomes the visible one, instead of the session and the group ending up
// disagreeing about which window is on screen.
function adoptActiveWindow() {
    var window = ws.activeWindow;
    var group = window ? Model.groupForWindow(store, window) : null;
    var member = group ? Model.memberFor(group, window) : null;
    if (member && (Model.activeMember(group) !== member || group.collapsed)) {
        activate(group, window);
    }
}

// ------------------------------------------------------------------ grouping

export function activeGroup() {
    return Model.groupForWindow(store, ws.activeWindow);
}

export function makeMember(window) {
    return {
        window: window,
        restore: Util.geometryOf(window),
        flags: originalFlagsOf(window)
    };
}

// The flags a window came with. Recorded once, so that a window which was an
// inactive tab before does not hand our own skip flags to its next group.
function originalFlagsOf(window) {
    var key = String(window.internalId);
    if (!originalFlags[key]) {
        originalFlags[key] = {
            skipTaskbar: !!window.skipTaskbar,
            skipSwitcher: !!window.skipSwitcher
        };
    }
    return originalFlags[key];
}

export function groupActiveWithNext() {
    var active = ws.activeWindow;
    if (!active || !isGroupable(active)) {
        return;
    }
    var partner = findPartner(Model.groupForWindow(store, active));
    if (partner) {
        groupPair(partner, active);
    }
}

export function findPartner(excludeGroup) {
    var active = ws.activeWindow;
    var best = null;
    var bestScore = -1;
    for (var i = 0; i < registry.length; ++i) {
        var window = registry[i];
        if (window === active || !isTarget(window)) {
            continue;
        }
        if (excludeGroup && Model.groupForWindow(store, window) === excludeGroup) {
            continue;
        }
        var score = 0;
        if (window.output === active.output) {
            score += 2;
        }
        if (window.stackingOrder > active.stackingOrder) {
            score += 1;
        }
        if (score > bestScore) {
            bestScore = score;
            best = window;
        }
    }
    return best;
}

export function onCurrentDesktop(window) {
    return window.onAllDesktops || window.desktops.indexOf(ws.currentDesktop) >= 0;
}

// A window the user can see and group with: on screen, on this desktop, and with
// a title. Invisible helper windows (often as large as the screen) have none.
function isTarget(window) {
    return !window.minimized && !window.deleted && onCurrentDesktop(window)
        && onCurrentActivity(window) && !!String(window.caption || "").trim();
}

// KWin hides a window that is not on the current activity without minimizing it,
// so it is out of sight and out of reach. No activities means all of them, and
// without the activity service there is no current one.
export function onCurrentActivity(window) {
    var activities = listOf(window.activities);
    var current = ws.currentActivity;
    return activities.length === 0 || !current || activities.indexOf(String(current)) >= 0;
}

// Makes `dragged` a tab of the group that owns `target`.
export function groupPair(target, dragged) {
    if (!target || !dragged || target === dragged || !isGroupable(dragged)) {
        return;
    }
    var targetGroup = Model.groupForWindow(store, target);
    var draggedGroup = Model.groupForWindow(store, dragged);
    if (targetGroup && targetGroup === draggedGroup) {
        return;
    }

    var geometry = Util.geometryOf(target);
    leaveGroup(dragged);
    setPlacement(dragged, placementOf(target));   // it joins the target where that is

    var group = targetGroup;
    if (!group) {
        group = Model.createGroup(store, makeMember(target), geometry);
    }
    Model.addMember(group, makeMember(dragged), geometry);
    group.geometry = geometry;
    Model.setActive(group, dragged);

    applyGroup(group);
    activate(group, dragged);
    refresh();
}

// What a drop means: the visible tab of a group stands for the whole group, since
// the group moved with it; any other window joins on its own.
function dropOnto(target, dragged) {
    var group = Model.groupForWindow(store, dragged);
    var active = group ? Model.activeMember(group) : null;
    if (active && active.window === dragged) {
        mergeGroup(target, group);
    } else {
        groupPair(target, dragged);
    }
}

// Moves every tab of `source` into the group of `target`, or into a new group with
// `target`. The tabs keep the geometry they return to when they leave, and the tab
// that was shown stays the shown one.
export function mergeGroup(target, source) {
    var targetGroup = Model.groupForWindow(store, target);
    if (!target || !source || targetGroup === source) {
        return;
    }
    var geometry = Util.geometryOf(target);
    var shown = Model.activeMember(source).window;
    var members = source.members.slice();
    var place = placementOf(target);
    for (var m = 0; m < members.length; ++m) {
        setPlacement(members[m].window, place);   // they join the target where that is
    }
    forgetRestoreEntry(source);
    if (moving === source) {
        moving = null;
    }
    Model.dissolve(store, source);

    var group = targetGroup;
    if (!group) {
        group = Model.createGroup(store, makeMember(target), geometry);
    }
    for (var i = 0; i < members.length; ++i) {
        Model.addMember(group, members[i], geometry);
    }
    group.geometry = geometry;

    activate(group, shown);
    refresh();
}

// Takes a window out of its group because it is about to join another one. The
// group it leaves stays where it is, and is dissolved if one window is left.
function leaveGroup(window) {
    var group = Model.groupForWindow(store, window);
    if (!group) {
        return;
    }
    Model.removeMember(group, window);
    if (group.members.length < 2) {
        dissolveGroup(group, false);
    } else {
        applyGroup(group);
    }
}

// Takes a closed or detached window out of its group. If it was the tab on screen,
// the next tab takes its place; a collapsed group stays collapsed, so that closing
// a tab never brings the others back on screen. A group left with one window is
// dissolved, which restores that window: closing a tab never takes the other
// window with it.
function removeFromGroup(group, window) {
    var member = Model.memberFor(group, window);
    if (!member) {
        return;
    }
    var wasShown = Model.activeMember(group) === member && !group.collapsed;
    Model.removeMember(group, window);
    if (group.members.length < 2) {
        dissolveGroup(group, true);
    } else if (wasShown) {
        activate(group, Model.activeMember(group).window);
    } else {
        applyGroup(group);
    }
}

// Turns the active group back into independent windows.
export function ungroupActive() {
    var group = activeGroup();
    if (group) {
        forgetRestoreEntry(group);
        dissolveGroup(group, true);
        persist();
        refresh();
    }
}

export function dissolveGroup(group, restoreGeometry) {
    var members = group.members.slice();
    for (var i = 0; i < members.length; ++i) {
        restoreMember(members[i], restoreGeometry);
    }
    if (moving === group) {
        moving = null;
    }
    Model.dissolve(store, group);
}

export function detachTab(index) {
    var group = activeGroup();
    if (!group || index < 0 || index >= group.members.length) {
        return;
    }
    forgetRestoreEntry(group);
    var member = group.members[index];
    restoreMember(member, true);
    removeFromGroup(group, member.window);
    persist();
    refresh();
}

export function switchTo(index) {
    var group = activeGroup();
    if (!group || index < 0 || index >= group.members.length) {
        return;
    }
    activate(group, group.members[index].window);
    refresh();
}

export function nextTab(delta) {
    var group = activeGroup();
    if (!group || group.members.length < 2) {
        return;
    }
    var count = group.members.length;
    var index = ((Model.activeIndex(group) + delta) % count + count) % count;
    switchTo(index);
}

export function reorderTab(from, to) {
    var group = activeGroup();
    if (group && Model.reorder(group, from, to)) {
        refresh();
    }
}

// Dragging the empty part of the strip moves the group the way its title bar
// would: the strip asks KWin for the move the "Move Window" shortcut starts, so the
// drag gets what a title bar drag gets - edge tiling, snapping, effects - and the
// group follows it, or drops onto another window, like after any other move.
export function moveGroup() {
    var group = activeGroup();
    var active = group ? Model.activeMember(group) : null;
    if (!active || !config.groupDragOnStrip || active.window.move === true) {
        return;   // KWin is already moving it
    }
    if (ws.activeWindow !== active.window) {
        requestFocus(active.window);   // the slot acts on the active window
    }
    ws.slotWindowMove();
}

// The move or resize of a group is over: bring the hidden tabs to its geometry.
function finishMove() {
    var group = moving;
    moving = null;
    if (group && store.groups.indexOf(group) >= 0) {
        applyGroup(group);
    }
}

// Makes `window` the visible tab of its group. The tab that is brought forward
// takes the focus before the tab that was shown before it is hidden: minimizing
// the focused window makes KWin activate some other window, which is what the task
// manager then reports as the active task.
export function activate(group, window) {
    var member = Model.memberFor(group, window);
    if (!member) {
        return;
    }
    group.collapsed = false;
    Model.setActive(group, window);
    showMember(group, member);
    requestFocus(window);
    hideMembers(group, window);
    ensureFocus(window);
}

// ------------------------------------------------------------------ application

// Makes the windows match the model: the visible tab first, so that hiding the
// others cannot take the focus away from it, then everyone else.
export function applyGroup(group) {
    var active = group ? Model.activeMember(group) : null;
    if (!active) {
        return;
    }
    showMember(group, active);
    if (!group.collapsed) {
        // A rebuilt group can have the focus on a tab other than its own visible
        // one; hiding that tab would bounce the focus onto an unrelated window.
        focusVisibleTab(group, active);
    }
    hideMembers(group, active.window);
}

// Geometry plus the state of the tab that is on screen.
function showMember(group, member) {
    suppress = true;
    setGeometry(member.window, group.geometry);
    applyState(member.window, memberState(group, member, true));
    suppress = false;
}

// Geometry, desktops and activities of the shown tab, plus the hidden state, for
// every other tab.
function hideMembers(group, activeWindow) {
    suppress = true;
    var place = placementOf(activeWindow);
    for (var i = 0; i < group.members.length; ++i) {
        var member = group.members[i];
        if (member.window === activeWindow) {
            continue;
        }
        setPlacement(member.window, place);
        setGeometry(member.window, group.geometry);
        applyState(member.window, memberState(group, member, false));
    }
    suppress = false;
}

function memberState(group, member, isActive) {
    return Policy.desiredState(member, isActive, config.hideInactive, group.collapsed);
}

function focusVisibleTab(group, active) {
    var focused = ws.activeWindow;
    if (!focused || focused === active.window) {
        return;
    }
    if (!Model.memberFor(group, focused)) {
        return;   // the focus is elsewhere, the group can wait
    }
    requestFocus(active.window);
}

// Activation is a request: KWin can turn it down (blocked focus changes, a window
// that cannot take input), so it is never assumed to have happened.
function requestFocus(window) {
    if (!window || window.deleted || ws.activeWindow === window) {
        return;
    }
    ws.raiseWindow(window);
    ws.activeWindow = window;
}

// KWin activates another window as soon as the focused one is minimized, so a
// switch that did not take is repeated once the state changes have settled.
function ensureFocus(window) {
    if (ws.activeWindow === window) {
        return;
    }
    schedule(60, function () {
        if (ws.activeWindow === window || !Model.contains(store, window)) {
            return;
        }
        requestFocus(window);
        refresh();
    });
}

export function applyState(window, state) {
    if (window.minimized !== state.minimized) {
        window.minimized = state.minimized;
    }
    if (window.skipTaskbar !== state.skipTaskbar) {
        window.skipTaskbar = state.skipTaskbar;
    }
    if (window.skipSwitcher !== state.skipSwitcher) {
        window.skipSwitcher = state.skipSwitcher;
    }
}

export function setGeometry(window, rect) {
    if (Util.same(Util.geometryOf(window), rect)) {
        return;
    }
    var wasSuppressed = suppress;
    suppress = true;
    window.frameGeometry = Util.toQtRect(rect);
    if (!Util.same(Util.geometryOf(window), rect)) {
        // Wayland clients may refuse a configure request once; nudge and retry.
        var actual = Util.geometryOf(window);
        window.frameGeometry = Util.toQtRect(Util.rect(rect.x, rect.y, actual.width, actual.height));
        window.frameGeometry = Util.toQtRect(rect);
    }
    suppress = wasSuppressed;
}

export function restoreMember(member, restoreGeometry) {
    var window = member.window;
    suppress = true;
    if (restoreGeometry && member.restore) {
        setGeometry(window, member.restore);
    }
    window.minimized = false;
    window.skipTaskbar = member.flags.skipTaskbar;
    window.skipSwitcher = member.flags.skipSwitcher;
    suppress = false;
}

// ------------------------------------------------------------------ window signals

export function onFrameGeometryChanged(window) {
    if (suppress) {
        return;
    }
    var group = Model.groupForWindow(store, window);
    if (!group) {
        return;
    }
    var active = Model.activeMember(group);
    if (!active || active.window !== window) {
        return;   // only the visible tab drives the shared geometry
    }
    var geometry = Util.geometryOf(window);
    if (Util.same(geometry, group.geometry)) {
        return;
    }
    group.previousGeometry = group.geometry;   // see geometryBeforeMaximize
    group.geometry = geometry;
    if (group === moving) {
        // Resizing every hidden tab on each step of a drag floods their clients
        // with configure requests; they catch up when the drag ends.
        refresh();
        return;
    }
    applyGroup(group);
    refresh();
}

// The shown tab went to another virtual desktop or activity (the user moved the
// group there): the hidden tabs go with it. A hidden tab that went elsewhere on its
// own is put back with its group.
export function onPlacementChanged(window) {
    if (suppress) {
        return;
    }
    var group = Model.groupForWindow(store, window);
    var active = group ? Model.activeMember(group) : null;
    if (!active) {
        return;
    }
    if (active.window === window) {
        hideMembers(group, window);
    } else {
        suppress = true;
        setPlacement(window, placementOf(active.window));
        suppress = false;
    }
    refresh();
}

// The virtual desktops and activities a window is on.
function placementOf(window) {
    return {
        allDesktops: !!window.onAllDesktops,
        desktops: listOf(window.desktops),
        activities: listOf(window.activities)
    };
}

function setPlacement(window, place) {
    if (place.allDesktops) {
        if (!window.onAllDesktops) {
            window.onAllDesktops = true;
        }
    } else if (window.onAllDesktops || !sameItems(listOf(window.desktops), place.desktops)) {
        window.desktops = place.desktops;
    }
    if (!sameItems(listOf(window.activities), place.activities)) {
        window.activities = place.activities;
    }
}

// A plain array from a QML list property.
function listOf(list) {
    var result = [];
    if (!list) {
        return result;
    }
    for (var i = 0; i < list.length; ++i) {
        result.push(list[i]);
    }
    return result;
}

// Same members, in any order. Desktops are compared by id: the QML engine may hand
// out different wrappers for the same desktop.
function sameItems(a, b) {
    var key = function (item) {
        return item && item.id !== undefined ? String(item.id) : String(item);
    };
    if (a.length !== b.length) {
        return false;
    }
    var keys = a.map(key);
    for (var i = 0; i < b.length; ++i) {
        if (keys.indexOf(key(b[i])) < 0) {
            return false;
        }
    }
    return true;
}

export function onMinimizedChanged(window) {
    if (suppress) {
        return;
    }
    var group = Model.groupForWindow(store, window);
    var member = group ? Model.memberFor(group, window) : null;
    if (!member) {
        return;
    }
    if (Model.activeMember(group) === member) {
        // The user minimized or restored the visible tab: the group follows it as
        // one unit, and keeps following while it is collapsed.
        group.collapsed = !!window.minimized;
        applyGroup(group);
        refresh();
        return;
    }
    if (window.minimized) {
        return;   // an inactive tab was minimized behind the group
    }
    // An inactive tab that becomes visible on its own is either the beginning of an
    // activation - KWin shows a window before it moves the focus - or a window that
    // was restored behind the group. Give KWin its moment, then put it back.
    schedule(60, function () {
        var current = Model.groupForWindow(store, window);
        var currentMember = current ? Model.memberFor(current, window) : null;
        if (!currentMember || current.collapsed) {
            return;
        }
        if (Model.activeMember(current) === currentMember || ws.activeWindow === window) {
            return;   // it is the visible tab now
        }
        if (!memberState(current, currentMember, false).minimized) {
            return;   // cover mode keeps the tab mapped
        }
        applyGroup(current);
        refresh();
    });
}

export function onMaximizedChanged(window) {
    if (suppress) {
        return;
    }
    if (window.maximizeMode !== 0) {
        // Moved to the top edge: maximized, not dropped (see dropUnlessSnapped).
        if (pendingDrop && pendingDrop.dragged === window) {
            pendingDrop = null;
            refresh();
        }
        if (prompt && prompt.dragged === window) {
            prompt = null;
            refresh();
        }
    }
    var group = Model.groupForWindow(store, window);
    if (!group) {
        return;
    }
    var active = Model.activeMember(group);
    if (!active || active.window !== window) {
        return;
    }
    var mode = window.maximizeMode;
    var vertical = mode === 1 || mode === 3;
    var horizontal = mode === 2 || mode === 3;
    var restore = mode !== 0 ? Util.toQtRect(geometryBeforeMaximize(group, window, vertical, horizontal)) : null;
    suppress = true;
    for (var i = 0; i < group.members.length; ++i) {
        var other = group.members[i].window;
        if (other === window) {
            continue;
        }
        if (restore) {
            other.setMaximize(vertical, horizontal, restore);
        } else {
            other.setMaximize(vertical, horizontal);
        }
    }
    suppress = false;
    // KWin needs a moment to settle on the maximized geometry.
    schedule(120, function () {
        var current = Model.activeMember(group);
        if (!current) {
            return;
        }
        group.geometry = Util.geometryOf(current.window);
        applyGroup(group);
        refresh();
    });
}

// What the hidden tabs of a group go back to when it is restored. KWin reports the
// maximized geometry of the shown tab before its new state, and the hidden tabs
// follow that geometry at once; maximized after that, they would restore to the
// maximized size. Once the shown tab fills the maximize area, the group geometry
// from before that change is the one to keep.
function geometryBeforeMaximize(group, window, vertical, horizontal) {
    var current = Util.geometryOf(window);
    if (!group.previousGeometry || typeof ws.clientArea !== "function") {
        return current;
    }
    var area = Util.copy(ws.clientArea(MAXIMIZE_AREA, window));
    var filled = Util.fills(current, area, vertical, horizontal);
    return filled ? group.previousGeometry : current;
}

// ------------------------------------------------------------------ mouse drags

export function onInteractiveStarted(window) {
    if (prompt) {
        prompt = null;   // a new drag replaces an unanswered question
        refresh();
    }
    var group = Model.groupForWindow(store, window);
    var active = group ? Model.activeMember(group) : null;
    moving = active && active.window === window ? group : null;
    Drag.begin(drag, window);
}

export function onInteractiveStepped(window, geometry) {
    // A resize is never a drop: only moving a window onto another one groups them.
    if (drag.dragging !== window || window.resize === true) {
        return;
    }
    var rect = Util.rect(Math.round(geometry.x), Math.round(geometry.y),
                         Math.round(geometry.width), Math.round(geometry.height));
    var target = Drag.update(drag, rect, Date.now(), dropCandidates(window), config);
    if (target || !drag.candidate) {
        refresh();   // the hint appears once armed and goes away with the target
    }
}

export function onInteractiveFinished(window) {
    if (drag.dragging !== window) {
        return;
    }
    var target = drag.armed && drag.candidate ? drag.candidate.window : null;
    Drag.reset(drag);
    finishMove();
    if (target) {
        dropUnlessSnapped(target, window);
    }
    refresh();
}

// A move that ends at a screen edge tiles or maximizes the window, and a window
// put into a tile or maximized was not meant to be dropped onto the window it
// passed over on the way. KWin asks for the tile as the move finishes, so that is
// known at once; a maximize is only reported once the client has resized, so the
// drop waits a moment for it (and onMaximizedChanged takes back a question that
// was asked before a slow client got there).
function dropUnlessSnapped(target, dragged) {
    if (snapped(dragged)) {
        return;
    }
    pendingDrop = { target: target, dragged: dragged };
    schedule(SNAP_DELAY, function () {
        var pending = pendingDrop;
        pendingDrop = null;
        if (!pending || pending.target.deleted || pending.dragged.deleted || snapped(pending.dragged)) {
            return;
        }
        dropOrAsk(pending.target, pending.dragged);
        refresh();
    });
}

function snapped(window) {
    return !!window.tile || window.maximizeMode !== 0;
}

function dropOrAsk(target, dragged) {
    if (config.promptOnDrop) {
        prompt = { target: target, dragged: dragged };
    } else {
        dropOnto(target, dragged);
    }
}

export function dropCandidates(dragged) {
    var candidates = [];
    var draggedGroup = Model.groupForWindow(store, dragged);
    for (var i = 0; i < registry.length; ++i) {
        var window = registry[i];
        if (window === dragged || !isTarget(window)) {
            continue;
        }
        var group = Model.groupForWindow(store, window);
        if (group && group === draggedGroup) {
            continue;
        }
        candidates.push({
            window: window,
            geometry: group ? group.geometry : Util.geometryOf(window)
        });
    }
    // Topmost first: the drop goes to the window seen under the drag (see
    // Drag.bestCandidate), not to a larger one behind it.
    candidates.sort(function (x, y) {
        return y.window.stackingOrder - x.window.stackingOrder;
    });
    return candidates;
}

export function acceptPrompt() {
    if (!prompt) {
        return;
    }
    var pending = prompt;
    prompt = null;
    dropOnto(pending.target, pending.dragged);
}

export function cancelPrompt() {
    prompt = null;
    refresh();
}

// ------------------------------------------------------------------ title bar clicks

// A double-click on the empty part of the strip: what a double-click on the title
// bar under it would do.
export function titlebarDoubleClick() {
    runTitlebarAction(Titlebar.actionFor(operationActions, options ? options.operationTitlebarDblClick : null));
}

// A single click on the empty part of the strip, `button` 1 (left), 2 (middle) or
// 3 (right), following the "active title bar" click settings.
export function titlebarClick(button) {
    var value = options ? options["commandActiveTitlebar" + button] : null;
    runTitlebarAction(Titlebar.actionFor(commandActions, value));
}

function runTitlebarAction(action) {
    var group = activeGroup();
    if (!action || prompt || drag.armed || !Policy.barVisible(group)) {
        return;   // the strip shows a question or a drop hint, not the title bar
    }
    var window = Model.activeMember(group).window;
    if (ws.activeWindow !== window) {
        requestFocus(window);   // the Workspace slots act on the active window
    }
    if (action.indexOf("slot:") === 0) {
        var slot = action.slice(5);
        if (typeof ws[slot] === "function") {
            ws[slot]();
        }
    } else if (action === "maximize") {
        window.setMaximize(true, true);
    } else if (action === "restore") {
        window.setMaximize(false, false);
    } else if (action === "untileOrRestore") {
        if (window.maximizeMode !== 0) {
            window.setMaximize(false, false);
        } else if (window.tile) {
            window.tile = null;
        }
    } else if (action === "above") {
        // KWin's MouseAbove: out of "below" first, otherwise keep above.
        if (window.keepBelow) {
            window.keepBelow = false;
        } else {
            window.keepAbove = true;
        }
    } else if (action === "below") {
        if (window.keepAbove) {
            window.keepAbove = false;
        } else {
            window.keepBelow = true;
        }
    }
}

// ------------------------------------------------------------------ tab strip window

// The strip is an internal window: KWin owns it, puts it above every other window
// and delivers mouse events to it without stealing the keyboard focus.
function resolveOverlay() {
    var list = allWindows();
    for (var i = 0; i < list.length; ++i) {
        if (list[i].caption !== overlayCaption) {
            continue;
        }
        var window = list[i];
        overlayWindow = window;
        if (!window.noBorder) {
            window.noBorder = true;
        }
        if (!window.skipTaskbar) {
            window.skipTaskbar = true;
        }
        return true;
    }
    overlayWindow = null;
    return false;
}

// KWin places internal windows itself, so the position has to be applied through
// the window's geometry (the size is under the strip's own control).
function positionOverlay(rect) {
    if (!overlayWindow || overlayWindow.deleted) {
        if (!resolveOverlay()) {
            schedule(80, function () {
                positionOverlay(rect);
            });
            return;
        }
    }
    var current = Util.geometryOf(overlayWindow);
    if (current.x === Math.round(rect.x) && current.y === Math.round(rect.y)) {
        return;
    }
    overlayWindow.frameGeometry = Util.toQtRect(Util.rect(rect.x, rect.y, current.width, current.height));
}

export function overlayShown() {
    // The strip is unmapped while hidden, so its window object is recreated on
    // every show; make sure KWin treats the fresh one correctly.
    if (!resolveOverlay()) {
        schedule(80, resolveOverlay);
    }
}

// ------------------------------------------------------------------ view model

export function setView(view) {
    if (!shuttingDown) {
        ui.setView(view);   // the strip may already be gone while the script is unloaded
    }
}

export function refresh() {
    if (shuttingDown || !ui) {
        return;
    }
    var view = { visible: false, geometry: null, tabs: [], hint: "", prompt: null,
                 dragOut: config.dragOut };
    var strip = null;

    if (prompt) {
        strip = stripFor(prompt.target);
        view.prompt = {
            text: "Group with " + Util.elide(nameOf(prompt.target), 24) + "?",
            accept: "Group",
            cancel: "Cancel"
        };
    } else if (drag.armed && drag.candidate) {
        strip = stripFor(drag.candidate.window);
        view.hint = "Release to group with " + Util.elide(nameOf(drag.candidate.window), 24);
    } else if (pendingDrop) {
        // Released, waiting to see whether the move snapped (dropUnlessSnapped):
        // the strip stays on the target instead of going away and coming back.
        strip = stripFor(pendingDrop.target);
        view.hint = config.promptOnDrop
            ? "Group with " + Util.elide(nameOf(pendingDrop.target), 24) + "?"
            : "Grouping with " + Util.elide(nameOf(pendingDrop.target), 24);
    } else {
        var group = activeGroup();
        if (Policy.barVisible(group) && !Model.activeMember(group).window.fullScreen) {
            strip = stripFor(ws.activeWindow);
        }
    }
    if (strip && !coveredBy(strip.geometry)) {   // a menu or popup over the strip hides it
        view.visible = true;
        view.geometry = strip.geometry;
        view.tabs = strip.tabs;
    }
    setView(view);
    if (view.visible && view.geometry) {
        positionOverlay(view.geometry);
    }
    if (!drag.dragging && !moving) {
        schedulePersist();   // a drag is saved once, when it ends
    }
}

// Where the strip goes for `window` and what it lists: the title bar and tabs of
// its group, or the window's own title bar when it is not in a group.
function stripFor(window) {
    var group = Model.groupForWindow(store, window);
    if (!group) {
        return { geometry: Policy.barRect(Util.geometryOf(window), window, config, desktopCount()), tabs: [] };
    }
    var shown = Model.activeMember(group).window;
    return { geometry: Policy.barRect(group.geometry, shown, config, desktopCount()), tabs: tabsFor(group) };
}

// Virtual desktops in the session; the on-all-desktops button is only drawn when
// there is more than one.
function desktopCount() {
    return ws.desktops && ws.desktops.length ? ws.desktops.length : 1;
}

// The name shown for a window: its title, or its application when it has none.
export function nameOf(window) {
    var caption = String(window.caption || "").trim();
    return caption || State.appIdOf(window) || "Untitled window";
}

export function tabsFor(group) {
    var active = Model.activeMember(group);
    var tabs = [];
    for (var i = 0; i < group.members.length; ++i) {
        var window = group.members[i].window;
        tabs.push({
            title: nameOf(window),
            active: !!active && window === active.window,
            attention: !!window.demandsAttention
        });
    }
    return tabs;
}

// ------------------------------------------------------------------ timers

// Runs `callback` once after `delay` ms, unless the script is unloaded first.
export function schedule(delay, callback) {
    scheduler(delay, function () {
        if (shuttingDown) {
            return;
        }
        try {
            callback();
        } catch (error) {
            console.warn("tabgroups: " + error);
        }
    });
}
