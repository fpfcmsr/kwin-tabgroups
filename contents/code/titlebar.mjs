// What a click on the empty part of the tab strip does. The strip covers the title
// bar, so it follows the Titlebar Actions picked in System Settings, which KWin
// hands to scripts as Options.operationTitlebarDblClick (a WindowOperation) and
// Options.commandActiveTitlebar1/2/3 (MouseCommands).
//
// The enum values are looked up by name on the running KWin: values shift between
// versions (UntileOrRestoreOp was added in the middle of WindowOperation), and a
// wrong number would run the wrong action.
//
// An action is either "slot:<name>", a Workspace slot that acts on the active
// window exactly like the matching shortcut, or one of the names the controller
// handles itself: "maximize", "restore", "untileOrRestore", "above", "below".

// Options::WindowOperation, the double-click setting.
export var OPERATIONS = {
    MaximizeOp: "slot:slotWindowMaximize",
    UntileOrRestoreOp: "untileOrRestore",
    MinimizeOp: "slot:slotWindowMinimize",
    MoveOp: "slot:slotWindowMove",
    ResizeOp: "slot:slotWindowResize",
    CloseOp: "slot:slotWindowClose",
    OnAllDesktopsOp: "slot:slotWindowOnAllDesktops",
    KeepAboveOp: "slot:slotWindowAbove",
    KeepBelowOp: "slot:slotWindowBelow",
    HMaximizeOp: "slot:slotWindowMaximizeHorizontal",
    VMaximizeOp: "slot:slotWindowMaximizeVertical",
    LowerOp: "slot:slotWindowLower",
    FullScreenOp: "slot:slotWindowFullScreen",
    NoBorderOp: "slot:slotWindowNoBorder"
};

// Options::MouseCommand, the single click settings. Raise and activate commands
// are left out: the strip only shows on the active window, which is already raised.
export var COMMANDS = {
    MouseOperationsMenu: "slot:slotWindowOperations",
    MouseLower: "slot:slotWindowLower",
    MouseMaximize: "maximize",
    MouseRestore: "restore",
    MouseMinimize: "slot:slotWindowMinimize",
    MouseClose: "slot:slotWindowClose",
    MouseAbove: "above",
    MouseBelow: "below"
};

// Turns { EnumName: action } into { value: action } using the enum values that
// `source` (the Options object) reports. Names the running KWin does not know are
// skipped.
export function resolve(names, source) {
    var table = {};
    if (!source) {
        return table;
    }
    for (var name in names) {
        var value = source[name];
        if (typeof value === "number") {
            table[value] = names[name];
        }
    }
    return table;
}

// The action for the value a setting currently holds, or null for none.
export function actionFor(table, value) {
    return typeof value === "number" && table[value] ? table[value] : null;
}
