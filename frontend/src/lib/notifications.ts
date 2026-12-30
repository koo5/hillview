// Personal notification unread count for the nav bell badge. Polls
// GET /api/notifications/unread-count while logged in. 'activity_broadcast' is
// excluded entirely for now — it's high-volume and untargeted; a future
// follow-based targeted broadcast could count differently.
import { writable, derived, get } from 'svelte/store';
import { browser } from '$app/environment';
import { http } from '$lib/http';
import { auth } from '$lib/authStore';
import { createVisiblePoller } from '$lib/visiblePoller';

// Types whose unread rows should not drive the badge.
export const BADGE_EXCLUDE_TYPE = 'activity_broadcast';

export const unreadCount = writable<number>(0);

export const isAuthed = derived(auth, ($auth) => $auth.is_authenticated === true);

const POLL_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

export async function refreshUnreadCount(): Promise<void> {
	if (!browser || !get(isAuthed)) return;
	try {
		const res = await http.get(`/notifications/unread-count?exclude_type=${BADGE_EXCLUDE_TYPE}`, { timeoutMs: REQUEST_TIMEOUT_MS });
		if (!res.ok) return;
		const data = await res.json();
		unreadCount.set(data.unread_count ?? 0);
	} catch {
		// transient — keep last known count
	}
}

const poller = createVisiblePoller(refreshUnreadCount, POLL_INTERVAL_MS);

function stopPolling() {
	poller.stop();
	unreadCount.set(0);
}

if (browser) {
	isAuthed.subscribe((authed) => (authed ? poller.start() : stopPolling()));
}
