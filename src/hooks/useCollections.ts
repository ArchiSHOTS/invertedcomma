import { useState, useEffect, useCallback, useRef } from "react";
import { CustomCollection } from "../types";
import { useUser } from "../context/UserContext";

const LOCAL_KEY = "ic_collections_v2";
const MIGRATED_KEY = "ic_collections_v2_migrated";

function getToken() { return localStorage.getItem("ic_token") ?? ""; }
function authHeaders() {
  return { "Content-Type": "application/json", Authorization: `Bearer ${getToken()}` };
}

function loadLocal(): CustomCollection[] {
  try { return JSON.parse(localStorage.getItem(LOCAL_KEY) || "[]"); } catch { return []; }
}

/**
 * Shared collections state. Signed-in users are backed by the server
 * (Postgres); signed-out visitors fall back to localStorage so browsing
 * still works pre-auth. On first load after sign-in, any local collections
 * are imported to the server once (see MIGRATED_KEY) and the local key is
 * renamed rather than deleted, so nothing is lost if the import fails.
 */
export function useCollections() {
  const { isLoggedIn } = useUser();
  const [collections, setCollections] = useState<CustomCollection[]>([]);
  const [loaded, setLoaded] = useState(false);
  const migrationAttempted = useRef(false);

  const refresh = useCallback(async () => {
    if (!isLoggedIn) {
      setCollections(loadLocal());
      setLoaded(true);
      return;
    }
    try {
      const r = await fetch("/api/collections", { headers: authHeaders() });
      if (r.ok) {
        const d = await r.json();
        setCollections(d.collections || []);
      }
    } finally {
      setLoaded(true);
    }
  }, [isLoggedIn]);

  useEffect(() => { refresh(); }, [refresh]);

  // One-time migration per session: local collections exist, user is signed
  // in, and the initial server fetch has landed (so we know it's really empty
  // server-side, not just not-yet-loaded).
  useEffect(() => {
    if (!isLoggedIn || !loaded || migrationAttempted.current) return;
    const local = loadLocal();
    if (!local.length) return;
    migrationAttempted.current = true;
    (async () => {
      try {
        const r = await fetch("/api/collections/import", {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({
            collections: local.map(c => ({ name: c.name, description: c.description, quoteIds: c.quoteIds })),
          }),
        });
        if (!r.ok) return;
        const d = await r.json();
        setCollections(d.collections || []);
        if (d.imported > 0) {
          const raw = localStorage.getItem(LOCAL_KEY);
          if (raw) localStorage.setItem(MIGRATED_KEY, raw);
          localStorage.removeItem(LOCAL_KEY);
        }
      } catch {
        // Offline or server hiccup — local data is untouched, we'll retry next load.
      }
    })();
  }, [isLoggedIn, loaded]);

  const createCollection = useCallback(async (name: string, description?: string) => {
    if (!isLoggedIn) {
      const col: CustomCollection = { id: `col_${Date.now()}`, name, description, quoteIds: [] };
      setCollections(prev => [...prev, col]);
      return col;
    }
    const r = await fetch("/api/collections", {
      method: "POST", headers: authHeaders(), body: JSON.stringify({ name, description }),
    });
    if (!r.ok) return null;
    const d = await r.json();
    setCollections(prev => [...prev, d.collection]);
    return d.collection as CustomCollection;
  }, [isLoggedIn]);

  const deleteCollection = useCallback(async (id: string) => {
    const prev = collections;
    setCollections(cs => cs.filter(c => c.id !== id));
    if (!isLoggedIn) return;
    const r = await fetch(`/api/collections/${id}`, { method: "DELETE", headers: authHeaders() });
    if (!r.ok) setCollections(prev);
  }, [collections, isLoggedIn]);

  const updateCollectionMeta = useCallback(async (
    id: string, fields: Partial<{ name: string; description: string; isPublic: boolean }>
  ) => {
    const prev = collections;
    setCollections(cs => cs.map(c => c.id === id ? { ...c, ...fields } : c));
    if (!isLoggedIn) return;
    const r = await fetch(`/api/collections/${id}`, {
      method: "PUT", headers: authHeaders(), body: JSON.stringify(fields),
    });
    if (r.ok) {
      const d = await r.json();
      setCollections(cs => cs.map(c => c.id === id ? d.collection : c));
    } else {
      setCollections(prev);
    }
  }, [collections, isLoggedIn]);

  const addToCollection = useCallback(async (colId: string, quoteId: string) => {
    setCollections(cs => cs.map(c =>
      c.id === colId && !c.quoteIds.includes(quoteId) ? { ...c, quoteIds: [...c.quoteIds, quoteId] } : c
    ));
    if (!isLoggedIn) return;
    const r = await fetch(`/api/collections/${colId}/quotes`, {
      method: "POST", headers: authHeaders(), body: JSON.stringify({ quoteId }),
    });
    if (r.ok) {
      const d = await r.json();
      setCollections(cs => cs.map(c => c.id === colId ? d.collection : c));
    }
  }, [isLoggedIn]);

  const removeFromCollection = useCallback(async (colId: string, quoteId: string) => {
    setCollections(cs => cs.map(c =>
      c.id === colId ? { ...c, quoteIds: c.quoteIds.filter(id => id !== quoteId) } : c
    ));
    if (!isLoggedIn) return;
    const r = await fetch(`/api/collections/${colId}/quotes/${quoteId}`, {
      method: "DELETE", headers: authHeaders(),
    });
    if (r.ok) {
      const d = await r.json();
      setCollections(cs => cs.map(c => c.id === colId ? d.collection : c));
    }
  }, [isLoggedIn]);

  return {
    collections, setCollections, loaded,
    addToCollection, removeFromCollection,
    createCollection, deleteCollection,
    updateCollection: updateCollectionMeta,
  };
}
