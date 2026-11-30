const accountsNode = document.querySelector('#accounts');
const summaryNode = document.querySelector('#summary');
const errorNode = document.querySelector('#error');
const reloadButton = document.querySelector('#reload');
const paginationNode = document.querySelector('#pagination');
const previousButton = document.querySelector('#previous');
const nextButton = document.querySelector('#next');
const pageInfoNode = document.querySelector('#page-info');
const orderStatusNode = document.querySelector('#order-status');
const pageSize = 30;
let accounts = [];
let page = 0;
let loading = false;
let reloadAfterLoad = false;
let orderVersion = null;
let savingOrder = false;
let drag = null;
let pageTurnTimer = null;
let pageTurnButton = null;
const busyAccounts = new Set();
const actionErrors = new Map();

function element(tag, className, value) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (value !== undefined) node.textContent = value;
  return node;
}

function timestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  if (/^\d+$/.test(value)) return timestamp(Number(value));
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function dateTime(value) {
  const time = timestamp(value);
  return time === null ? '' : new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(time).replaceAll('/', '-');
}

function relative(value) {
  const time = timestamp(value);
  if (time === null) return '';
  const delta = time - Date.now();
  const amount = Math.abs(delta);
  const unit = amount >= 86_400_000 ? '天' : amount >= 3_600_000 ? '小时' : '分钟';
  const divisor = unit === '天' ? 86_400_000 : unit === '小时' ? 3_600_000 : 60_000;
  return `${Math.max(1, Math.floor(amount / divisor))}${unit}${delta >= 0 ? '后' : '前'}`;
}

function windowTitle(windowData) {
  const seconds = windowData.window_seconds;
  const prefix = windowData.key.split(':', 1)[0];
  let period = seconds === 18_000 ? '5 小时窗口' : seconds === 604_800 ? '7 天窗口' : '';
  if (!period && seconds > 0) {
    period = seconds % 86_400 === 0 ? `${seconds / 86_400} 天窗口`
      : seconds % 3_600 === 0 ? `${seconds / 3_600} 小时窗口`
      : `${Math.ceil(seconds / 60)} 分钟窗口`;
  }
  if (!period) period = windowData.key.endsWith('secondary_window') ? '次级窗口' : '主窗口';
  return prefix === 'codex' ? period : `${prefix} · ${period}`;
}

function renderWindow(windowData) {
  const row = element('div', 'window');
  const line = element('div', 'window-line');
  line.append(element('span', 'window-title', windowTitle(windowData)));
  const used = windowData.used_percent;
  const remaining = typeof used === 'number' ? Math.max(0, Math.min(100, 100 - used)) : null;
  line.append(element('span', 'window-value', remaining === null ? '未知' : `${Math.round(remaining)}%`));
  if (windowData.reset_at_ms !== null) {
    line.append(element('span', 'window-reset', `${dateTime(windowData.reset_at_ms)} · ${relative(windowData.reset_at_ms)}`));
  }
  row.append(line);
  const bar = element('div', 'bar');
  const fill = element('div', `fill ${remaining < 30 ? 'low' : remaining < 70 ? 'medium' : ''}`);
  fill.style.width = `${remaining ?? 0}%`;
  bar.append(fill);
  row.append(bar);
  return row;
}

function renderAccount(account) {
  const card = element('article', `account${account.enabled ? '' : ' account-disabled'}`);
  card.dataset.accountId = account.id;
  if (drag?.active && drag.id === account.id) card.classList.add('account-dragging');
  const heading = element('div', 'heading');
  const plan = String(account.plan || '未知').trim();
  const lower = plan.toLowerCase();
  const tone = lower.includes('k12') ? 'k12' : lower.includes('team') ? 'team' : lower.includes('pro') ? 'pro' : lower.includes('plus') ? 'plus' : 'neutral';
  heading.append(element('span', `plan ${tone}`, plan.toUpperCase()));
  const flag = element('img', 'country-flag');
  const country = account.proxyCountry;
  const flagUrl = /^[A-Z]{2}$/.test(country) ? countryFlags[country] : undefined;
  const region = flagUrl ? new Intl.DisplayNames(['zh-CN'], { type: 'region' }).of(country) : '未知地区';
  flag.src = flagUrl || 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="%23858b87" stroke-width="1.5"%3E%3Ccircle cx="12" cy="12" r="10"/%3E%3Cellipse cx="12" cy="12" rx="4" ry="10"/%3E%3Cpath d="M2 12h20M4 6.5h16M4 17.5h16"/%3E%3C/svg%3E';
  flag.alt = region;
  flag.title = region;
  flag.width = 18;
  flag.height = 18;
  flag.draggable = false;
  heading.append(flag);
  const title = element('span', 'account-name', account.email || account.name || account.id);
  title.title = account.email || account.name || account.id;
  heading.append(title);
  const states = { ready: '正常', expired: '凭据过期', banned: '已封禁', invalid: '凭据无效', unknown: '待验证' };
  const status = account.enabled ? states[account.credentialState] : '已停用';
  const statusButton = element('button', `status ${account.enabled && account.credentialState === 'ready' ? '' : 'off'}`, `● ${status}`);
  statusButton.type = 'button';
  statusButton.title = account.enabled ? '停用账号调度' : '启用账号调度';
  statusButton.setAttribute('aria-label', statusButton.title);
  statusButton.disabled = busyAccounts.has(account.id);
  statusButton.addEventListener('click', () => accountAction(account, 'api/status'));
  heading.append(statusButton);
  const refreshButton = element('button', 'account-refresh', '↻');
  refreshButton.type = 'button';
  refreshButton.title = '主动刷新额度';
  refreshButton.setAttribute('aria-label', `刷新 ${account.email || account.name || account.id} 的额度`);
  refreshButton.disabled = busyAccounts.has(account.id);
  refreshButton.addEventListener('click', () => accountAction(account, 'api/refresh'));
  heading.append(refreshButton);
  card.append(heading);

  const expiry = element('div', 'expiry');
  expiry.append(element('span', 'label', '令牌到期时间'));
  const end = account.accessTokenExpiresAtMs;
  const remainingMs = end === null ? null : end - Date.now();
  const toneDate = remainingMs === null ? '' : remainingMs < 3 * 86_400_000 ? 'urgent' : remainingMs <= 5 * 86_400_000 ? 'soon' : 'valid';
  expiry.append(element('span', `date ${toneDate}`, dateTime(end) || '未知'));
  if (end !== null) expiry.append(element('span', 'relative', `· ${relative(end)}`));
  card.append(expiry);

  if (account.windows.length) account.windows.forEach((windowData) => card.append(renderWindow(windowData)));
  else card.append(element('p', 'empty', '等待被动额度数据'));
  if (account.error) card.append(element('p', 'foot', account.error));
  else if (account.observedAtMs !== null) card.append(element('p', 'foot', `额度采集于 ${dateTime(account.observedAtMs)}`));
  if (actionErrors.has(account.id)) card.append(element('p', 'foot action-error', actionErrors.get(account.id)));
  return card;
}

async function accountAction(account, path) {
  if (busyAccounts.has(account.id)) return;
  busyAccounts.add(account.id);
  actionErrors.delete(account.id);
  renderPage();
  try {
    const reply = await window.codexProxyPlugin.request({
      method: 'POST', path, contentType: 'application/json',
      body: JSON.stringify({ accountId: account.id }),
    });
    const payload = JSON.parse(new TextDecoder().decode(reply.body));
    if (reply.status !== 200) throw new Error(payload.error || `操作失败（${reply.status}）`);
    if (loading) reloadAfterLoad = true;
    else await refresh();
  } catch (error) {
    actionErrors.set(account.id, error.message);
  } finally {
    busyAccounts.delete(account.id);
    renderPage();
  }
}

function renderPage() {
  const pageCount = Math.ceil(accounts.length / pageSize);
  page = Math.min(page, Math.max(0, pageCount - 1));
  accountsNode.replaceChildren(...accounts.slice(page * pageSize, (page + 1) * pageSize).map(renderAccount));
  if (!accounts.length) accountsNode.append(element('p', 'empty', '暂无 Codex OAuth 账号'));
  paginationNode.hidden = pageCount <= 1;
  pageInfoNode.textContent = `第 ${page + 1} / ${pageCount} 页 · 每页 ${pageSize} 个`;
  previousButton.disabled = page === 0;
  nextButton.disabled = page >= pageCount - 1;
}

function clearPageTurn() {
  window.clearTimeout(pageTurnTimer);
  pageTurnTimer = null;
  pageTurnButton?.classList.remove('page-hover');
  pageTurnButton = null;
}

function clearDropTarget() {
  if (drag?.active) {
    drag.targetId = null;
    drag.marker.hidden = true;
  }
}

function updateDragTarget() {
  const hit = document.elementFromPoint(drag.x, drag.y);
  const button = hit?.closest('#previous, #next');
  if (button !== pageTurnButton) {
    clearPageTurn();
    if (button && !button.disabled) {
      pageTurnButton = button;
      button.classList.add('page-hover');
      pageTurnTimer = window.setTimeout(() => {
        pageTurnTimer = null;
        page += button === previousButton ? -1 : 1;
        clearDropTarget();
        renderPage();
      }, 600);
    }
  }
  clearDropTarget();
  let card = hit?.closest('.account');
  // 网格间隙命中容器，按最近卡片确定插入位置
  if (hit === accountsNode) {
    let nearest = Infinity;
    for (const candidate of accountsNode.children) {
      const bounds = candidate.getBoundingClientRect();
      const distance = Math.max(bounds.left - drag.x, 0, drag.x - bounds.right) ** 2
        + Math.max(bounds.top - drag.y, 0, drag.y - bounds.bottom) ** 2;
      if (distance < nearest) {
        nearest = distance;
        card = candidate;
      }
    }
  }
  if (card && accountsNode.contains(card) && card.dataset.accountId !== drag.id) {
    const bounds = card.getBoundingClientRect();
    const layout = getComputedStyle(accountsNode);
    const horizontal = layout.gridTemplateColumns.split(' ').length > 1;
    drag.after = horizontal ? drag.x > bounds.x + bounds.width / 2 : drag.y > bounds.y + bounds.height / 2;
    drag.targetId = card.dataset.accountId;
    const gap = parseFloat(horizontal ? layout.columnGap : layout.rowGap);
    const edge = horizontal ? (drag.after ? bounds.right : bounds.left) : (drag.after ? bounds.bottom : bounds.top);
    const position = edge + (drag.after ? gap / 2 : -gap / 2);
    drag.marker.style.left = `${horizontal ? Math.max(0, Math.min(document.documentElement.clientWidth - 3, position - 1.5)) : bounds.left}px`;
    drag.marker.style.top = `${horizontal ? bounds.top : position - 1.5}px`;
    drag.marker.style.width = `${horizontal ? 3 : bounds.width}px`;
    drag.marker.style.height = `${horizontal ? bounds.height : 3}px`;
    drag.marker.hidden = false;
  }
}

function startDrag(event) {
  // 只从容器空白开始，文字、图标、额度条和按钮保留原本操作
  if (event.button !== 0 || !event.isPrimary || event.pointerType === 'touch'
    || loading || savingOrder || busyAccounts.size || drag
    || !event.target.matches('.account, .heading, .expiry, .window, .window-line')) return;
  const card = event.target.closest('.account');
  if (!card) return;
  // 圆角控件的透明角落会命中父容器，仍按控件完整矩形排除
  if ([...card.querySelectorAll('button, span, img, .bar, .foot, .empty')].some((node) => {
    const bounds = node.getBoundingClientRect();
    return event.clientX >= bounds.left && event.clientX <= bounds.right
      && event.clientY >= bounds.top && event.clientY <= bounds.bottom;
  })) return;
  drag = { id: card.dataset.accountId, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, active: false };
  accountsNode.setPointerCapture(event.pointerId);
  event.preventDefault();
}

function moveDrag(event) {
  if (!drag || event.pointerId !== drag.pointerId) return;
  drag.x = event.clientX;
  drag.y = event.clientY;
  if (!drag.active) {
    if (Math.hypot(drag.x - drag.startX, drag.y - drag.startY) < 6) return;
    drag.active = true;
    const account = accounts.find((item) => item.id === drag.id);
    drag.preview = element('div', 'drag-preview', account.email || account.name || account.id);
    drag.preview.setAttribute('aria-hidden', 'true');
    drag.marker = element('div', 'drop-marker');
    drag.marker.hidden = true;
    drag.marker.setAttribute('aria-hidden', 'true');
    document.body.append(drag.preview, drag.marker);
    document.body.classList.add('sorting');
    orderStatusNode.textContent = '拖到目标卡片前后排序，悬停上一页 / 下一页可跨页移动';
    orderStatusNode.classList.remove('failed');
    orderStatusNode.hidden = false;
    renderPage();
  }
  drag.preview.style.transform = `translate(${drag.x + 12}px, ${drag.y + 12}px)`;
  updateDragTarget();
}

function endDrag(event, cancelled = false) {
  if (!drag || (event && event.pointerId !== drag.pointerId)) return;
  if (event && !cancelled && drag.active) {
    drag.x = event.clientX;
    drag.y = event.clientY;
    updateDragTarget();
  }
  const finished = drag;
  const targetId = !cancelled && finished.active ? finished.targetId : null;
  clearPageTurn();
  clearDropTarget();
  drag = null;
  if (accountsNode.hasPointerCapture(finished.pointerId)) accountsNode.releasePointerCapture(finished.pointerId);
  finished.preview?.remove();
  finished.marker?.remove();
  document.body.classList.remove('sorting');
  orderStatusNode.hidden = true;
  if (targetId) {
    const original = accounts;
    const moved = accounts.find((account) => account.id === finished.id);
    const reordered = accounts.filter((account) => account.id !== finished.id);
    const insertion = reordered.findIndex((account) => account.id === targetId) + (finished.after ? 1 : 0);
    reordered.splice(insertion, 0, moved);
    if (reordered.some((account, index) => account.id !== accounts[index].id)) {
      accounts = reordered;
      renderPage();
      void saveOrder(original);
      return;
    }
  }
  renderPage();
  if (reloadAfterLoad) { reloadAfterLoad = false; void refresh(); }
}

async function saveOrder(original) {
  savingOrder = true;
  reloadButton.disabled = true;
  orderStatusNode.textContent = '正在保存排序…';
  orderStatusNode.hidden = false;
  try {
    const reply = await window.codexProxyPlugin.request({
      method: 'POST', path: 'api/order', contentType: 'application/json',
      body: JSON.stringify({ accountIds: accounts.map((account) => account.id), version: orderVersion }),
    });
    const payload = JSON.parse(new TextDecoder().decode(reply.body));
    if (reply.status !== 200) throw new Error(payload.error || `保存失败（${reply.status}）`);
    orderVersion = payload.version;
    orderStatusNode.textContent = '排序已保存';
  } catch (error) {
    accounts = original;
    renderPage();
    orderStatusNode.textContent = `排序保存失败：${error.message}`;
    orderStatusNode.classList.add('failed');
  } finally {
    savingOrder = false;
    reloadButton.disabled = false;
    if (reloadAfterLoad) { reloadAfterLoad = false; void refresh(); }
  }
}

async function refresh() {
  if (loading || document.hidden) return;
  if (drag || savingOrder) { reloadAfterLoad = true; return; }
  loading = true;
  reloadButton.disabled = true;
  try {
    const reply = await window.codexProxyPlugin.request({ method: 'GET', path: 'api/accounts' });
    if (reply.status !== 200) throw new Error(`读取失败（${reply.status}）`);
    const payload = JSON.parse(new TextDecoder().decode(reply.body));
    accounts = payload.accounts;
    orderVersion = payload.orderVersion;
    const ids = new Set(accounts.map((account) => account.id));
    for (const id of actionErrors.keys()) if (!ids.has(id)) actionErrors.delete(id);
    renderPage();
    summaryNode.textContent = `${accounts.length} 个账号 · 每 30 秒读取一次缓存`;
    errorNode.hidden = true;
  } catch (error) {
    errorNode.textContent = `读取账号失败：${error.message}`;
    errorNode.hidden = false;
  } finally {
    loading = false;
    reloadButton.disabled = false;
    if (reloadAfterLoad) {
      reloadAfterLoad = false;
      void refresh();
    }
  }
}

function applyTheme() {
  document.documentElement.dataset.theme = window.codexProxyPlugin?.theme || 'light';
}

reloadButton.addEventListener('click', refresh);
accountsNode.addEventListener('pointerdown', startDrag);
accountsNode.addEventListener('pointermove', moveDrag);
accountsNode.addEventListener('pointerup', endDrag);
accountsNode.addEventListener('pointercancel', (event) => endDrag(event, true));
accountsNode.addEventListener('lostpointercapture', (event) => endDrag(event, true));
accountsNode.addEventListener('dragstart', (event) => event.preventDefault());
window.addEventListener('keydown', (event) => { if (event.key === 'Escape') endDrag(null, true); });
window.addEventListener('blur', () => endDrag(null, true));
window.addEventListener('pagehide', () => endDrag(null, true));
document.addEventListener('scroll', () => { if (drag?.active) updateDragTarget(); }, true);
window.addEventListener('resize', () => { if (drag?.active) updateDragTarget(); });
previousButton.addEventListener('click', () => { page--; renderPage(); });
nextButton.addEventListener('click', () => { page++; renderPage(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) endDrag(null, true);
  else refresh();
});
window.addEventListener('codex-proxy-themechange', applyTheme);
applyTheme();
refresh();
window.setInterval(refresh, 30_000);
