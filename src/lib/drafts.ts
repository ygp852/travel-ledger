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
