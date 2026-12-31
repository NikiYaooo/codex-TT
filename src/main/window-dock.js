'use strict';

const { screen } = require('electron');

const EXPANDED_WIDTH = 320;
const COLLAPSED_SIZE = 48;
const TOP_OFFSET = 52;
const OUTER_GAP = 10;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

class WindowDock {
  constructor({ window, store, logger, onChange }) {
    this.window = window;
    this.store = store;
    this.logger = logger;
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.target = null;
    this.shown = false;
    this.manualShow = false;
    this.lastSelfFocusAt = 0;
    this.lastReportedKey = '';
    this.destroyed = false;

    this.window.on('focus', () => {
      this.lastSelfFocusAt = Date.now();
      this._apply();
    });
    this.window.on('show', () => this._notifyIfChanged());
    this.window.on('hide', () => this._notifyIfChanged());
    this.window.on('closed', () => { this.destroyed = true; });

    const onDisplayChange = () => this._apply();
    screen.on('display-metrics-changed', onDisplayChange);
    screen.on('display-added', onDisplayChange);
    screen.on('display-removed', onDisplayChange);
    this._displayListener = onDisplayChange;
  }

  get collapsed() {
    return Boolean(this.store.data.window.collapsed);
  }

  handleSnapshot(snapshot) {
    this.target = snapshot;
    this._apply();
  }

  setCollapsed(collapsed) {
    this.store.setCollapsed(Boolean(collapsed));
    this._apply();
    this._notifyIfChanged();
  }

  setManualShow(show) {
    this.manualShow = Boolean(show);
    this._apply();
    this._notifyIfChanged();
  }

  toggleManualShow() {
    this.setManualShow(!this.manualShow);
  }

  reapply() {
    this._apply();
  }

  _toDipRect(rect) {
    if (!rect) return null;
    if (typeof screen.screenToDipPoint === 'function') {
      const topLeft = screen.screenToDipPoint({ x: rect.left, y: rect.top });
      const bottomRight = screen.screenToDipPoint({ x: rect.right, y: rect.bottom });
      return {
        x: topLeft.x,
        y: topLeft.y,
        width: Math.max(0, bottomRight.x - topLeft.x),
        height: Math.max(0, bottomRight.y - topLeft.y),
      };
    }
    const center = { x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 };
    const display = screen.getDisplayNearestPoint(center);
    const scale = display && display.scaleFactor ? display.scaleFactor : 1;
    return {
      x: rect.left / scale,
      y: rect.top / scale,
      width: (rect.right - rect.left) / scale,
      height: (rect.bottom - rect.top) / scale,
    };
  }

  _isUsable(target) {
    if (!target || !target.found || !target.visible || target.minimized) return false;
    if (!target.rect) return false;
    return (target.rect.right - target.rect.left) >= 250 && (target.rect.bottom - target.rect.top) >= 150;
  }

  _fallbackBounds() {
    const display = screen.getPrimaryDisplay();
    const area = display.workArea;
    const width = Math.min(EXPANDED_WIDTH, area.width - 24);
    const height = Math.min(520, area.height - 24);
    return {
      x: area.x + area.width - width - 12,
      y: area.y + 12,
      width,
      height,
    };
  }

  _computeBounds() {
    const collapsed = this.collapsed;
    const width = collapsed ? COLLAPSED_SIZE : EXPANDED_WIDTH;
    const usable = this._isUsable(this.target);

    if (!usable) {
      if (!this.manualShow) return null;
      const base = this._fallbackBounds();
      return {
        x: base.x,
        y: base.y,
        width: collapsed ? COLLAPSED_SIZE : base.width,
        height: collapsed ? COLLAPSED_SIZE : base.height,
      };
    }

    const dip = this._toDipRect(this.target.rect);
    if (!dip || dip.width <= 0 || dip.height <= 0) return null;

    const display = screen.getDisplayMatching({
      x: Math.round(dip.x),
      y: Math.round(dip.y),
      width: Math.max(1, Math.round(dip.width)),
      height: Math.max(1, Math.round(dip.height)),
    });
    const area = display.workArea;
    const settings = this.store.settings;
    const side = settings.dockSide === 'left' ? 'left' : 'right';
    const insideOnly = settings.placement !== 'auto';

    let height;
    if (collapsed) {
      height = COLLAPSED_SIZE;
    } else {
      const availableHeight = Math.max(220, dip.height - TOP_OFFSET - 12);
      height = Math.min(560, availableHeight);
      height = Math.min(height, Math.max(240, area.height - 16));
    }

    let x;
    const preferredWidth = collapsed ? COLLAPSED_SIZE : Math.min(EXPANDED_WIDTH, Math.max(260, dip.width - 20));
    let finalWidth = preferredWidth;
    const outsideRight = dip.x + dip.width + OUTER_GAP;
    const outsideLeft = dip.x - preferredWidth - OUTER_GAP;
    let placedOutside = false;
    if (!insideOnly) {
      if (side === 'right' && outsideRight + preferredWidth <= area.x + area.width && outsideRight >= area.x) {
        x = outsideRight;
        placedOutside = true;
      } else if (side === 'left' && outsideLeft >= area.x && outsideLeft + preferredWidth <= area.x + area.width) {
        x = outsideLeft;
        placedOutside = true;
      }
    }
    if (!placedOutside) {
      x = side === 'right'
        ? dip.x + dip.width - preferredWidth - (collapsed ? 4 : 8)
        : dip.x + (collapsed ? 4 : 8);
      finalWidth = preferredWidth;
    }

    let y = dip.y + TOP_OFFSET;
    if (collapsed) y = dip.y + TOP_OFFSET;
    x = clamp(x, area.x + 4, area.x + area.width - finalWidth - 4);
    y = clamp(y, area.y + 4, area.y + area.height - height - 4);

    return {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.round(finalWidth),
      height: Math.round(height),
    };
  }

  _apply() {
    if (this.destroyed || this.window.isDestroyed()) return;
    const settings = this.store.settings;
    const target = this.target;
    const usable = this._isUsable(target);
    const followForeground = settings.followForeground !== false;
    const now = Date.now();
    const codexForeground = Boolean(target && target.foregroundIsCodex);
    const selfForeground = Boolean(
      (target && target.foregroundIsSelf)
      || this.window.isFocused()
      || now - this.lastSelfFocusAt < 3_000,
    );

    let shouldShow;
    if (this.manualShow) {
      shouldShow = true;
    } else {
      shouldShow = usable && (!followForeground || codexForeground || selfForeground);
    }

    if (!shouldShow) {
      if (this.shown || this.window.isVisible()) {
        this.window.hide();
      }
      this.shown = false;
      this._notifyIfChanged();
      return;
    }

    const bounds = this._computeBounds();
    if (!bounds) {
      if (this.window.isVisible()) this.window.hide();
      this.shown = false;
      this._notifyIfChanged();
      return;
    }

    const current = this.window.getBounds();
    if (
      current.x !== bounds.x
      || current.y !== bounds.y
      || current.width !== bounds.width
      || current.height !== bounds.height
    ) {
      this.window.setBounds(bounds, false);
    }
    if (!this.window.isVisible()) {
      this.window.showInactive();
    }
    this.shown = true;
    this._notifyIfChanged();
  }

  _notifyIfChanged() {
    const target = this.target;
    const key = JSON.stringify({
      shown: this.shown,
      manualShow: this.manualShow,
      found: Boolean(target && target.found),
      visible: Boolean(target && target.visible),
      minimized: Boolean(target && target.minimized),
      foregroundIsCodex: Boolean(target && target.foregroundIsCodex),
      title: target && target.title,
      collapsed: this.collapsed,
    });
    if (key === this.lastReportedKey) return;
    this.lastReportedKey = key;
    this.onChange();
  }

  getState() {
    const target = this.target;
    return {
      shown: this.shown,
      manualShow: this.manualShow,
      collapsed: this.collapsed,
      codexFound: Boolean(target && target.found),
      codexVisible: Boolean(target && target.visible && !target.minimized),
      codexMinimized: Boolean(target && target.minimized),
      foregroundIsCodex: Boolean(target && target.foregroundIsCodex),
      title: target ? target.title : '',
      pid: target ? target.pid : 0,
      exe: target ? target.exe : '',
    };
  }

  destroy() {
    this.destroyed = true;
    if (this._displayListener) {
      screen.removeListener('display-metrics-changed', this._displayListener);
      screen.removeListener('display-added', this._displayListener);
      screen.removeListener('display-removed', this._displayListener);
    }
  }
}

module.exports = { WindowDock, EXPANDED_WIDTH, COLLAPSED_SIZE };
