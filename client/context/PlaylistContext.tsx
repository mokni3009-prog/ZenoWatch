import React, {
  createContext,
  useContext,
  useState,
  useEffect,
  useCallback,
  useRef,
  useMemo,
  ReactNode,
} from "react";
import { AppState, AppStateStatus } from "react-native";
import { Channel, Playlist } from "@/types/playlist";
import * as storage from "@/lib/storage";
import { parsePlaylist, fetchAndParsePlaylist } from "@/lib/m3u-parser";
import { syncFavourites } from "@/lib/tv-channel";
import { reportFeatureError } from "@/lib/errorReporter";

/**
 * Fetch vs parse classification for playlist-load failures.
 * Returns null for anything else (e.g. a storage failure, which
 * storage.ts already filed) so one failure makes exactly one report.
 */
function classifyPlaylistLoadError(err: unknown): "fetch" | "parse" | null {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  if (msg.startsWith("Could not fetch playlist")) return "fetch";
  if (msg.startsWith("Failed to parse playlist")) return "parse";
  return null;
}

function reportPlaylistLoadError(err: unknown, source: string): void {
  const action = classifyPlaylistLoadError(err);
  if (!action) return;
  reportFeatureError("playlist", action, err, { source });
}

function reportEmptyPlaylist(source: string): void {
  reportFeatureError(
    "playlist",
    "empty",
    new Error("Playlist loaded with zero channels"),
    { source },
  );
}

interface PlaylistContextType {
  playlist: Playlist | null;
  playlists: storage.PlaylistInfo[];
  activePlaylistId: string | null;
  favorites: string[];
  favoriteCategories: string[];
  recentChannels: string[];
  settings: storage.AppSettings;
  isLoading: boolean;
  isLoadingPlaylist: boolean;
  cancelLoading: () => void;
  error: string | null;
  loadPlaylistFromUrl: (url: string, name: string) => Promise<void>;
  loadPlaylistFromFile: (content: string, name: string) => Promise<void>;
  updatePlaylistInfo: (
    playlistId: string,
    name: string,
    url?: string,
  ) => Promise<void>;
  switchPlaylist: (playlistId: string) => Promise<void>;
  deletePlaylist: (playlistId: string) => Promise<void>;
  toggleFavorite: (channelId: string) => Promise<void>;
  toggleFavoriteCategory: (category: string) => Promise<void>;
  addToRecent: (channelId: string) => Promise<void>;
  updateSettings: (settings: Partial<storage.AppSettings>) => Promise<void>;
  clearPlaylist: () => Promise<void>;
  clearAllData: () => Promise<void>;
  refreshPlaylist: () => Promise<void>;
  getChannelById: (id: string) => Channel | undefined;
  getChannelsByCategory: (category: string) => Channel[];
  getFavoriteChannels: () => Channel[];
  getFavoriteCategoryChannels: () => Channel[];
  searchChannels: (query: string) => Channel[];
  isCategoryFavorite: (category: string) => boolean;
}

const PlaylistContext = createContext<PlaylistContextType | undefined>(
  undefined,
);

export function PlaylistProvider({ children }: { children: ReactNode }) {
  const [playlist, setPlaylist] = useState<Playlist | null>(null);
  const [playlists, setPlaylists] = useState<storage.PlaylistInfo[]>([]);
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
  const [favorites, setFavorites] = useState<string[]>([]);
  const [favoriteCategories, setFavoriteCategories] = useState<string[]>([]);
  const [recentChannels, setRecentChannels] = useState<string[]>([]);
  const [settings, setSettings] = useState<storage.AppSettings>(
    storage.DEFAULT_SETTINGS,
  );
  const [isLoading, setIsLoading] = useState(true);
  const [isLoadingPlaylist, setIsLoadingPlaylist] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoRefreshTimerRef = useRef<NodeJS.Timeout | null>(null);
  const lastRefreshTimeRef = useRef<number>(Date.now());

  const channelIndexMap = useMemo(() => {
    if (!playlist) return new Map<string, Channel>();
    const map = new Map<string, Channel>();
    for (const ch of playlist.channels) {
      map.set(ch.id, ch);
    }
    return map;
  }, [playlist]);

  const categoryIndexMap = useMemo(() => {
    if (!playlist) return new Map<string, Channel[]>();
    const map = new Map<string, Channel[]>();
    for (const ch of playlist.channels) {
      const group = ch.group || "";
      const arr = map.get(group);
      if (arr) {
        arr.push(ch);
      } else {
        map.set(group, [ch]);
      }
    }
    return map;
  }, [playlist]);

  const favoriteSet = useMemo(() => new Set(favorites), [favorites]);
  const favoriteCategorySet = useMemo(
    () => new Set(favoriteCategories),
    [favoriteCategories],
  );
  const channelSearchIndex = useMemo(
    () =>
      (playlist?.channels || []).map((channel) => ({
        channel,
        name: channel.name.toLowerCase(),
        group: (channel.group || "").toLowerCase(),
      })),
    [playlist],
  );

  useEffect(() => {
    loadInitialData();
  }, []);

  const getRefreshIntervalMs = useCallback(
    (
      interval: storage.AutoRefreshInterval,
      customMinutes?: number,
    ): number | null => {
      switch (interval) {
        case "5min":
          return 5 * 60 * 1000;
        case "15min":
          return 15 * 60 * 1000;
        case "1day":
          return 24 * 60 * 60 * 1000;
        case "custom": {
          const mins = Math.max(1, customMinutes ?? 15);
          return mins * 60 * 1000;
        }
        default:
          return null;
      }
    },
    [],
  );

  const performAutoRefresh = useCallback(async () => {
    if (isLoadingPlaylist) return;

    const currentPlaylistInfo = playlists.find(
      (p) => p.id === activePlaylistId,
    );
    if (!currentPlaylistInfo?.url) return;

    try {
      const newPlaylist = await fetchAndParsePlaylist(
        currentPlaylistInfo.url,
        currentPlaylistInfo.name,
      );
      // Preserve the existing playlist ID so storage overwrites in-place
      // and channel IDs (favourites, recents) remain valid.
      newPlaylist.id = currentPlaylistInfo.id;
      await storage.savePlaylist(newPlaylist, "m3u");
      setPlaylist(newPlaylist);
      if (newPlaylist.channels.length === 0) {
        reportEmptyPlaylist("auto-refresh");
      }
      const updatedPlaylists = await storage.getPlaylistList();
      setPlaylists(updatedPlaylists);
      lastRefreshTimeRef.current = Date.now();
    } catch (err) {
      reportPlaylistLoadError(err, "auto-refresh");
      console.warn("Auto-refresh failed:", err);
    }
  }, [activePlaylistId, playlists, isLoadingPlaylist]);

  useEffect(() => {
    if (autoRefreshTimerRef.current) {
      clearInterval(autoRefreshTimerRef.current);
      autoRefreshTimerRef.current = null;
    }

    const intervalMs = getRefreshIntervalMs(
      settings.autoRefreshInterval,
      settings.customRefreshMinutes,
    );
    if (intervalMs && activePlaylistId) {
      autoRefreshTimerRef.current = setInterval(() => {
        performAutoRefresh();
      }, intervalMs);
    }

    return () => {
      if (autoRefreshTimerRef.current) {
        clearInterval(autoRefreshTimerRef.current);
      }
    };
  }, [
    settings.autoRefreshInterval,
    settings.customRefreshMinutes,
    activePlaylistId,
    getRefreshIntervalMs,
    performAutoRefresh,
  ]);

  useEffect(() => {
    const handleAppStateChange = (nextAppState: AppStateStatus) => {
      if (nextAppState === "active" && settings.autoRefreshInterval !== "off") {
        const intervalMs = getRefreshIntervalMs(
          settings.autoRefreshInterval,
          settings.customRefreshMinutes,
        );
        if (intervalMs) {
          const timeSinceLastRefresh = Date.now() - lastRefreshTimeRef.current;
          if (timeSinceLastRefresh >= intervalMs) {
            performAutoRefresh();
          }
        }
      }
    };

    const subscription = AppState.addEventListener(
      "change",
      handleAppStateChange,
    );
    return () => subscription?.remove();
  }, [
    settings.autoRefreshInterval,
    settings.customRefreshMinutes,
    getRefreshIntervalMs,
    performAutoRefresh,
  ]);

  const loadInitialData = async () => {
    try {
      setIsLoading(true);
      const [
        savedPlaylists,
        savedActiveId,
        savedFavorites,
        savedFavoriteCategories,
        savedRecent,
        savedSettings,
      ] = await Promise.all([
        storage.getPlaylistList(),
        storage.getActivePlaylistId(),
        storage.getFavorites(),
        storage.getFavoriteCategories(),
        storage.getRecentChannels(),
        storage.getSettings(),
      ]);

      setPlaylists(savedPlaylists);
      setActivePlaylistId(savedActiveId);
      setFavorites(savedFavorites);
      setFavoriteCategories(savedFavoriteCategories);
      setRecentChannels(savedRecent);
      setSettings(savedSettings);

      if (savedActiveId) {
        const savedPlaylist = await storage.getPlaylist(savedActiveId);
        if (savedPlaylist) {
          setPlaylist(savedPlaylist);

          // Sync favourites to the Android TV launcher home row on startup
          // so the row is populated after a reinstall or data clear without
          // needing to toggle a favourite first.
          if (savedFavorites.length > 0) {
            const idMap = new Map<string, Channel>();
            for (const ch of savedPlaylist.channels) idMap.set(ch.id, ch);
            const favChannels = savedFavorites
              .map((id) => idMap.get(id))
              .filter((ch): ch is Channel => ch !== undefined)
              .map((ch) => ({ id: ch.id, name: ch.name, logo: ch.logo }));
            syncFavourites(favChannels);
          }
        }
      }
    } catch (err) {
      reportFeatureError("storage", "load-initial", err);
      console.error("Error loading initial data:", err);
      setError("Failed to load saved data");
    } finally {
      setIsLoading(false);
    }
  };

  const loadPlaylistFromUrl = async (url: string, name: string) => {
    try {
      setIsLoadingPlaylist(true);
      setError(null);
      const newPlaylist = await fetchAndParsePlaylist(url, name);
      await storage.savePlaylist(newPlaylist, "m3u");
      setPlaylist(newPlaylist);
      if (newPlaylist.channels.length === 0) {
        reportEmptyPlaylist("url");
      }
      setActivePlaylistId(newPlaylist.id);
      const updatedPlaylists = await storage.getPlaylistList();
      setPlaylists(updatedPlaylists);
    } catch (err: any) {
      reportPlaylistLoadError(err, "url");
      setError(err.message || "Failed to load playlist");
      throw err;
    } finally {
      setIsLoadingPlaylist(false);
    }
  };

  const loadPlaylistFromFile = async (content: string, name: string) => {
    try {
      setIsLoadingPlaylist(true);
      setError(null);
      const newPlaylist = parsePlaylist(content, name);
      await storage.savePlaylist(newPlaylist, "m3u");
      setPlaylist(newPlaylist);
      if (newPlaylist.channels.length === 0) {
        reportEmptyPlaylist("file");
      }
      setActivePlaylistId(newPlaylist.id);
      const updatedPlaylists = await storage.getPlaylistList();
      setPlaylists(updatedPlaylists);
    } catch (err: any) {
      reportPlaylistLoadError(err, "file");
      setError(err.message || "Failed to parse playlist");
      throw err;
    } finally {
      setIsLoadingPlaylist(false);
    }
  };

  const switchPlaylist = async (playlistId: string) => {
    try {
      setIsLoadingPlaylist(true);
      const loadedPlaylist = await storage.getPlaylist(playlistId);
      if (loadedPlaylist) {
        setPlaylist(loadedPlaylist);
        setActivePlaylistId(playlistId);
        await storage.setActivePlaylistId(playlistId);
      }
    } catch (err: any) {
      setError(err.message || "Failed to switch playlist");
    } finally {
      setIsLoadingPlaylist(false);
    }
  };

  const updatePlaylistInfo = async (
    playlistId: string,
    name: string,
    url?: string,
  ) => {
    try {
      const currentPlaylistInfo = playlists.find((p) => p.id === playlistId);
      const urlChanged = url && currentPlaylistInfo?.url !== url;

      if (urlChanged && url) {
        setIsLoadingPlaylist(true);
        const newPlaylist = await fetchAndParsePlaylist(url, name);
        newPlaylist.id = playlistId;
        await storage.savePlaylist(newPlaylist, "m3u");

        if (activePlaylistId === playlistId) {
          setPlaylist(newPlaylist);
        }
      } else {
        await storage.updatePlaylistInfo(playlistId, name, url);

        if (activePlaylistId === playlistId && playlist) {
          setPlaylist({ ...playlist, name, url: url || playlist.url });
        }
      }

      const updatedPlaylists = await storage.getPlaylistList();
      setPlaylists(updatedPlaylists);
    } catch (err: any) {
      // Fetch/parse failures are filed here; a storage failure inside
      // (savePlaylist) was already filed by storage.ts.
      reportPlaylistLoadError(err, "update");
      setError(err.message || "Failed to update playlist");
      throw err;
    } finally {
      setIsLoadingPlaylist(false);
    }
  };

  const deletePlaylistFn = async (playlistId: string) => {
    try {
      await storage.deletePlaylist(playlistId);
      const updatedPlaylists = await storage.getPlaylistList();
      setPlaylists(updatedPlaylists);

      if (activePlaylistId === playlistId) {
        if (updatedPlaylists.length > 0) {
          await switchPlaylist(updatedPlaylists[0].id);
        } else {
          setPlaylist(null);
          setActivePlaylistId(null);
        }
      }
    } catch (err) {
      // Storage already filed the failure; keep the UI state as-is.
      console.error("Error deleting playlist:", err);
    }
  };

  const toggleFavorite = async (channelId: string) => {
    try {
      const newFavorites = await storage.toggleFavorite(channelId);
      setFavorites(newFavorites);
      // Sync the updated favourites list to the Android TV launcher channel
      const favChannels = newFavorites
        .map((id) => channelIndexMap.get(id))
        .filter((ch): ch is Channel => ch !== undefined)
        .map((ch) => ({ id: ch.id, name: ch.name, logo: ch.logo }));
      syncFavourites(favChannels);
    } catch (err) {
      // Storage already filed the failure; keep the UI state as-is.
      console.error("Error toggling favorite:", err);
    }
  };

  const toggleFavoriteCategory = async (category: string) => {
    try {
      const newFavoriteCategories =
        await storage.toggleFavoriteCategory(category);
      setFavoriteCategories(newFavoriteCategories);
    } catch (err) {
      // Storage already filed the failure; keep the UI state as-is.
      console.error("Error toggling favorite category:", err);
    }
  };

  const isCategoryFavorite = useCallback(
    (category: string): boolean => {
      return favoriteCategorySet.has(category);
    },
    [favoriteCategorySet],
  );

  const addToRecent = async (channelId: string) => {
    try {
      await storage.addRecentChannel(channelId);
      await storage.setLastPlayedChannel(channelId);
      const recent = await storage.getRecentChannels();
      setRecentChannels(recent);
    } catch (err) {
      // Storage already filed the failure; recents are non-critical.
      console.error("Error adding recent channel:", err);
    }
  };

  const updateSettings = async (newSettings: Partial<storage.AppSettings>) => {
    try {
      const updated = { ...settings, ...newSettings };
      await storage.saveSettings(updated);
      setSettings(updated);
    } catch (err) {
      // Storage already filed the failure; keep the old settings.
      console.error("Error saving settings:", err);
    }
  };

  const clearPlaylist = async () => {
    try {
      if (activePlaylistId) {
        await storage.deletePlaylist(activePlaylistId);
        const updatedPlaylists = await storage.getPlaylistList();
        setPlaylists(updatedPlaylists);

        if (updatedPlaylists.length > 0) {
          await switchPlaylist(updatedPlaylists[0].id);
        } else {
          setPlaylist(null);
          setActivePlaylistId(null);
        }
      }
    } catch (err) {
      // Storage already filed the failure.
      console.error("Error clearing playlist:", err);
    }
  };

  const clearAllData = async () => {
    try {
      await storage.clearAllData();
    } catch (err) {
      // Storage already filed the failure; still reset the UI state
      // below so the user is not left looking at stale data.
      console.error("Error clearing all data:", err);
    }
    setPlaylist(null);
    setPlaylists([]);
    setActivePlaylistId(null);
    setFavorites([]);
    setFavoriteCategories([]);
    setRecentChannels([]);
    // Clear the Android TV launcher home row so stale tiles don't linger
    syncFavourites([]);
    setSettings({ ...storage.DEFAULT_SETTINGS });
  };

  const refreshPlaylist = async () => {
    const currentPlaylistInfo = playlists.find(
      (p) => p.id === activePlaylistId,
    );
    if (!currentPlaylistInfo?.url) return;

    try {
      setIsLoadingPlaylist(true);
      setError(null);
      const newPlaylist = await fetchAndParsePlaylist(
        currentPlaylistInfo.url,
        currentPlaylistInfo.name,
      );
      // Preserve the existing playlist ID so it overwrites in-place.
      newPlaylist.id = currentPlaylistInfo.id;
      await storage.savePlaylist(newPlaylist, "m3u");
      setPlaylist(newPlaylist);
      if (newPlaylist.channels.length === 0) {
        reportEmptyPlaylist("refresh");
      }
      const updatedPlaylists = await storage.getPlaylistList();
      setPlaylists(updatedPlaylists);
    } catch (err: any) {
      reportPlaylistLoadError(err, "refresh");
      setError(err.message || "Failed to refresh playlist");
    } finally {
      setIsLoadingPlaylist(false);
    }
  };

  const getChannelById = useCallback(
    (id: string): Channel | undefined => {
      return channelIndexMap.get(id);
    },
    [channelIndexMap],
  );

  const getChannelsByCategory = useCallback(
    (category: string): Channel[] => {
      if (!playlist) return [];
      if (category === "All") return playlist.channels;
      return categoryIndexMap.get(category) || [];
    },
    [playlist, categoryIndexMap],
  );

  const getFavoriteChannels = useCallback((): Channel[] => {
    if (!playlist) return [];
    return playlist.channels.filter((ch) => favoriteSet.has(ch.id));
  }, [playlist, favoriteSet]);

  const getFavoriteCategoryChannels = useCallback((): Channel[] => {
    if (!playlist) return [];
    return playlist.channels.filter((ch) => favoriteCategorySet.has(ch.group));
  }, [playlist, favoriteCategorySet]);

  const searchChannels = useCallback(
    (query: string): Channel[] => {
      try {
        if (!playlist || !query.trim()) return [];
        const lowerQuery = query.toLowerCase().trim();
        return channelSearchIndex
          .filter(
            ({ name, group }) =>
              name.includes(lowerQuery) || group.includes(lowerQuery),
          )
          .map(({ channel }) => channel);
      } catch (err) {
        reportFeatureError("search", "query", err);
        return [];
      }
    },
    [playlist, channelSearchIndex],
  );

  return (
    <PlaylistContext.Provider
      value={{
        playlist,
        playlists,
        activePlaylistId,
        favorites,
        favoriteCategories,
        recentChannels,
        settings,
        isLoading,
        isLoadingPlaylist,
        cancelLoading: () => setIsLoadingPlaylist(false),
        error,
        loadPlaylistFromUrl,
        loadPlaylistFromFile,
        updatePlaylistInfo,
        switchPlaylist,
        deletePlaylist: deletePlaylistFn,
        toggleFavorite,
        toggleFavoriteCategory,
        addToRecent,
        updateSettings,
        clearPlaylist,
        clearAllData,
        refreshPlaylist,
        getChannelById,
        getChannelsByCategory,
        getFavoriteChannels,
        getFavoriteCategoryChannels,
        searchChannels,
        isCategoryFavorite,
      }}
    >
      {children}
    </PlaylistContext.Provider>
  );
}

export function usePlaylist() {
  const context = useContext(PlaylistContext);
  if (context === undefined) {
    throw new Error("usePlaylist must be used within a PlaylistProvider");
  }
  return context;
}
