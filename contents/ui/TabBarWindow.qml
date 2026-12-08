// The tab strip window.
//
// It must be the root of its own QML file: a Window declared inside an Item would
// become a transient child of a parent window, and a script has no parent window.
// KWin creates an internal window for it, keeps it above all other windows and
// delivers mouse events to it without taking the keyboard focus away.

import QtQuick
import QtQuick.Window as QW

QW.Window {
    id: overlay

    property var ctl: null
    property var view: ({ visible: false, geometry: null, tabs: [], hint: "", prompt: null, dragOut: 48 })
    property int menuIndex: -1
    property real menuClosedAt: 0   // when KWin last closed the menu after a click elsewhere

    signal shown()

    // The strip follows the colour scheme and font of the session.
    SystemPalette {
        id: colors

        colorGroup: SystemPalette.Active
    }

    // `color` with its opacity replaced by `alpha`.
    function tint(color, alpha) {
        return Qt.rgba(color.r, color.g, color.b, alpha);
    }

    title: "tabgroups-overlay"
    flags: Qt.FramelessWindowHint | Qt.WindowDoesNotAcceptFocus
    color: "transparent"
    visible: false
    // The position is applied by the controller through the window's geometry:
    // KWin places internal windows itself. Only the size is driven from here.
    width: view.geometry ? view.geometry.width : 480
    height: view.geometry ? view.geometry.height : 30

    onVisibleChanged: if (visible) {
        shown();
    }

    // Opens the menu of tab `index` under the click at `stripX`, kept under the strip
    // near its right end. The popup is placed here, once, and never follows the strip
    // by binding: a geometry change reaching a popup that KWin has already closed
    // crashes KWin.
    function openMenu(index, stripX) {
        menu.x = overlay.x + Math.max(0, Math.min(stripX, overlay.width - menu.width));
        menu.y = overlay.y + overlay.height;
        overlay.menuIndex = index;
    }

    // A menu entry: the menu closes first, and the action runs once the click that
    // chose it has been handled; the action can hide the strip and the popup with it.
    function runFromMenu(action) {
        var index = overlay.menuIndex;
        overlay.menuIndex = -1;
        Qt.callLater(function () {
            if (overlay.ctl) {
                action(index);
            }
        });
    }

    function applyView(next) {
        overlay.view = next;
        if (!next.visible) {
            overlay.menuIndex = -1;
        }
        overlay.visible = next.visible;
    }

    // Position inside the row of tabs where a tab dropped at `localX` belongs.
    function dropIndex(index, localX) {
        var item = tabRepeater.itemAt(index);
        if (!item) {
            return index;
        }
        var pointerX = item.x + localX;
        var best = index;
        var bestDistance = Number.MAX_VALUE;
        for (var i = 0; i < tabRepeater.count; ++i) {
            var other = tabRepeater.itemAt(i);
            var distance = Math.abs(pointerX - (other.x + other.width / 2));
            if (distance < bestDistance) {
                bestDistance = distance;
                best = i;
            }
        }
        return best;
    }

    Rectangle {
        id: strip

        anchors.top: parent.top
        anchors.left: parent.left
        anchors.right: parent.right
        height: overlay.view.geometry ? overlay.view.geometry.height : 30
        color: overlay.tint(colors.window, 0.94)
        border.width: 1
        border.color: overlay.tint(colors.windowText, 0.14)
        radius: 5
        clip: true

        // Dragging the empty part of the strip moves the whole group, with KWin's
        // own window move. Clicks on it do what the same click on the title bar
        // underneath would do.
        MouseArea {
            id: stripDrag

            anchors.fill: parent
            acceptedButtons: Qt.LeftButton | Qt.MiddleButton | Qt.RightButton
            property real pressX: 0
            property real pressY: 0
            property bool moveRequested: false

            onPressed: function (mouse) {
                pressX = mouse.x;
                pressY = mouse.y;
                moveRequested = false;
            }
            onPositionChanged: function (mouse) {
                if (moveRequested || !(pressedButtons & Qt.LeftButton) || !overlay.ctl) {
                    return;
                }
                var distance = Qt.styleHints.startDragDistance;
                if (Math.abs(mouse.x - pressX) < distance && Math.abs(mouse.y - pressY) < distance) {
                    return;   // a click, or the shake of a double-click
                }
                moveRequested = true;   // KWin takes the drag from here, once
                overlay.menuIndex = -1;
                overlay.ctl.moveGroup();
            }
            onClicked: function (mouse) {
                overlay.menuIndex = -1;
                if (overlay.ctl && mouse.button !== Qt.LeftButton) {
                    overlay.ctl.titlebarClick(mouse.button === Qt.MiddleButton ? 2 : 3);
                }
            }
            onDoubleClicked: function (mouse) {
                if (overlay.ctl && mouse.button === Qt.LeftButton) {
                    overlay.ctl.titlebarDoubleClick();
                }
            }
        }

        Row {
            id: tabRow

            anchors.left: parent.left
            anchors.leftMargin: 4
            anchors.right: ungroupButton.left
            anchors.rightMargin: 4
            anchors.top: parent.top
            anchors.bottom: parent.bottom
            spacing: 2

            Repeater {
                id: tabRepeater

                model: overlay.view.tabs

                delegate: Rectangle {
                    id: tabItem

                    required property var modelData
                    required property int index

                    height: Math.max(tabRow.height - 4, 18)
                    width: Math.min(240, Math.max(96, tabLabel.implicitWidth + 18))
                    anchors.verticalCenter: parent.verticalCenter
                    radius: 4
                    color: tabItem.modelData.active
                           ? colors.highlight
                           : (tabItem.modelData.attention
                              ? Qt.rgba(0.93, 0.55, 0.11, 0.85)
                              : (tabMouse.containsMouse ? overlay.tint(colors.windowText, 0.12) : "transparent"))

                    Text {
                        id: tabLabel

                        anchors.left: parent.left
                        anchors.leftMargin: 8
                        anchors.right: parent.right
                        anchors.rightMargin: 8
                        anchors.verticalCenter: parent.verticalCenter
                        text: tabItem.modelData.title
                        color: tabItem.modelData.active ? colors.highlightedText : colors.windowText
                        elide: Text.ElideRight
                    }

                    MouseArea {
                        id: tabMouse

                        anchors.fill: parent
                        hoverEnabled: true
                        acceptedButtons: Qt.LeftButton | Qt.MiddleButton | Qt.RightButton
                        property real pressX: 0
                        property bool dragging: false

                        onPressed: function (mouse) {
                            pressX = mouse.x;
                            dragging = false;
                        }
                        onPositionChanged: function (mouse) {
                            if (pressed && Math.abs(mouse.x - pressX) > 8) {
                                dragging = true;
                            }
                        }
                        onReleased: function (mouse) {
                            if (!overlay.ctl) {
                                return;
                            }
                            if (tabMouse.dragging) {
                                var outside = mouse.x < -overlay.view.dragOut
                                            || mouse.x > tabItem.width + overlay.view.dragOut;
                                if (outside) {
                                    overlay.ctl.detachTab(tabItem.index);
                                } else {
                                    overlay.ctl.reorderTab(tabItem.index,
                                                            overlay.dropIndex(tabItem.index, mouse.x));
                                }
                            } else if (mouse.button === Qt.MiddleButton) {
                                overlay.ctl.detachTab(tabItem.index);
                            } else if (mouse.button === Qt.RightButton) {
                                // The press of this click may just have closed the menu
                                // (a click outside it): that click only closes it.
                                if (Date.now() - overlay.menuClosedAt <= 300) {
                                    // this click only closed it
                                } else if (overlay.menuIndex === tabItem.index) {
                                    overlay.menuIndex = -1;
                                } else {
                                    overlay.openMenu(tabItem.index, tabItem.mapToItem(strip, mouse.x, 0).x);
                                }
                            } else {
                                overlay.menuIndex = -1;
                                overlay.ctl.switchTo(tabItem.index);
                            }
                            tabMouse.dragging = false;
                        }
                    }
                }
            }
        }

        Rectangle {
            id: ungroupButton

            anchors.right: parent.right
            anchors.rightMargin: 4
            anchors.verticalCenter: parent.verticalCenter
            width: 20
            height: 20
            radius: 4
            visible: overlay.view.tabs.length > 1
            color: ungroupMouse.containsMouse ? overlay.tint(colors.windowText, 0.16) : "transparent"

            Text {
                anchors.centerIn: parent
                text: "×"
                color: colors.windowText
            }

            MouseArea {
                id: ungroupMouse

                anchors.fill: parent
                hoverEnabled: true
                onClicked: if (overlay.ctl) {
                    overlay.ctl.ungroupAll();
                }
            }
        }

        // Drop hint and confirmation take over the strip while they are up.
        Rectangle {
            id: message

            anchors.fill: parent
            z: 10
            radius: 5
            color: overlay.tint(colors.window, 0.97)
            visible: overlay.view.hint !== "" || overlay.view.prompt !== null

            Row {
                anchors.centerIn: parent
                spacing: 10

                Text {
                    anchors.verticalCenter: parent.verticalCenter
                    color: colors.windowText
                    text: overlay.view.prompt ? overlay.view.prompt.text : overlay.view.hint
                }

                Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    width: 62
                    height: 20
                    radius: 4
                    color: acceptMouse.containsMouse ? Qt.lighter(colors.highlight, 1.2) : colors.highlight
                    visible: overlay.view.prompt !== null

                    Text {
                        anchors.centerIn: parent
                        color: colors.highlightedText
                        text: overlay.view.prompt ? overlay.view.prompt.accept : ""
                    }

                    // The button is drawn small, but takes clicks over the full height
                    // of the strip and half the gap to its neighbours: a click at its
                    // edge is meant for it, not for the strip behind.
                    MouseArea {
                        id: acceptMouse

                        anchors.centerIn: parent
                        width: parent.width + 10
                        height: strip.height
                        hoverEnabled: true
                        onClicked: if (overlay.ctl) {
                            overlay.ctl.acceptPrompt();
                        }
                    }
                }

                Rectangle {
                    anchors.verticalCenter: parent.verticalCenter
                    width: 62
                    height: 20
                    radius: 4
                    color: overlay.tint(colors.windowText, cancelMouse.containsMouse ? 0.28 : 0.16)
                    visible: overlay.view.prompt !== null

                    Text {
                        anchors.centerIn: parent
                        color: colors.windowText
                        text: overlay.view.prompt ? overlay.view.prompt.cancel : ""
                    }

                    MouseArea {
                        id: cancelMouse

                        anchors.centerIn: parent
                        width: parent.width + 10
                        height: strip.height
                        hoverEnabled: true
                        onClicked: if (overlay.ctl) {
                            overlay.ctl.cancelPrompt();
                        }
                    }
                }
            }
        }
    }

    // Context menu for a tab, in a popup window of its own: KWin closes a popup
    // when the user clicks anywhere outside it, as it does for its own menus.
    QW.Window {
        id: menu

        transientParent: overlay
        flags: Qt.Popup | Qt.FramelessWindowHint
        color: "transparent"
        // Placed by openMenu(), not bound to the strip.
        width: 150
        height: 56
        visible: overlay.menuIndex >= 0

        // Closed by KWin after a click elsewhere.
        onVisibleChanged: if (!visible && overlay.menuIndex >= 0) {
            overlay.menuClosedAt = Date.now();
            overlay.menuIndex = -1;
        }

        Rectangle {
            anchors.fill: parent
            radius: 5
            color: overlay.tint(colors.window, 0.97)
            border.width: 1
            border.color: overlay.tint(colors.windowText, 0.14)

            Column {
                anchors.fill: parent
                anchors.margins: 4
                spacing: 2

                Rectangle {
                    width: parent.width
                    height: 24
                    radius: 3
                    color: detachMouse.containsMouse ? overlay.tint(colors.windowText, 0.14) : "transparent"

                    Text {
                        anchors.left: parent.left
                        anchors.leftMargin: 8
                        anchors.verticalCenter: parent.verticalCenter
                        color: colors.windowText
                        text: "Detach this tab"
                    }

                    MouseArea {
                        id: detachMouse

                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: overlay.runFromMenu(function (index) {
                            overlay.ctl.detachTab(index);
                        })
                    }
                }

                Rectangle {
                    width: parent.width
                    height: 24
                    radius: 3
                    color: ungroupAllMouse.containsMouse ? overlay.tint(colors.windowText, 0.14) : "transparent"

                    Text {
                        anchors.left: parent.left
                        anchors.leftMargin: 8
                        anchors.verticalCenter: parent.verticalCenter
                        color: colors.windowText
                        text: "Ungroup all"
                    }

                    MouseArea {
                        id: ungroupAllMouse

                        anchors.fill: parent
                        hoverEnabled: true
                        onClicked: overlay.runFromMenu(function () {
                            overlay.ctl.ungroupAll();
                        })
                    }
                }
            }
        }
    }
}
