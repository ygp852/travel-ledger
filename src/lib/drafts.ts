export interface OfflineDraftItem {
  id: string;
  kind: 'expense' | 'parse';
  clientRequestId: string;
  label: string;
  createdAt: string;
  payload: Record<string, unknown>;
}

const MAX_DRAFTS = 20;

function storageKey(roomId: string): string {
  return `tl_drafts_${roomId}`;
}

export function loadOfflineDrafts(roomId: string): OfflineDraftItem[] {
  try {
    const raw = localStorage.getItem(storageKey(roomId));
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? (arr as OfflineDraftItem[]) : [];
  } catch {
    return [];
  }
}

export function saveOfflineDraft(roomId: string, item: OfflineDraftItem): OfflineDraftItem[] {
  const cur = loadOfflineDrafts(roomId).filter((d) => d.clientRequestId !== item.clientRequestId);
  const next = [item, ...cur].slice(0, MAX_DRAFTS);
  try {
    localStorage.setItem(storageKey(roomId), JSON.stringify(next));
  } catch {
    // Ignore quota errors in restricted storage
  }
  return next;
}

export function removeOfflineDraft(roomId: string, draftId: string): OfflineDraftItem[] {
  const next = loadOfflineDrafts(roomId).filter((d) => d.id !== draftId);
  try {
    localStorage.setItem(storageKey(roomId), JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}

export function loadActorMemberId(roomId: string): string | null {
  try {
    return localStorage.getItem(`tl_actor_${roomId}`);
  } catch {
    return null;
  }
}

export function saveActorMemberId(roomId: string, memberId: string): void {
  try {
    localStorage.setItem(`tl_actor_${roomId}`, memberId);
  } catch {
    // Ignore storage errors
  }
}

export interface RecentRoomItem {
  id: string;
  name: string;
  baseCurrency: string;
  defaultCurrency: string;
  memberCount: number;
  hasPin: boolean;
  lastVisitedAt: string;
}

const RECENT_ROOMS_KEY = 'tl_recent_rooms_v1';
const MAX_RECENT_ROOMS = 30;

export function loadRecentRooms(): RecentRoomItem[] {
  try {
    const raw = localStorage.getItem(RECENT_ROOMS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter(
      (item): item is RecentRoomItem =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as RecentRoomItem).id === 'string' &&
        typeof (item as RecentRoomItem).name === 'string',
    );
  } catch {
    return [];
  }
}

export function upsertRecentRoom(
  item: Omit<RecentRoomItem, 'lastVisitedAt'>,
): RecentRoomItem[] {
  const entry: RecentRoomItem = {
    ...item,
    lastVisitedAt: new Date().toISOString(),
  };
  const next = [entry, ...loadRecentRooms().filter((r) => r.id !== item.id)].slice(
    0,
    MAX_RECENT_ROOMS,
  );
  try {
    localStorage.setItem(RECENT_ROOMS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}

export function removeRecentRoom(roomId: string): RecentRoomItem[] {
  const next = loadRecentRooms().filter((r) => r.id !== roomId);
  try {
    localStorage.setItem(RECENT_ROOMS_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage errors
  }
  return next;
}
