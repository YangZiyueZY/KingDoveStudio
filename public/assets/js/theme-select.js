// 主题化下拉选择：原生 <select> 仍是值与表单的真相源；弹出菜单改为主题样式，支持鼠标、触屏与键盘。

const MENU_ID = 'ef-select-menu';
let menu = null;
let openState = null;
let globalsBound = false;
let suppressClickUntil = 0;

function ensureMenu() {
  if (menu) return menu;
  menu = document.createElement('div');
  menu.id = MENU_ID;
  menu.className = 'ef-select-menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;
  document.body.appendChild(menu);
  return menu;
}

function bindGlobal() {
  if (globalsBound) return;
  globalsBound = true;
  document.addEventListener('pointerdown', (event) => {
    if (!openState) return;
    if (menu.contains(event.target) || event.target === openState.select) return;
    // 命中 select 区域（或它的父容器 / 关联 label）时不在这里关闭：交给点击逻辑做开/关切换，
    // 否则「菜单打开时再点一次下拉框」会先关后开，看起来像关不掉。
    if (pointHitsSelect(openState.select, event)) return;
    const host = openState.select.parentElement;
    if (host && event.target && host.contains(event.target)) return;
    const label = event.target && event.target.closest ? event.target.closest('label[for]') : null;
    if (label && openState.select.id && label.getAttribute('for') === openState.select.id) return;
    closeMenu(false);
  }, true);
  window.addEventListener('resize', () => { if (openState) closeMenu(false); });
  window.addEventListener('scroll', (event) => {
    if (!openState) return;
    if (event.target && event.target.nodeType && menu.contains(event.target)) return;
    closeMenu(false);
  }, true);
  window.addEventListener('blur', () => { if (openState) closeMenu(false); });
  window.addEventListener('hashchange', () => { if (openState) closeMenu(false); });
}

function enabledIndex(items, from, delta) {
  if (!items.length) return -1;
  let index = from;
  for (let step = 0; step < items.length; step += 1) {
    index = (index + delta + items.length) % items.length;
    if (items[index] && !items[index].disabled) return index;
  }
  return -1;
}

function firstEnabled(items) {
  return items.findIndex((item) => !item.disabled);
}

function lastEnabled(items) {
  for (let i = items.length - 1; i >= 0; i -= 1) if (!items[i].disabled) return i;
  return -1;
}

function positionMenu(select) {
  const m = menu;
  const rect = select.getBoundingClientRect();
  const margin = 8;
  const vw = window.innerWidth || document.documentElement.clientWidth || 1024;
  const vh = window.innerHeight || document.documentElement.clientHeight || 768;
  const maxWidth = Math.max(160, Math.min(420, vw - margin * 2));
  m.style.maxWidth = maxWidth + 'px';
  m.style.minWidth = Math.max(rect.width, Math.min(200, vw - margin * 2)) + 'px';
  m.style.left = '0px';
  m.style.top = '0px';
  const size = m.getBoundingClientRect();
  const width = Math.min(size.width || Math.max(rect.width, 200), maxWidth);
  let left = rect.left;
  if (left + width > vw - margin) left = vw - margin - width;
  left = Math.max(margin, left);
  const height = size.height || 0;
  let top = rect.bottom + 4;
  if (top + height > vh - margin) {
    const above = rect.top - 4 - height;
    if (above >= margin) top = above;
    else top = Math.max(margin, vh - margin - Math.min(height, vh - margin * 2));
  }
  m.style.left = Math.round(left) + 'px';
  m.style.top = Math.round(top) + 'px';
}

function scrollItemIntoView(item) {
  if (!item || !item.button || !menu) return;
  const top = item.button.offsetTop;
  const bottom = top + item.button.offsetHeight;
  const visibleTop = menu.scrollTop;
  const visibleBottom = visibleTop + menu.clientHeight;
  if (top < visibleTop) menu.scrollTop = top;
  else if (bottom > visibleBottom) menu.scrollTop = bottom - menu.clientHeight;
}

function setActive(index, scroll = true) {
  if (!openState) return;
  const { items, select } = openState;
  if (index < 0 || index >= items.length || items[index].disabled) return;
  openState.active = index;
  items.forEach((item, i) => item.button.classList.toggle('is-active', i === index));
  select.setAttribute('aria-activedescendant', items[index].button.id);
  if (scroll) scrollItemIntoView(items[index]);
}

function closeMenu(restoreFocus = false) {
  if (!openState) return;
  const { select } = openState;
  openState = null;
  if (menu) { menu.hidden = true; menu.innerHTML = ''; }
  select.setAttribute('aria-expanded', 'false');
  select.removeAttribute('aria-activedescendant');
  select.classList.remove('is-open');
  if (restoreFocus && select && document.contains(select)) {
    try { select.focus({ preventScroll: true }); } catch (error) { select.focus(); }
  }
}

function chooseItem(index) {
  if (!openState) return;
  const state = openState;
  const item = state.items[index];
  if (!item || item.disabled) return;
  const select = state.select;
  closeMenu(false);
  // 防止键盘选择后的 keyup/click 又把菜单打开一次。
  suppressClickUntil = performance.now() + 400;
  if (select.selectedIndex !== item.index) {
    select.selectedIndex = item.index;
    select.dispatchEvent(new Event('input', { bubbles: true }));
    select.dispatchEvent(new Event('change', { bubbles: true }));
  }
  try { select.focus({ preventScroll: true }); } catch (error) { select.focus(); }
}

function moveActive(delta) {
  if (!openState) return;
  const next = enabledIndex(openState.items, openState.active, delta);
  if (next >= 0) setActive(next);
}

function openMenu(select, direction = 'selected') {
  if (!select || select.disabled || select.multiple) return;
  if (openState) closeMenu(false);
  const m = ensureMenu();
  m.innerHTML = '';
  const items = [];
  for (let i = 0; i < select.options.length; i += 1) {
    const option = select.options[i];
    if (!option || option.hidden) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'ef-select-option';
    button.id = 'ef-select-opt-' + i;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-selected', String(i === select.selectedIndex));
    if (option.disabled) {
      button.disabled = true;
      button.setAttribute('aria-disabled', 'true');
    }
    const text = document.createElement('span');
    text.className = 'ef-select-text';
    text.textContent = String(option.label || option.textContent || option.value || '').trim();
    const mark = document.createElement('span');
    mark.className = 'ef-select-mark';
    mark.setAttribute('aria-hidden', 'true');
    button.append(text, mark);
    const item = { button, index: i, disabled: Boolean(option.disabled) };
    button.addEventListener('click', (event) => {
      event.preventDefault();
      const at = items.indexOf(item);
      if (at >= 0 && !item.disabled) chooseItem(at);
    });
    button.addEventListener('pointerenter', () => {
      const at = items.indexOf(item);
      if (at >= 0 && !item.disabled) setActive(at, false);
    });
    items.push(item);
    m.appendChild(button);
  }
  if (!items.length) return;
  let active = items.findIndex((item) => item.index === select.selectedIndex && !item.disabled);
  if (direction === 'first') active = firstEnabled(items);
  else if (direction === 'last') active = lastEnabled(items);
  if (active < 0) active = firstEnabled(items);
  if (active < 0) return;
  m.hidden = false;
  m.style.visibility = 'hidden';
  openState = { select, items, active: -1 };
  bindGlobal();
  select.setAttribute('aria-expanded', 'true');
  select.classList.add('is-open');
  positionMenu(select);
  setActive(active, true);
  m.style.visibility = '';
  try { select.focus({ preventScroll: true }); } catch (error) { select.focus(); }
}

function onKeyDown(event) {
  const select = event.currentTarget;
  if (!select || select.disabled) return;
  const key = event.key;
  const isOpen = Boolean(openState && openState.select === select);
  if (!isOpen) {
    if (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' || key === ' ') {
      event.preventDefault();
      openMenu(select, 'selected');
    }
    return;
  }
  if (key === 'ArrowDown') { event.preventDefault(); moveActive(1); }
  else if (key === 'ArrowUp') { event.preventDefault(); moveActive(-1); }
  else if (key === 'Home') { event.preventDefault(); setActive(firstEnabled(openState.items)); }
  else if (key === 'End') { event.preventDefault(); setActive(lastEnabled(openState.items)); }
  else if (key === 'Enter' || key === ' ') { event.preventDefault(); chooseItem(openState.active); }
  else if (key === 'Escape') { event.preventDefault(); closeMenu(true); }
  else if (key === 'Tab') { closeMenu(false); }
}

// 指针落点是否落在 select 的矩形内：select 自身已 pointer-events:none，点击实际命中父元素。
function pointHitsSelect(select, event) {
  if (!event || typeof event.clientX !== 'number' || typeof event.clientY !== 'number') return false;
  const rect = select.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  return event.clientX >= rect.left && event.clientX <= rect.right
    && event.clientY >= rect.top && event.clientY <= rect.bottom;
}

function toggleFromPointer(select) {
  if (!select || select.disabled) return;
  try { select.focus({ preventScroll: true }); } catch (error) { select.focus(); }
  if (openState && openState.select === select) {
    closeMenu(false);
    suppressClickUntil = performance.now() + 500;
  } else {
    openMenu(select, 'selected');
  }
}

// 移动端（Android Chrome / 国产内核）只拦 pointerdown、mousedown、click 的默认行为拦不住系统原生选择器：
// 触摸时系统菜单照样弹出，与主题菜单同时出现。所以原生 select 只保留「值 + 键盘」职责
// （CSS：pointer-events: none），指针交互改由父元素上的命中测试接管；<label for> 与包裹用的 <label>
// 会把点击转发给 select 并唤出系统选择器，这里一并拦下并打开主题菜单。
function bindHitArea(select) {
  if (select.dataset.efHit === '1') return;
  const host = select.parentElement;
  if (!host) return;
  select.dataset.efHit = '1';
  host.classList.add('ef-select-host');
  host.addEventListener('click', (event) => {
    const target = event.target;
    if (target === select) return;
    if (target && target !== host && target.closest && target.closest('button, a, input, textarea, select, [role="button"]')) return;
    const inLabel = host.tagName === 'LABEL';
    if (!pointHitsSelect(select, event) && !inLabel) return;
    event.preventDefault();
    toggleFromPointer(select);
  }, true);
  // <label for="id"> 形式的外部标签：点击同样会激活原生 select。
  const id = select.id;
  if (id) {
    const labels = document.querySelectorAll('label[for="' + id.replace(/"/g, '') + '"]');
    for (let i = 0; i < labels.length; i += 1) {
      const label = labels[i];
      if (label.dataset.efHit === '1') continue;
      label.dataset.efHit = '1';
      label.classList.add('ef-select-host');
      label.addEventListener('click', (event) => {
        event.preventDefault();
        toggleFromPointer(select);
      }, true);
    }
  }
}

function enhanceSelect(select) {
  if (!(select instanceof HTMLSelectElement) || select.multiple || select.size > 1) return;
  if (select.dataset.efSelect === '1') return;
  select.dataset.efSelect = '1';
  select.classList.add('ef-select');
  select.setAttribute('aria-haspopup', 'listbox');
  select.setAttribute('aria-controls', MENU_ID);
  select.setAttribute('aria-expanded', 'false');
  ensureMenu();
  bindHitArea(select);
  // 键盘（Tab 聚焦后用方向键 / 回车 / 空格）仍然直接作用于原生 select。
  select.addEventListener('keydown', onKeyDown);
  // 兜底：万一某个内核不给表单控件应用 pointer-events:none，仍拦住系统选择器并打开主题菜单。
  select.addEventListener('pointerdown', (event) => {
    if (select.disabled) return;
    if (event.button !== undefined && event.button !== 0) return;
    event.preventDefault();
    toggleFromPointer(select);
  });
  select.addEventListener('click', (event) => {
    if (select.disabled) { event.preventDefault(); return; }
    event.preventDefault();
    if (performance.now() < suppressClickUntil) return;
    if (openState && openState.select === select) return;
    try { select.focus({ preventScroll: true }); } catch (error) { select.focus(); }
    openMenu(select, 'selected');
  });
}

export function enhanceSelects(root = document) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll('select').forEach(enhanceSelect);
}
