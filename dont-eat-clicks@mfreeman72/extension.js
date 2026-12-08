// -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*-

// Don't Eat Clicks
//
// Controls what happens to panel clicks while an applet menu is open.
//
//   cinnamon-default  Cinnamon as usual: a click outside the open menu only
//                     closes it, so a second click is needed to open another.
//   single-click      Clicking another applet closes the open menu and lets the
//                     click reach that applet, which opens its own menu.
//   dont-eat-clicks   As single-click, plus moving the mouse onto another
//                     applet switches menus without clicking. The menu stays
//                     open until another applet is reached or it is clicked.
//   hover             No clicking at all: the menu of the applet under the
//                     pointer opens by itself, and closes as soon as the
//                     pointer leaves both the menu and the icon it belongs to.
//
// A "menu" here is whatever the thing under the pointer would open when
// clicked: an applet's own menu, a menu registered for one of its items (a
// window menu bar button, a tray icon), or a menu the applet builds on demand.
// Applets that build menus on demand can expose openMenuForActor(actor,
// animate), returning true once a menu is on its way, and honouring animate
// (false = no opening animation, for menus opened by the pointer alone).

const Clutter = imports.gi.Clutter;
const GLib = imports.gi.GLib;
const PopupMenu = imports.ui.popupMenu;
const Settings = imports.ui.settings;

const MODE_CINNAMON = "cinnamon-default";
const MODE_SINGLE_CLICK = "single-click";
const MODE_SWITCH = "dont-eat-clicks";
const MODE_HOVER = "hover";

// How often the pointer is checked while a panel menu is open, and how long it
// has to rest on another applet before that applet's menu replaces the open
// one. The poll runs at about frame rate so it notices the pointer arriving
// almost at once; the short dwell is only there to keep a menu from flickering
// open while the pointer skips over an applet without stopping on it.
const POLL_INTERVAL_MS = 16;
const HOVER_DWELL_MS = 30;

// Hover mode opens menus by itself, so it waits a little longer before the
// first one appears, and gives the pointer time to travel from an icon into the
// menu it just opened before closing it again.
const HOVER_OPEN_DWELL_MS = 120;
const HOVER_CLOSE_DWELL_MS = 250;

let uuid = "dont-eat-clicks@mfreeman72";

let settings = null;
let bindings = null;
let mode = MODE_CINNAMON;

let capturedEventId = 0;
let pollId = 0;

let pendingTarget = null;
let pendingSince = 0;
let switching = false;

// The panel actors the extension is holding highlighted (see _updateHover),
// every actor it has ever highlighted (see _clearStaleHover), and the icon
// whose menu was just closed by a click in Hover mode.
let hoveredActors = [];
let watchedActors = [];
let dismissedTarget = null;

function _resetPending() {
    pendingTarget = null;
    pendingSince = 0;
}

// The applet whose actor is `actor` or one of its ancestors, if any.
function _appletForActor(actor) {
    while (actor) {
        if (actor._applet)
            return actor._applet;
        actor = actor.get_parent();
    }
    return null;
}

function _actorAt(x, y) {
    return global.stage.get_actor_at_pos(Clutter.PickMode.REACTIVE, x, y);
}

// Every menu the applet registered, whichever manager holds it: applets keep
// their managers in different properties (menuManager, _menuManager,
// _menusManager, overflowMenuManager, ...), so managers are found by shape.
function _registeredMenus(applet) {
    const menus = [];
    const add = menu => {
        if (menu instanceof PopupMenu.PopupMenu && menus.indexOf(menu) === -1)
            menus.push(menu);
    };

    let keys;
    try {
        keys = Object.keys(applet);
    } catch (e) {
        return menus;
    }

    for (const key of keys) {
        let value;
        try {
            value = applet[key];
        } catch (e) {
            continue;
        }

        if (!value)
            continue;

        if (value instanceof PopupMenu.PopupMenu) {
            add(value);
        } else if (Array.isArray(value._menus)) {
            for (const menu of value._menus)
                add(menu);
        } else if (Array.isArray(value)) {
            for (const menu of value)
                add(menu);
        } else if (typeof value === 'object' && applet.actor) {
            // Some applets keep their menu on a helper object (weather has it on
            // this.ui). Only an applet-level menu counts here, so a helper's
            // per-item menus are left alone.
            for (const prop of ['menu', '_menu']) {
                let nested;
                try {
                    nested = value[prop];
                } catch (e) {
                    continue;
                }
                if (nested instanceof PopupMenu.PopupMenu && nested.sourceActor === applet.actor)
                    add(nested);
            }
        }
    }

    return menus;
}

// The applet's own menu: the one its box opens when the applet is clicked.
function _appletMenu(applet) {
    if (!applet || !applet.actor)
        return null;

    for (const menu of _registeredMenus(applet)) {
        if (menu !== applet._applet_context_menu && menu.sourceActor === applet.actor)
            return menu;
    }

    return null;
}

// The menu registered for the thing under the pointer: a menu bar entry, a tray
// icon, a launcher button, and so on.
function _menuForActor(applet, actor) {
    if (!applet || !actor)
        return null;

    const menus = _registeredMenus(applet);
    let current = actor;

    while (current) {
        for (const menu of menus) {
            if (menu !== applet._applet_context_menu && menu.sourceActor === current)
                return menu;
        }

        if (current === applet.actor)
            break;

        current = current.get_parent();
    }

    return null;
}

// What a click on `actor` would open: a menu the applet builds on demand, a
// registered menu, or the applet's own menu.
function _menuTargetFor(applet, actor) {
    if (!applet || !actor)
        return null;

    // An applet that builds menus on demand decides what its items show; the
    // menu it may still hold from its last opening is stale.
    if (typeof applet.openMenuForActor === "function")
        return { applet, actor, menu: null, onDemand: true };

    const menu = _menuForActor(applet, actor);
    if (menu)
        return { applet, actor, menu };

    const own = _appletMenu(applet);
    return own ? { applet, actor, menu: own } : null;
}

// A key that stays the same while the pointer moves around one target, so the
// dwell is not restarted by every pixel of movement.
function _targetKey(target) {
    if (!target)
        return null;

    if (target.menu)
        return target.menu;

    let actor = target.actor;
    while (actor && target.applet && actor !== target.applet.actor) {
        if (actor._delegate)
            return actor._delegate;
        actor = actor.get_parent();
    }

    return target.applet;
}

// Whether the pointer is on the thing that owns the open menu, in which case
// the applet closes it the usual way.
function _isCurrentMenuSource(current, actor) {
    const source = current && current.menu ? current.menu.sourceActor : null;
    if (!source || !actor)
        return false;

    if (typeof source.is_finalized === "function" && source.is_finalized())
        return false;

    return source === actor || source.contains(actor);
}

// Whether the pointer is on a menu that is open, a submenu included: the menu
// the pointer is inside belongs to the current state, whatever its source.
function _pointerInMenu(actor) {
    if (!actor)
        return false;

    for (const menu of global.menuStack || []) {
        if (!menu || !menu.isOpen || !menu.actor)
            continue;

        if (typeof menu.actor.is_finalized === "function" && menu.actor.is_finalized())
            continue;

        if (menu.actor === actor || menu.actor.contains(actor))
            return true;
    }

    return false;
}

function _isAppletBox(actor) {
    try {
        const classes = typeof actor.get_style_class_name === "function" ?
            actor.get_style_class_name() || "" : "";
        return classes.split(/\s+/).indexOf("applet-box") !== -1;
    } catch (e) {
        return false;
    }
}

// The actor under the pointer and its ancestors, the way Cinnamon marks the
// panel hovered when no menu holds the grab, up to the applet's box: the theme
// highlights the box (.applet-box:hover), so the icon and label inside it are
// not enough. Actors whose applet draws the highlight itself (a tray icon
// keeping its button lit while its menu is open) stop tracking hover, and are
// left out.
function _hoverChain(actor, applet) {
    const chain = [];
    let current = actor;

    while (current) {
        if (current.track_hover !== false && typeof current.add_style_pseudo_class === "function")
            chain.push(current);

        if (_isAppletBox(current) || (applet && current === applet.actor))
            break;

        current = current.get_parent();
    }

    return chain;
}

function _releaseHover(actor) {
    try {
        if (typeof actor.is_finalized === "function" && actor.is_finalized())
            return;

        // Clear St's own hover state as well as the pseudo class: a later
        // sync_hover() would otherwise find the pointer still recorded on this
        // actor and light it up again.
        if (actor.hover)
            actor.hover = false;

        actor.remove_style_pseudo_class("hover");
    } catch (e) { /* the actor may be going away */ }
}

function _isHovered(actor) {
    try {
        return !!actor.hover ||
            (typeof actor.has_style_pseudo_class === "function" &&
                actor.has_style_pseudo_class("hover"));
    } catch (e) {
        return false;
    }
}

function _actorHasPoint(actor, x, y) {
    try {
        const [ax, ay] = actor.get_transformed_position();
        const [aw, ah] = actor.get_transformed_size();
        return x >= ax && x <= ax + aw && y >= ay && y <= ay + ah;
    } catch (e) {
        return false;
    }
}

// A menu holds the panel's input grab, so the applet under the pointer never
// sees the pointer leave - and St keeps the pointer recorded on it. When the
// grab ends, an applet calling sync_hover() (the tray applet does whenever one
// of its icons closes its own menu) hands the hover back from that stale
// record, and the item stays lit with the mouse nowhere near it. Keep every
// actor the extension has highlighted, and take the highlight away again as
// soon as the pointer is not on it.
function _clearStaleHover() {
    if (!watchedActors.length)
        return;

    const [x, y] = global.get_pointer();

    for (let i = watchedActors.length - 1; i >= 0; i--) {
        const actor = watchedActors[i];

        try {
            if (!actor || (typeof actor.is_finalized === "function" && actor.is_finalized())) {
                watchedActors.splice(i, 1);
                continue;
            }
        } catch (e) {
            watchedActors.splice(i, 1);
            continue;
        }

        // An item an applet keeps lit itself (a tray icon whose menu is open)
        // has its hover tracking paused: that highlight is the applet's to
        // clear, not ours.
        if (actor.track_hover === false || actor._menuHighlight)
            continue;

        if (_isHovered(actor) && !_actorHasPoint(actor, x, y))
            _releaseHover(actor);
    }
}

// While a menu has the pointer grab the panel gets no enter and leave events,
// so the applet under the pointer loses its highlight as soon as its menu
// opens - it looks as if the mouse were still on whichever applet it came from.
// Hold the highlight on the applet under the pointer, and take it away again
// when the pointer moves on.
function _updateHover(actor, applet) {
    const chain = actor ? _hoverChain(actor, applet) : [];

    for (const previous of hoveredActors) {
        if (chain.indexOf(previous) === -1)
            _releaseHover(previous);
    }

    hoveredActors = chain;

    for (const current of chain) {
        if (watchedActors.indexOf(current) === -1)
            watchedActors.push(current);

        try {
            if (current.has_style_pseudo_class && current.has_style_pseudo_class("hover"))
                continue;
            current.add_style_pseudo_class("hover");
        } catch (e) { /* the actor may be going away */ }
    }
}

// The applet menu that is currently open, if any. Submenus are skipped: their
// source is a menu item, not the applet, so the top level menu they belong to
// is found instead.
function _findOpenAppletMenu() {
    const stack = global.menuStack || [];

    for (let i = stack.length - 1; i >= 0; i--) {
        const menu = stack[i];
        if (!menu || !menu.isOpen || !menu.sourceActor)
            continue;

        if (typeof menu.sourceActor.is_finalized === "function" && menu.sourceActor.is_finalized())
            continue;

        const applet = _appletForActor(menu.sourceActor);
        if (!applet || menu === applet._applet_context_menu)
            continue;

        return { applet, menu };
    }

    return null;
}

// Closes a menu along with any submenus it opened.
function _closeMenuTree(menu) {
    if (!menu)
        return;

    if (menu.actor && typeof menu.actor.is_finalized === "function" && menu.actor.is_finalized())
        return;

    for (const child of (menu._childMenus || []).slice())
        _closeMenuTree(child);

    if (menu.isOpen)
        menu.close(false);
}

// A menu taking the panel's modal grab blocks enter and motion events, so the
// button the pointer moved onto does not know it is hovered and would ignore
// the click that follows. Refresh the hover of the chain being clicked, the way
// Cinnamon does when a menu closes.
function _syncHover(applet, actor) {
    let current = actor;

    while (current) {
        if (current.track_hover && typeof current.sync_hover === "function") {
            try {
                current.sync_hover();
            } catch (e) { /* the actor may be going away */ }
        }

        if (current === applet.actor)
            break;

        current = current.get_parent();
    }
}

// Opens the target's menu. Animated when a click asked for it; menus that
// appear because the pointer arrived do so at once, the way Cinnamon's own
// menus do when they are switched rather than opened.
function _openTarget(target, animate) {
    if (!target)
        return false;

    if (target.onDemand)
        return !!target.applet.openMenuForActor(target.actor, animate);

    if (!target.menu || target.menu.isOpen)
        return false;

    if (target.applet._applet_tooltip)
        target.applet._applet_tooltip.hide();

    target.menu.open(animate !== false);
    return target.menu.isOpen;
}

// Replaces the open menu with the target's menu. Returns true when the menus
// were switched.
function _switchToTarget(target, current, animate) {
    if (!target || switching)
        return false;

    switching = true;
    try {
        if (target.onDemand) {
            // The applet knows whether this item has a menu at all, and its
            // menu may only exist once it has been asked for.
            if (!target.applet.openMenuForActor(target.actor, animate))
                return false;

            if (current && current.menu.isOpen)
                _closeMenuTree(current.menu);

            return true;
        }

        if (!target.menu || target.menu.isOpen)
            return false;

        if (current)
            _closeMenuTree(current.menu);

        return _openTarget(target, animate);
    } finally {
        switching = false;
    }
}

// Runs `action` once the pointer has stayed on the same target for `dwellMs`.
function _dwell(key, dwellMs, action) {
    const now = Date.now();

    if (key !== pendingTarget) {
        pendingTarget = key;
        pendingSince = now;
        return;
    }

    if (now - pendingSince < dwellMs)
        return;

    _resetPending();
    action();
}

// A left click on a panel applet while another panel menu is open. The open
// menu's manager would swallow this press to close its menu; instead the click
// is given to the applet, which opens its menu (or does whatever it does).
function _handleClick(event) {
    if (mode !== MODE_SINGLE_CLICK && mode !== MODE_SWITCH && mode !== MODE_HOVER)
        return Clutter.EVENT_PROPAGATE;
    if (event.type() !== Clutter.EventType.BUTTON_PRESS)
        return Clutter.EVENT_PROPAGATE;
    if (event.get_button() !== Clutter.BUTTON_PRIMARY)
        return Clutter.EVENT_PROPAGATE;
    if (switching || global.settings.get_boolean("panel-edit-mode"))
        return Clutter.EVENT_PROPAGATE;

    const current = _findOpenAppletMenu();
    if (!current)
        return Clutter.EVENT_PROPAGATE;

    const [x, y] = event.get_coords();
    const actor = _actorAt(x, y);
    const applet = _appletForActor(actor);

    if (mode === MODE_HOVER) {
        // Menus come and go with the pointer here. A click closes what is open
        // and must not bring the menu of the icon under the pointer straight
        // back, so that icon is left alone until the pointer moves away.
        const target = applet ? _menuTargetFor(applet, actor) : null;
        dismissedTarget = _targetKey(target);
        _resetPending();
        return Clutter.EVENT_PROPAGATE;
    }

    if (!applet)
        return Clutter.EVENT_PROPAGATE;

    // The open menu's own button: let the applet close it, as usual.
    if (_isCurrentMenuSource(current, actor))
        return Clutter.EVENT_PROPAGATE;

    const target = _menuTargetFor(applet, actor);

    if (target && target.onDemand) {
        return _switchToTarget(target, current, true)
            ? Clutter.EVENT_STOP
            : Clutter.EVENT_PROPAGATE;
    }

    switching = true;
    try {
        _closeMenuTree(current.menu);
    } finally {
        switching = false;
    }

    _syncHover(applet, actor);

    return Clutter.EVENT_PROPAGATE;
}

function _onCapturedEvent(actor, event) {
    try {
        return _handleClick(event);
    } catch (e) {
        global.logError(`[${uuid}] Failed to handle panel click: ${e}`);
        return Clutter.EVENT_PROPAGATE;
    }
}

// Moving the mouse onto another panel applet, item or tray icon while a menu is
// open, anywhere on any panel. In Don't Eat Clicks mode the menu is left alone
// when the pointer is over the panel itself, over a menu, or off the panel. In
// Hover mode the menu follows the pointer: it is replaced or closed as soon as
// the pointer is no longer on it or on the icon it belongs to.
function _pollHoverOnce() {
    if (switching || global.settings.get_boolean("panel-edit-mode")) {
        _resetPending();
        _updateHover(null);
        return;
    }

    _clearStaleHover();

    const current = _findOpenAppletMenu();

    // With no applet menu open the panel still gets ordinary enter and leave
    // events, so Cinnamon highlights what is under the pointer by itself and
    // Hover mode is the only mode that has anything to do. Returning here keeps
    // the fast poll down to a look at the menu stack while the pointer is idle.
    if (!current && mode !== MODE_HOVER) {
        if (hoveredActors.length)
            _updateHover(null);
        _resetPending();
        return;
    }

    const [x, y] = global.get_pointer();
    const actor = _actorAt(x, y);
    const applet = _appletForActor(actor);

    // A menu has the grab, so the panel is not told where the pointer is: hold
    // the highlight of the applet under it, unless the pointer is in a menu.
    _updateHover(applet && !_pointerInMenu(actor) ? actor : null, applet);

    if (mode !== MODE_SWITCH && mode !== MODE_HOVER) {
        _resetPending();
        return;
    }

    if (!current) {
        if (mode !== MODE_HOVER) {
            _resetPending();
            return;
        }

        const target = applet ? _menuTargetFor(applet, actor) : null;
        const key = _targetKey(target);

        if (key !== dismissedTarget)
            dismissedTarget = null;

        if (!target || key === dismissedTarget) {
            _resetPending();
            return;
        }

        _dwell(key, HOVER_OPEN_DWELL_MS, () => {
            if (!_openTarget(target, false))
                dismissedTarget = key;
        });
        return;
    }

    if (_pointerInMenu(actor) || _isCurrentMenuSource(current, actor)) {
        _resetPending();
        return;
    }

    const target = applet ? _menuTargetFor(applet, actor) : null;

    if (target && target.menu !== current.menu) {
        _dwell(_targetKey(target), HOVER_DWELL_MS, () => {
            if (!_switchToTarget(target, current, false) && mode === MODE_HOVER)
                _closeMenuTree(current.menu);
        });
        return;
    }

    // Nothing to open where the pointer is.
    if (mode !== MODE_HOVER) {
        _resetPending();
        return;
    }

    _dwell("close", HOVER_CLOSE_DWELL_MS, () => {
        _closeMenuTree(current.menu);
    });
}

function _pollHover() {
    try {
        _pollHoverOnce();
    } catch (e) {
        global.logError(`[${uuid}] Failed to follow the pointer: ${e}`);
    }

    return true;
}

function _onClickModeChanged(value) {
    mode = value || (bindings ? bindings.clickMode : MODE_CINNAMON);
    _resetPending();
    dismissedTarget = null;
    _updateHover(null);
}

function init(metadata) {
    uuid = metadata.uuid;
}

function enable() {
    bindings = {};
    settings = new Settings.ExtensionSettings(bindings, uuid);
    settings.bind("click-mode", "clickMode", _onClickModeChanged);
    mode = bindings.clickMode || MODE_CINNAMON;

    _resetPending();
    switching = false;
    dismissedTarget = null;
    hoveredActors = [];
    capturedEventId = global.stage.connect("captured-event", _onCapturedEvent);
    pollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, POLL_INTERVAL_MS, _pollHover);
}

function disable() {
    if (capturedEventId !== 0) {
        global.stage.disconnect(capturedEventId);
        capturedEventId = 0;
    }

    if (pollId !== 0) {
        GLib.source_remove(pollId);
        pollId = 0;
    }

    _updateHover(null);
    watchedActors = [];

    if (settings) {
        settings.finalize();
        settings = null;
    }

    bindings = null;
    mode = MODE_CINNAMON;
    switching = false;
    dismissedTarget = null;
    pendingTarget = null;
    pendingSince = 0;
}
