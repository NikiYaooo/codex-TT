(() => {
  'use strict';

  const api = window.codexResume;
  const $ = (id) => document.getElementById(id);

  const el = {
    collapsedView: $('collapsedView'),
    panelView: $('panelView'),
    expandBtn: $('expandBtn'),
    collapsedBadge: $('collapsedBadge'),
    headerSub: $('headerSub'),
    refreshBtn: $('refreshBtn'),
    settingsBtn: $('settingsBtn'),
    collapseBtn: $('collapseBtn'),
    banner: $('banner'),
    quotaStatus: $('quotaStatus'),
    primaryPct: $('primaryPct'),
    primaryBar: $('primaryBar'),
    primaryReset: $('primaryReset'),
    secondaryPct: $('secondaryPct'),
    secondaryBar: $('secondaryBar'),
    secondaryReset: $('secondaryReset'),
    quotaHint: $('quotaHint'),
    limitCount: $('limitCount'),
    allCount: $('allCount'),
    clearBtn: $('clearBtn'),
    searchInput: $('searchInput'),
    threadList: $('threadList'),
    footerDot: $('footerDot'),
    footerStatus: $('footerStatus'),
    resumeSelectedBtn: $('resumeSelectedBtn'),
    settingsPanel: $('settingsPanel'),
    settingsBackBtn: $('settingsBackBtn'),
    toast: $('toast'),
    autoResumeToggle: $('autoResumeToggle'),
    allowCreditsToggle: $('allowCreditsToggle'),
    forceApprovalToggle: $('forceApprovalToggle'),
    nativeQueueToggle: $('nativeQueueToggle'),
    followForegroundToggle: $('followForegroundToggle'),
    preventSleepToggle: $('preventSleepToggle'),
    autoStartToggle: $('autoStartToggle'),
    maxAttemptsInput: $('maxAttemptsInput'),
    maxConcurrentInput: $('maxConcurrentInput'),
    dockSideSelect: $('dockSideSelect'),
    placementSelect: $('placementSelect'),
    networkModeSelect: $('networkModeSelect'),
    promptTextarea: $('promptTextarea'),
    codexPathInput: $('codexPathInput'),
    applyPathBtn: $('applyPathBtn'),
    diagnoseBtn: $('diagnoseBtn'),
    openLogsBtn: $('openLogsBtn'),
    quitBtn: $('quitBtn'),
    diagStatus: $('diagStatus'),
    diagBinary: $('diagBinary'),
    diagProtocol: $('diagProtocol'),
    diagWindow: $('diagWindow'),
    diagScan: $('diagScan'),
  };

  let state = null;
  let filter = 'limit';
  let query = '';
  let settingsOpen = false;
  let uiCollapsed = false;
  let collapseTarget = null;
  let lastSeenNotificationAt = null;
  let toastTimer = null;
  let refreshing = false;
  let initialFilterChosen = false;
  const pendingThreads = new Set();

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function shortText(value, max) {
    const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    if (text.length <= max) return text;
    return `${text.slice(0, max)}…`;
  }

  function pad(value) {
    return String(value).padStart(2, '0');
  }

  function dayKey(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function formatClock(epochSeconds) {
    if (!epochSeconds) return '';
    const date = new Date(epochSeconds * 1000);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (dayKey(date) === dayKey(now)) return time;
    if (date.getFullYear() === now.getFullYear()) {
      return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
    }
    return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
  }

  function formatMs(ms) {
    if (!ms) return '';
    return formatClock(Math.floor(ms / 1000));
  }

  function formatRelative(epochSeconds) {
    if (!epochSeconds) return '';
    const date = new Date(epochSeconds * 1000);
    if (Number.isNaN(date.getTime())) return '';
    const now = new Date();
    if (dayKey(date) === dayKey(now)) {
      return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }
    if (date.getFullYear() === now.getFullYear()) {
      return `${date.getMonth() + 1}/${date.getDate()}`;
    }
    return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()}`;
  }

  function setBar(bar, pct) {
    const value = Number.isFinite(pct) ? Math.min(100, Math.max(0, pct)) : 0;
    bar.style.width = `${value}%`;
    bar.classList.remove('warn', 'danger');
    if (value >= 95) bar.classList.add('danger');
    else if (value >= 75) bar.classList.add('warn');
  }

  function quotaLabel(quota) {
    if (!quota) return { text: state && state.runtime && state.runtime.scanError ? '读取失败' : '读取中', cls: '' };
    const gate = quota.gate || {};
    if (gate.ready) return { text: '可用', cls: 'ready' };
    if (gate.status === 'blocked') return { text: '不可用', cls: 'blocked' };
    if (gate.status === 'waiting') return { text: '等待恢复', cls: 'waiting' };
    if (gate.status === 'unknown') return { text: '状态未知', cls: '' };
    return { text: '读取中', cls: '' };
  }

  function showToast(title, body, duration = 4200) {
    if (uiCollapsed) return;
    if (toastTimer) clearTimeout(toastTimer);
    el.toast.innerHTML = `<div class="toast-title">${escapeHtml(title)}</div>${body ? `<div class="toast-body">${escapeHtml(body)}</div>` : ''}`;
    el.toast.classList.remove('hidden');
    toastTimer = setTimeout(() => {
      el.toast.classList.add('hidden');
      toastTimer = null;
    }, duration);
  }

  function armedThreads() {
    return (state && state.threads ? state.threads : []).filter((thread) => thread.armed);
  }

  function actionableArmedThreads() {
    return armedThreads().filter((thread) => {
      const status = thread.arm && thread.arm.status;
      return !['running', 'resuming', 'native-running', 'native-queued'].includes(status);
    });
  }

  function statusInfo(thread) {
    const arm = thread.arm;
    if (arm) {
      switch (arm.status) {
        case 'resuming':
          return { label: '启动续跑', cls: 'blue', title: '正在启动续跑；点击可停止' };
        case 'running':
          return { label: '续跑中', cls: 'green', title: '正在续跑；点击可停止' };
        case 'waiting':
          return { label: '等待额度', cls: 'amber', title: arm.lastError || '等待额度恢复' };
        case 'queued':
          return { label: '排队中', cls: 'blue', title: '等待开始' };
        case 'paused':
          return { label: '已暂停', cls: 'gray', title: arm.lastError || '自动续跑已暂停' };
        case 'busy':
          return { label: 'Codex运行中', cls: 'blue', title: arm.lastError || 'Codex 正在运行该对话' };
        case 'occupied':
          return { label: 'Codex 占用中', cls: 'amber', title: arm.lastError || 'Codex 正在使用此对话，稍后自动重试' };
        case 'native-queued':
          return { label: 'Codex 队列中', cls: 'blue', title: arm.lastError || '已交给 Codex 原生队列，等待执行' };
        case 'native-running':
          return { label: 'Codex 续跑中', cls: 'green', title: '由 Codex 客户端执行；请在 Codex 中停止' };
        case 'error':
          return { label: '已停止', cls: 'red', title: arm.lastError || '续跑已停止' };
        case 'not-found':
          return { label: '找不到', cls: 'gray', title: arm.lastError || '找不到该对话' };
        case 'completed':
          return { label: '已完成', cls: 'green', title: '' };
        default:
          return { label: '已选', cls: 'blue', title: arm.lastError || '' };
      }
    }
    if (thread.quotaLimited || (thread.goal && thread.goal.status === 'usageLimited')) {
      return { label: '额度中断', cls: 'amber', title: thread.error ? thread.error.message : '额度用尽而中断' };
    }
    switch (thread.state) {
      case 'failed':
        return { label: '失败', cls: 'red', title: thread.error ? thread.error.message : '运行失败' };
      case 'interrupted':
        return { label: '已中断', cls: 'gray', title: '上次运行被中断' };
      case 'completed':
        return { label: '已完成', cls: 'green', title: '' };
      case 'active':
        return { label: '运行中', cls: 'blue', title: 'Codex 正在运行' };
      case 'empty':
        return { label: '空对话', cls: 'gray', title: '还没有任务' };
      case 'missing':
        return { label: '找不到', cls: 'gray', title: '当前账号下找不到该对话' };
      default:
        return { label: '—', cls: 'gray', title: '' };
    }
  }

  function threadDetail(thread) {
    if (!thread) return '';
    const arm = thread.arm;
    if (arm && ['error', 'occupied', 'native-queued', 'native-running'].includes(arm.status) && arm.lastError) {
      return shortText(arm.lastError, 120);
    }
    if (!arm && thread.error && thread.state === 'failed') {
      return shortText(thread.error.message || thread.error.codexErrorInfo || '', 120);
    }
    if (thread.missing) return '当前账号下找不到该对话';
    return '';
  }

  function rowHtml(thread) {
    const arm = thread.arm;
    const checked = Boolean(thread.armed);
    const running = Boolean(arm && (arm.status === 'running' || arm.status === 'resuming'));
    const nativeRunning = Boolean(arm && arm.status === 'native-running');
    const disabled = !checked && !thread.canArm;
    const status = statusInfo(thread);
    const toggleTitle = nativeRunning
      ? '由 Codex 客户端执行；请在 Codex 中停止'
      : running
        ? '停止正在进行的续跑'
        : checked
          ? (arm && arm.status === 'native-queued' ? '撤回已交给 Codex 的续跑消息' : '移出续跑队列')
        : disabled
          ? (thread.armReason || '当前不可续跑')
          : '加入续跑队列';
    const detail = threadDetail(thread);
    const checkInner = running
      ? '<span class="spinner"></span>'
      : checked
        ? '<svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true"><path d="m3 8.4 3.1 3.1L13 4.6" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg>'
        : '';
    const rowClass = [
      'thread',
      checked ? 'armed' : '',
      running ? 'running' : '',
      disabled ? 'disabled' : '',
      thread.missing ? 'missing' : '',
    ].filter(Boolean).join(' ');
    const meta = [];
    if (thread.project) meta.push(`<span class="thread-project" title="${escapeHtml(thread.cwd || thread.project)}">${escapeHtml(thread.project)}</span>`);
    if (thread.updatedAt) meta.push(`<span class="thread-arrow">·</span><span class="thread-time">${escapeHtml(formatRelative(thread.updatedAt))}</span>`);
    return `
      <div class="${rowClass}" data-id="${escapeHtml(thread.id)}" role="checkbox" aria-checked="${checked}" aria-disabled="${disabled}" aria-label="${escapeHtml(`${thread.title}，${status.label}`)}" tabindex="${disabled ? '-1' : '0'}" title="${escapeHtml(toggleTitle)}">
        <span class="check ${checked ? 'checked' : ''} ${running ? 'running' : ''}" aria-hidden="true">${checkInner}</span>
        <div class="thread-main">
          <div class="thread-title" title="${escapeHtml(thread.title)}">${escapeHtml(thread.title)}</div>
          ${meta.length ? `<div class="thread-meta">${meta.join('')}</div>` : ''}
          ${detail ? `<div class="thread-detail" title="${escapeHtml(detail)}">${escapeHtml(detail)}</div>` : ''}
        </div>
        <div class="thread-side">
          <span class="pill ${status.cls}" title="${escapeHtml(status.title)}">${escapeHtml(status.label)}</span>
        </div>
      </div>`;
  }

  function emptyHtml() {
    if (query) {
      return `<div class="empty"><div class="empty-icon"><svg viewBox="0 0 24 24" width="18" height="18"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m16 16 4 4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></div><div class="empty-title">没有匹配的对话</div><div class="empty-hint">换一个关键词，或者切换到“全部对话”。</div></div>`;
    }
    if (filter === 'limit') {
      return `<div class="empty"><div class="empty-icon"><svg viewBox="0 0 24 24" width="18" height="18"><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="1.7"/></svg></div><div class="empty-title">暂无额度中断的对话</div><div class="empty-hint">因为额度上限而停止的主对话会出现在这里。也可以在“全部对话”中手动选择。</div><button class="small-btn" data-action="show-all" type="button">查看全部对话</button></div>`;
    }
    return `<div class="empty"><div class="empty-icon"><svg viewBox="0 0 24 24" width="18" height="18"><path d="M5 7.5h14M5 12h14M5 16.5h9" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg></div><div class="empty-title">暂无可续跑的对话</div><div class="empty-hint">确认 Codex 已登录，然后点击右上角刷新。</div></div>`;
  }

  function visibleThreads() {
    const threads = state && state.threads ? state.threads : [];
    const q = query.trim().toLowerCase();
    return threads.filter((thread) => {
      if (filter === 'limit' && !thread.quotaLimited) return false;
      if (!q) return true;
      return [thread.title, thread.project, thread.cwd, thread.id]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(q));
    });
  }

  function renderThreads() {
    if (!state) return;
    const threads = state.threads || [];
    const visible = visibleThreads();
    const armed = armedThreads();
    const actionable = actionableArmedThreads();
    const limitCount = threads.filter((thread) => thread.quotaLimited).length;
    const allCount = threads.length;
    el.limitCount.textContent = String(limitCount);
    el.allCount.textContent = String(allCount);
    const limitTab = document.querySelector('.tab[data-filter="limit"]');
    const allTab = document.querySelector('.tab[data-filter="all"]');
    if (limitTab) {
      limitTab.classList.toggle('active', filter === 'limit');
      limitTab.setAttribute('aria-selected', String(filter === 'limit'));
    }
    if (allTab) {
      allTab.classList.toggle('active', filter === 'all');
      allTab.setAttribute('aria-selected', String(filter === 'all'));
    }

    const scroll = el.threadList.scrollTop;
    el.threadList.innerHTML = visible.length ? visible.map(rowHtml).join('') : emptyHtml();
    el.threadList.scrollTop = scroll;

    el.clearBtn.disabled = armed.length === 0;
    el.clearBtn.classList.toggle('hidden', armed.length === 0);
    const paused = Boolean(state.settings && state.settings.autoResume === false);
    el.resumeSelectedBtn.disabled = actionable.length === 0 || paused;
    el.resumeSelectedBtn.title = paused ? '自动续跑已暂停，请先在设置中开启' : '';
    el.resumeSelectedBtn.textContent = actionable.length
      ? `立即续跑 (${actionable.length})`
      : (armed.length ? '续跑进行中' : '立即续跑');
  }

  function renderMode() {
    el.collapsedView.classList.toggle('hidden', !uiCollapsed);
    el.panelView.classList.toggle('hidden', Boolean(uiCollapsed));
    if (uiCollapsed && state) {
      const count = armedThreads().length;
      el.collapsedBadge.textContent = String(count);
      el.collapsedBadge.classList.toggle('hidden', count === 0);
    }
  }

  function renderHeader() {
    if (!state) {
      el.headerSub.textContent = '正在连接 Codex…';
      return;
    }
    const runtime = state.runtime || {};
    const quota = state.quota;
    const gate = quota && quota.gate ? quota.gate : null;
    let text = '已连接';
    if (runtime.scanError) text = '连接异常';
    else if (!runtime.scannedAt) text = '读取中…';
    else if (!runtime.binary) text = '未找到 Codex';
    else if (gate && gate.ready) {
      const pct = quota.primary && Number.isFinite(quota.primary.usedPercent) ? ` · 5h 已用 ${Math.round(quota.primary.usedPercent)}%` : '';
      text = `额度可用${pct}`;
    } else if (gate && gate.status === 'waiting') {
      text = gate.estimatedRecoveryAt
        ? `等待额度 · ${formatMs(gate.estimatedRecoveryAt)}`
        : '等待额度恢复';
    } else if (gate && gate.status === 'unknown') text = '额度状态暂不可用';
    else if (gate && gate.status === 'blocked') text = '额度受限';
    el.headerSub.textContent = text;
  }

  function renderBanner() {
    if (!state) {
      el.banner.classList.add('hidden');
      return;
    }
    const runtime = state.runtime || {};
    const windowState = state.window || {};
    const messages = [];
    let warn = false;
    if (runtime.scanError) {
      messages.push(`连接 Codex 失败：${shortText(runtime.scanError, 150)}`);
    }
    if (state.quotaError) {
      messages.push(`读取额度失败：${shortText(state.quotaError, 150)}`);
      warn = true;
    }
    if (runtime.scannedAt && !runtime.binary && !runtime.scanError) {
      messages.push('未找到可用的 codex.exe，请在设置中检查安装或手动指定路径。');
      warn = true;
    }
    if (windowState.manualShow && !windowState.codexFound) {
      messages.push('没有找到 Codex 窗口。打开 Codex 后会自动吸附；当前为固定显示。');
      warn = true;
    } else if (windowState.codexFound && !windowState.codexVisible && windowState.manualShow) {
      messages.push('Codex 窗口已最小化或隐藏，恢复窗口后会自动吸附。');
      warn = true;
    }
    if (messages.length === 0) {
      el.banner.classList.add('hidden');
      return;
    }
    el.banner.textContent = messages.join(' ');
    el.banner.classList.remove('hidden');
    el.banner.classList.toggle('warn', warn);
  }

  function renderQuota() {
    const quota = state && state.quota ? state.quota : null;
    const label = quotaLabel(quota);
    el.quotaStatus.textContent = label.text;
    el.quotaStatus.className = `quota-status ${label.cls}`.trim();
    if (!quota) {
      el.primaryPct.textContent = '–';
      el.secondaryPct.textContent = '–';
      setBar(el.primaryBar, 0);
      setBar(el.secondaryBar, 0);
      el.primaryReset.textContent = '';
      el.secondaryReset.textContent = '';
      el.quotaHint.classList.add('hidden');
      return;
    }
    const primary = quota.primary || null;
    const secondary = quota.secondary || null;
    el.primaryPct.textContent = primary && Number.isFinite(primary.usedPercent) ? `已用 ${Math.round(primary.usedPercent)}%` : '–';
    el.secondaryPct.textContent = secondary && Number.isFinite(secondary.usedPercent) ? `已用 ${Math.round(secondary.usedPercent)}%` : '–';
    setBar(el.primaryBar, primary ? primary.usedPercent : 0);
    setBar(el.secondaryBar, secondary ? secondary.usedPercent : 0);
    el.primaryReset.textContent = primary && primary.resetsAt ? `重置 ${formatClock(primary.resetsAt)}` : '';
    el.secondaryReset.textContent = secondary && secondary.resetsAt ? `重置 ${formatClock(secondary.resetsAt)}` : '';

    const gate = quota.gate || {};
    let hint = '';
    let hintClass = '';
    if (gate.status === 'waiting') {
      if (gate.estimatedRecoveryAt) {
        hint = `预计 ${formatMs(gate.estimatedRecoveryAt)} 恢复；到时会重新读取额度并确认后再续跑。`;
      } else {
        hint = gate.message || '等待额度恢复；会继续自动检查。';
      }
    } else if (gate.status === 'unknown') {
      hint = '额度状态暂不可用，稍后会自动重试。';
    } else if (gate.status === 'blocked') {
      hint = gate.message || '当前额度无法自动恢复，需要人工处理。';
    } else if (gate.ready) {
      hint = '';
      hintClass = 'ready';
    }
    if (hint) {
      el.quotaHint.textContent = hint;
      el.quotaHint.className = `quota-hint ${hintClass}`.trim();
      el.quotaHint.classList.remove('hidden');
    } else {
      el.quotaHint.classList.add('hidden');
    }
  }

  function renderFooter() {
    if (!state) {
      el.footerStatus.textContent = '准备中…';
      el.footerDot.className = 'status-dot gray';
      return;
    }
    const runtime = state.runtime || {};
    const quota = state.quota;
    const gate = quota && quota.gate ? quota.gate : null;
    let text = '准备中…';
    let dot = 'gray';
    if (refreshing) {
      text = '正在刷新…';
      dot = 'amber';
    } else if (runtime.scanError) {
      text = '连接异常';
      dot = 'red';
    } else if (gate && gate.ready) {
      text = runtime.scannedAt ? `额度可用 · ${formatMs(runtime.scannedAt)} 更新` : '额度可用';
      dot = '';
    } else if (gate && gate.status === 'waiting') {
      text = '等待额度恢复';
      dot = 'amber';
    } else if (gate && gate.status === 'blocked') {
      text = '额度受限';
      dot = 'red';
    } else if (gate && gate.status === 'unknown') {
      text = '额度状态暂不可用';
      dot = 'amber';
    } else if (runtime.scannedAt) {
      text = `${formatMs(runtime.scannedAt)} 更新`;
      dot = '';
    } else {
      text = '正在读取 Codex…';
    }
    if (runtime.activeCount > 0) {
      text = refreshing ? text : `正在续跑 ${runtime.activeCount} 个对话`;
      dot = 'amber';
    }
    el.footerStatus.textContent = text;
    el.footerDot.className = `status-dot ${dot}`.trim();
  }

  function setInputValue(element, value, force) {
    if (!element) return;
    if (!force && document.activeElement === element) return;
    if (element.type === 'checkbox') {
      element.checked = Boolean(value);
    } else if (element.value !== String(value == null ? '' : value)) {
      element.value = String(value == null ? '' : value);
    }
  }

  function renderSettings(force) {
    if (!state) return;
    const settings = state.settings || {};
    setInputValue(el.autoResumeToggle, settings.autoResume, force);
    setInputValue(el.allowCreditsToggle, settings.allowCredits, force);
    setInputValue(el.forceApprovalToggle, settings.forceApprovalNever, force);
    setInputValue(el.nativeQueueToggle, settings.nativeQueueFallback, force);
    setInputValue(el.followForegroundToggle, settings.followForeground, force);
    setInputValue(el.preventSleepToggle, settings.preventSleep, force);
    setInputValue(el.autoStartToggle, settings.autoStart, force);
    setInputValue(el.maxAttemptsInput, settings.maxAttempts, force);
    setInputValue(el.maxConcurrentInput, settings.maxConcurrent, force);
    setInputValue(el.dockSideSelect, settings.dockSide, force);
    setInputValue(el.placementSelect, settings.placement, force);
    setInputValue(el.networkModeSelect, settings.networkMode || 'auto', force);
    setInputValue(el.promptTextarea, settings.prompt || '', force);
    setInputValue(el.codexPathInput, settings.codexBinaryPath || '', force);

    const runtime = state.runtime || {};
    const caps = runtime.capabilities || (state.diagnostics && state.diagnostics.capabilities) || null;
    if (!caps) {
      el.diagStatus.textContent = '检测中…';
      el.diagStatus.title = '';
    } else if (caps.available) {
      el.diagStatus.textContent = '协议正常';
      el.diagStatus.title = '';
    } else {
      el.diagStatus.textContent = '检测失败';
      el.diagStatus.title = caps.error || '';
    }
    const binary = runtime.binary;
    if (binary && binary.path) {
      el.diagBinary.textContent = `${binary.version || '?'} · ${binary.source || ''}`.trim();
      el.diagBinary.title = binary.path;
    } else {
      el.diagBinary.textContent = '未找到';
      el.diagBinary.title = '';
    }
    if (caps && caps.available && caps.supported) {
      const values = Object.values(caps.supported);
      const yes = values.filter(Boolean).length;
      el.diagProtocol.textContent = `${yes}/${values.length} 项可用`;
    } else if (caps) {
      el.diagProtocol.textContent = '不可用';
    } else {
      el.diagProtocol.textContent = '检测中…';
    }
    const windowState = state.window || {};
    if (windowState.codexFound) {
      el.diagWindow.textContent = windowState.codexVisible ? (windowState.title || '已找到') : `已找到（${windowState.codexMinimized ? '最小化' : '隐藏'}）`;
      el.diagWindow.title = windowState.exe || '';
    } else {
      el.diagWindow.textContent = '未找到';
      el.diagWindow.title = '';
    }
    if (runtime.scanError) {
      el.diagScan.textContent = '失败';
      el.diagScan.title = runtime.scanError;
    } else if (runtime.scannedAt) {
      el.diagScan.textContent = `${formatMs(runtime.scannedAt)} 更新`;
      el.diagScan.title = '';
    } else {
      el.diagScan.textContent = '尚未扫描';
    }
  }

  function handleState(nextState) {
    state = nextState || {};
    if (!initialFilterChosen && state.threads && state.threads.length > 0) {
      initialFilterChosen = true;
      if (filter === 'limit' && !state.threads.some((thread) => thread.quotaLimited)) {
        filter = 'all';
      }
    }
    if (state.window && Object.prototype.hasOwnProperty.call(state.window, 'collapsed')) {
      if (collapseTarget !== null && state.window.collapsed === collapseTarget) {
        collapseTarget = null;
      }
      uiCollapsed = collapseTarget !== null ? collapseTarget : Boolean(state.window.collapsed);
    }
    renderMode();
    renderHeader();
    renderBanner();
    renderQuota();
    renderThreads();
    renderFooter();
    renderSettings(false);

    if (state.lastNotification && state.lastNotification.at) {
      if (lastSeenNotificationAt === null) {
        lastSeenNotificationAt = state.lastNotification.at;
      } else if (state.lastNotification.at > lastSeenNotificationAt) {
        lastSeenNotificationAt = state.lastNotification.at;
        showToast(state.lastNotification.title || 'codex-TT', state.lastNotification.body || '');
      }
    }
  }

  async function startRefresh() {
    if (refreshing) return;
    refreshing = true;
    el.refreshBtn.classList.add('spinning');
    renderFooter();
    try {
      await api.refresh();
    } catch (error) {
      showToast('刷新失败', error.message || String(error));
    } finally {
      refreshing = false;
      el.refreshBtn.classList.remove('spinning');
      renderFooter();
    }
  }

  async function saveSettings(patch) {
    try {
      const result = await api.updateSettings(patch);
      if (result && result.ok === false) throw new Error(result.error || '保存失败');
    } catch (error) {
      showToast('保存设置失败', error.message || String(error));
      if (state) renderSettings(true);
    }
  }

  function findThread(threadId) {
    if (!state || !state.threads) return null;
    return state.threads.find((thread) => thread.id === threadId) || null;
  }

  async function toggleThread(threadId) {
    const thread = findThread(threadId);
    if (!thread || pendingThreads.has(threadId)) return;
    const armed = Boolean(thread.armed);
    if (!armed && !thread.canArm) {
      showToast('不能续跑这个对话', thread.armReason || '当前状态不可续跑');
      return;
    }
    const armStatus = thread.arm && thread.arm.status;
    if (armStatus === 'native-running') {
      showToast('由 Codex 客户端执行', '这个回合由 Codex 自己运行，请在 Codex 中停止。');
      return;
    }
    const running = Boolean(armStatus && (armStatus === 'running' || armStatus === 'resuming'));
    if (running) {
      if (!window.confirm('停止正在续跑的对话？')) return;
    } else if (armStatus === 'native-queued') {
      if (!window.confirm('撤回已加入 Codex 的这条续跑消息？')) return;
    }
    pendingThreads.add(threadId);
    try {
      const result = await api.setArm(threadId, !armed);
      if (result && result.ok === false) {
        showToast('操作失败', result.error || '无法修改续跑队列');
      }
    } catch (error) {
      showToast('操作失败', error.message || String(error));
    } finally {
      pendingThreads.delete(threadId);
    }
  }

  async function clearArmed() {
    const armed = armedThreads();
    if (!armed.length) return;
    const running = armed.some((thread) => thread.arm && (thread.arm.status === 'running' || thread.arm.status === 'resuming'));
    const nativeRunning = armed.some((thread) => thread.arm && thread.arm.status === 'native-running');
    if (running || nativeRunning) {
      const extra = nativeRunning ? '\n由 Codex 客户端执行的回合无法从本工具停止，需要在 Codex 中停止。' : '';
      if (!window.confirm(`清空队列会停止本工具正在续跑的对话。${extra}继续？`)) return;
    }
    let firstError = '';
    for (const thread of armed) {
      try {
        const result = await api.setArm(thread.id, false);
        if (result && result.ok === false && !firstError) {
          firstError = result.error || '无法移出续跑队列';
        }
      } catch (error) {
        if (!firstError) firstError = error.message || String(error);
      }
    }
    if (firstError) showToast('部分对话未能移出', firstError);
  }

  async function resumeSelected() {
    const actionable = actionableArmedThreads();
    if (!actionable.length) {
      showToast('没有可立即续跑的对话', '已交给 Codex 的任务请先等待或撤回。');
      return;
    }
    if (state && state.settings && state.settings.autoResume === false) {
      showToast('自动续跑已暂停', '请先在设置中开启自动续跑。');
      return;
    }
    let queued = 0;
    let failed = 0;
    let firstError = '';
    for (const thread of actionable) {
      try {
        const result = await api.resumeNow(thread.id);
        if (result && result.ok === false && !result.queued) {
          failed += 1;
          if (!firstError) firstError = result.error || '无法续跑';
        } else if (result && result.queued) {
          queued += 1;
        }
      } catch (error) {
        failed += 1;
        if (!firstError) firstError = error.message || String(error);
      }
    }
    if (queued && !failed) {
      showToast('额度尚未恢复', '已保留在等待队列中。');
    } else if (failed && !queued) {
      showToast('部分对话未能续跑', firstError || `${failed} 个对话失败`);
    } else if (queued && failed) {
      showToast('部分对话已排队', `${queued} 个等待额度，${failed} 个未能续跑。`);
    }
  }

  function openSettings() {
    settingsOpen = true;
    renderSettings(true);
    el.settingsPanel.classList.remove('hidden');
    el.settingsBackBtn.focus();
  }

  function closeSettings() {
    settingsOpen = false;
    el.settingsPanel.classList.add('hidden');
  }

  function collapse() {
    if (uiCollapsed) return;
    collapseTarget = true;
    uiCollapsed = true;
    renderMode();
    api.setCollapsed(true).then((result) => {
      if (result && result.ok === false) {
        collapseTarget = null;
        uiCollapsed = state && state.window ? Boolean(state.window.collapsed) : false;
        renderMode();
        showToast('折叠失败', result.error || '');
      }
    }).catch((error) => {
      collapseTarget = null;
      uiCollapsed = state && state.window ? Boolean(state.window.collapsed) : false;
      renderMode();
      showToast('折叠失败', error.message || String(error));
    });
  }

  function expand() {
    if (!uiCollapsed) return;
    collapseTarget = false;
    uiCollapsed = false;
    renderMode();
    api.setCollapsed(false).then((result) => {
      if (result && result.ok === false) {
        collapseTarget = null;
        uiCollapsed = state && state.window ? Boolean(state.window.collapsed) : false;
        renderMode();
        showToast('展开失败', result.error || '');
      }
    }).catch((error) => {
      collapseTarget = null;
      uiCollapsed = state && state.window ? Boolean(state.window.collapsed) : false;
      renderMode();
      showToast('展开失败', error.message || String(error));
    });
  }

  function wireEvents() {
    el.collapseBtn.addEventListener('click', collapse);
    el.expandBtn.addEventListener('click', expand);
    el.refreshBtn.addEventListener('click', startRefresh);
    el.settingsBtn.addEventListener('click', openSettings);
    el.settingsBackBtn.addEventListener('click', closeSettings);
    el.clearBtn.addEventListener('click', clearArmed);
    el.resumeSelectedBtn.addEventListener('click', resumeSelected);

    document.querySelectorAll('.tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        filter = tab.dataset.filter;
        renderThreads();
      });
    });

    el.searchInput.addEventListener('input', () => {
      query = el.searchInput.value || '';
      renderThreads();
    });

    el.threadList.addEventListener('click', (event) => {
      const showAll = event.target.closest('[data-action="show-all"]');
      if (showAll) {
        filter = 'all';
        renderThreads();
        return;
      }
      const row = event.target.closest('.thread');
      if (row) toggleThread(row.dataset.id);
    });
    el.threadList.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const row = event.target.closest('.thread');
      if (!row) return;
      event.preventDefault();
      toggleThread(row.dataset.id);
    });

    el.autoResumeToggle.addEventListener('change', () => saveSettings({ autoResume: el.autoResumeToggle.checked }));
    el.allowCreditsToggle.addEventListener('change', () => saveSettings({ allowCredits: el.allowCreditsToggle.checked }));
    el.forceApprovalToggle.addEventListener('change', () => saveSettings({ forceApprovalNever: el.forceApprovalToggle.checked }));
    el.nativeQueueToggle.addEventListener('change', () => saveSettings({ nativeQueueFallback: el.nativeQueueToggle.checked }));
    el.followForegroundToggle.addEventListener('change', () => saveSettings({ followForeground: el.followForegroundToggle.checked }));
    el.preventSleepToggle.addEventListener('change', () => saveSettings({ preventSleep: el.preventSleepToggle.checked }));
    el.autoStartToggle.addEventListener('change', () => saveSettings({ autoStart: el.autoStartToggle.checked }));
    el.maxAttemptsInput.addEventListener('change', () => saveSettings({ maxAttempts: Number(el.maxAttemptsInput.value) }));
    el.maxConcurrentInput.addEventListener('change', () => saveSettings({ maxConcurrent: Number(el.maxConcurrentInput.value) }));
    el.dockSideSelect.addEventListener('change', () => saveSettings({ dockSide: el.dockSideSelect.value }));
    el.placementSelect.addEventListener('change', () => saveSettings({ placement: el.placementSelect.value }));
    el.networkModeSelect.addEventListener('change', () => saveSettings({ networkMode: el.networkModeSelect.value }));
    el.promptTextarea.addEventListener('change', () => saveSettings({ prompt: el.promptTextarea.value }));
    el.applyPathBtn.addEventListener('click', () => saveSettings({ codexBinaryPath: el.codexPathInput.value.trim() }));
    el.codexPathInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        saveSettings({ codexBinaryPath: el.codexPathInput.value.trim() });
      }
    });

    el.diagnoseBtn.addEventListener('click', async () => {
      el.diagnoseBtn.disabled = true;
      el.diagnoseBtn.textContent = '检测中…';
      try {
        const result = await api.diagnose();
        if (result.ok) {
          showToast('Codex 检测完成', '协议可用，已找到 codex.exe。');
        } else {
          showToast('Codex 检测未通过', (result.capabilities && result.capabilities.error) || '请检查 Codex 安装和登录状态');
        }
      } catch (error) {
        showToast('检测失败', error.message || String(error));
      } finally {
        el.diagnoseBtn.disabled = false;
        el.diagnoseBtn.textContent = '重新检测';
      }
    });
    el.openLogsBtn.addEventListener('click', () => {
      api.openLogs().catch((error) => showToast('无法打开日志目录', error.message || String(error)));
    });
    el.quitBtn.addEventListener('click', () => {
      api.quit().catch((error) => showToast('退出失败', error.message || String(error)));
    });

    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (settingsOpen) {
        closeSettings();
      } else if (!uiCollapsed) {
        collapse();
      }
    });
  }

  async function init() {
    if (!api) {
      document.body.innerHTML = '<div style="color:#fff;padding:20px;font:13px sans-serif">无法连接主进程。</div>';
      return;
    }
    wireEvents();
    api.onState(handleState);
    try {
      const initial = await api.getState();
      handleState(initial);
    } catch (error) {
      showToast('初始化失败', error.message || String(error));
    }
  }

  init();
})();
