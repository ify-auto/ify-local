/**
 * The sidebar.
 *
 * It is rendered from `ROUTES`, so the navigation IS the route table: the seven pages the task
 * defines, in that order, with nothing added. A page's description becomes its tooltip, and the
 * active entry is marked with `aria-current` as well as the visual state.
 *
 * The footer is not navigation: it states what the local process actually is (service, version, and the
 * LOCAL base address this panel is being served on) and is filled from the same status document the
 * Dashboard reads. The address is the runtime's own, never the main server's — the two are different
 * things, and showing the main server there named the wrong process.
 */

import { ROUTES, current, navigate } from '../core/router.js';
import { el } from '../core/ui.js';
import { store } from '../core/state.js';
import { unread as notificationUnread, subscribe as subscribeToNotifications } from '../core/notifications.js';
import { icon } from './icon.js';

const NOTIFICATION_PATH = '/notifications';

const ICONS = {
  '/dashboard': 'dashboard',
  '/account': 'account',
  '/profiles': 'profiles',
  '/sessions': 'sessions',
  '/proxies': 'proxies',
  '/payload': 'payload',
  '/notifications': 'inbox'
};

/** The tooltip for the notifications entry: a count while unread, a clean state at zero. */
function unreadTooltip(count) {
  const value = Math.max(0, Number(count) || 0);
  if (value === 0) return 'No unread notifications';
  return `${value} unread notification${value === 1 ? '' : 's'}`;
}

/**
 * Paints (or removes) the unread badge and its tooltip on ONE notifications nav item.
 * The badge is hidden at zero, and the tooltip says the inbox is clear.
 */
function paintUnread(node, count) {
  const value = Math.max(0, Number(count) || 0);
  node.title = unreadTooltip(value);
  node.setAttribute('aria-label', value > 0 ? `Notifications, ${value} unread` : 'Notifications, no unread');

  let badge = node.querySelector('.nav-badge');
  if (value === 0) {
    if (badge) badge.remove();
    return;
  }

  if (!badge) {
    badge = el('span', { class: 'nav-badge', 'aria-hidden': 'true' });
    node.append(badge);
  }
  badge.textContent = String(value);
}

/** Re-applies the unread count after it changes, without rebuilding the sidebar. */
export function updateNotificationBadge() {
  const button = document.getElementById('sidebar')?.querySelector(`[data-path="${NOTIFICATION_PATH}"]`);
  if (!button) return;
  paintUnread(button, notificationUnread());
}

function entry(route, active) {
  const node = el(
    'button',
    {
      class: `nav-item${active ? ' active' : ''}`,
      type: 'button',
      title: route.desc,
      'aria-current': active ? 'page' : null,
      onclick: () => navigate(route.path)
    },
    icon(ICONS[route.path] ?? 'dashboard', 'nav-icon'),
    el('span', { text: route.title })
  );
  node.dataset.path = route.path;
  if (route.path === NOTIFICATION_PATH) paintUnread(node, notificationUnread());
  return node;
}

/** Renders (or re-renders) the whole sidebar for the current path. */
export function renderNav() {
  const sidebar = document.getElementById('sidebar');
  if (!sidebar) return;

  const active = current();
  sidebar.replaceChildren(
    el('div', { class: 'nav-section', text: 'Client' }),
    ...ROUTES.map((route) => entry(route, route.path === active)),
    el('div', { class: 'sidebar-foot', id: 'sidebar-foot' })
  );

  renderFooter();
  updateNotificationBadge();
}

/** The runtime identity in the sidebar footer. Never a credential, and never the MAIN server's address. */
function renderFooter() {
  const foot = document.getElementById('sidebar-foot');
  if (!foot) return;

  const status = store.data.status;
  if (!status) {
    foot.replaceChildren(el('strong', { text: 'Local runtime' }), el('span', { text: 'connecting…' }));
    return;
  }

  foot.replaceChildren(
    el('strong', { text: 'Local runtime' }),
    el('span', { text: `${status.service ?? 'ify-local'} · ${status.version ?? '—'}` }),
    el('span', { class: 'mono', text: status.local?.url ?? '—' })
  );
}

/** Mounts the sidebar and keeps it in step with routing and with the runtime status. */
export function mountNav() {
  renderNav();
  document.addEventListener('route:changed', renderNav);
  // The footer reads ONE document: a proxy or session write must not re-render it.
  store.subscribe((_, { changed } = { changed: [] }) => {
    if (changed.length === 0 || changed.includes('status')) renderFooter();
  });
  // The unread count changes without a route change (a live receipt, a read, a removal),
  // so the badge is patched in place instead of rebuilding the sidebar.
  subscribeToNotifications(() => updateNotificationBadge());
}

