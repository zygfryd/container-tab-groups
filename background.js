/*
 * Container Tab Groups
 * --------------------
 * Groups tabs by their Multi-Account Container (cookieStoreId), so each
 * container behaves like a "profile" with its own tab group, color, and label.
 *
 * Strategy:
 *   - On startup / install / toolbar click: scan all windows, bucket tabs
 *     by cookieStoreId, and call browser.tabs.group() per bucket.
 *   - On tab created or updated (cookieStoreId change): move the tab into
 *     the group that matches its container.
 *   - Group <-> container association is persisted in storage.local so we
 *     don't fragment groups when the background script restarts.
 */

"use strict";

// ---------------------------------------------------------------------------
// Logger
// ---------------------------------------------------------------------------

const LOG_PREFIX = "[container-tab-groups]";
const log = {
  info: (...args) => console.log(LOG_PREFIX, ...args),
  warn: (...args) => console.warn(LOG_PREFIX, ...args),
  error: (...args) => console.error(LOG_PREFIX, ...args),
};

const DEFAULT_COOKIE_STORE_ID = "firefox-default";
const PRIVATE_COOKIE_STORE_ID = "firefox-private";
const STORAGE_KEY = "containerGroupMap"; // { [windowId::cookieStoreId]: groupId }
const SETTINGS_KEY = "settings";
const NEW_TAB_DEBOUNCE_MS = 250;
const AUDIBLE_REFRESH_DEBOUNCE_MS = 200;
const TAB_GROUP_ID_NONE = -1;
const AUDIBLE_INDICATOR = " ♪"; // " ♪"

const DEFAULT_SETTINGS = {
  autoCollapseInactiveGroups: true,
  audibleIndicator: true,
};

// ---------------------------------------------------------------------------
// Mutex (serialized async queue)
// ---------------------------------------------------------------------------
//
// All public entry points push their work onto a single chain so that
// concurrent events (onCreated + onAttached + manual regroup) can't race
// each other and create duplicate groups or leave tabs orphaned.

let opChain = Promise.resolve();

function withLock(label, fn) {
  const next = opChain.then(async () => {
    try {
      return await fn();
    } catch (e) {
      log.error(`${label} failed:`, e);
      throw e;
    }
  });
  // Swallow errors on the chain so one failure doesn't poison the queue.
  opChain = next.catch(() => {});
  return next;
}

// Map Firefox container colors -> tabGroups API colors.
// tabGroups colors: "grey", "blue", "red", "yellow", "green", "pink", "purple", "cyan", "orange"
const CONTAINER_COLOR_MAP = {
  blue: "blue",
  turquoise: "cyan",
  green: "green",
  yellow: "yellow",
  orange: "orange",
  red: "red",
  pink: "pink",
  purple: "purple",
  toolbar: "grey",
};

// ---------------------------------------------------------------------------
// Storage helpers
// ---------------------------------------------------------------------------

async function loadGroupMap() {
  const data = await browser.storage.local.get(STORAGE_KEY);
  return data[STORAGE_KEY] || {};
}

async function saveGroupMap(map) {
  await browser.storage.local.set({ [STORAGE_KEY]: map });
}

function mapKey(windowId, cookieStoreId) {
  return `${windowId}::${cookieStoreId}`;
}

async function loadSettings() {
  const data = await browser.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(data[SETTINGS_KEY] || {}) };
}

// ---------------------------------------------------------------------------
// Container helpers
// ---------------------------------------------------------------------------

function isContainerCookieStoreId(cookieStoreId) {
  return (
    Boolean(cookieStoreId) &&
    cookieStoreId !== DEFAULT_COOKIE_STORE_ID &&
    cookieStoreId !== PRIVATE_COOKIE_STORE_ID
  );
}

async function getContainerIdentity(cookieStoreId) {
  if (!isContainerCookieStoreId(cookieStoreId)) {
    return null;
  }
  try {
    return await browser.contextualIdentities.get(cookieStoreId);
  } catch (e) {
    log.warn("container not found:", cookieStoreId, e);
    return null;
  }
}

function mapContainerColor(containerColor) {
  return CONTAINER_COLOR_MAP[containerColor] || "grey";
}

function stripAudibleIndicator(title) {
  if (typeof title !== "string") return "";
  return title.endsWith(AUDIBLE_INDICATOR) ? title.slice(0, -AUDIBLE_INDICATOR.length) : title;
}

function matchesContainerTitle(groupTitle, containerName) {
  return groupTitle === containerName || groupTitle === `${containerName}${AUDIBLE_INDICATOR}`;
}

function isTabGrouped(tab) {
  return typeof tab.groupId === "number" && tab.groupId !== TAB_GROUP_ID_NONE;
}

// ---------------------------------------------------------------------------
// Group resolution
// ---------------------------------------------------------------------------

/**
 * Resolves the default container tab-group ID for a given (window, container) pair.
 * Group IDs can change across browser sessions, and titles are not unique.
 * A group is only reused as a container's default group when:
 *   1. All its tabs belong to this container, AND
 *   2. Its title matches the container name (with optional " ♪"), so custom-named
 *      manual groups are never adopted or overwritten.
 */
async function resolveGroupId(windowId, identity, persistedMap) {
  const key = mapKey(windowId, identity.cookieStoreId);
  const tabs = await browser.tabs.query({ windowId });
  const belongsToContainer = (groupId) => {
    const members = tabs.filter((tab) => tab.groupId === groupId);
    return (
      members.length > 0 && members.every((tab) => tab.cookieStoreId === identity.cookieStoreId)
    );
  };

  const cached = persistedMap[key];
  if (cached != null) {
    try {
      const group = await browser.tabGroups.get(cached);
      if (
        group.windowId === windowId &&
        belongsToContainer(cached) &&
        matchesContainerTitle(group.title, identity.name)
      ) {
        return cached;
      }
    } catch {
      // The cached group no longer exists.
    }
    delete persistedMap[key];
  }

  // Recover default container group associations after a restart or cache reset.
  // Require both container ownership and a matching default title so manual
  // groups are never hijacked and same-named containers are never merged.
  const groups = await browser.tabGroups.query({ windowId });
  const match = groups.find(
    (group) => belongsToContainer(group.id) && matchesContainerTitle(group.title, identity.name)
  );
  if (match) {
    persistedMap[key] = match.id;
    return match.id;
  }
  return null;
}

async function isGroupAudible(groupId) {
  try {
    const tabs = await browser.tabs.query({ groupId });
    return tabs.some((t) => t.audible && !(t.mutedInfo && t.mutedInfo.muted));
  } catch {
    return false;
  }
}

async function applyGroupMetadata(groupId, identity) {
  let title = identity.name;
  const color = mapContainerColor(identity.color);
  try {
    const settings = await loadSettings();
    if (settings.audibleIndicator) {
      const audible = await isGroupAudible(groupId);
      if (audible) title += AUDIBLE_INDICATOR;
    }
  } catch {
    // Best effort - fall back to plain name.
  }

  try {
    const current = await browser.tabGroups.get(groupId);
    if (current.title === title && current.color === color) return;
  } catch {
    // Fall through and let update handle/warn if the group vanished.
  }

  try {
    await browser.tabGroups.update(groupId, { title, color });
  } catch (e) {
    log.warn("tabGroups.update failed:", e);
  }
}

/**
 * Adds the given ungrouped tabs to the appropriate default container group,
 * creating it if necessary. Tabs already in any group (manual or container)
 * are never moved out. Returns the groupId used (or null if skipped).
 */
async function placeTabsInContainerGroup(windowId, cookieStoreId, tabIds, persistedMap) {
  if (!tabIds || tabIds.length === 0) return null;

  const identity = await getContainerIdentity(cookieStoreId);
  if (!identity) return null; // Default container, private, or unknown - leave ungrouped.

  const requestedIds = new Set(tabIds);
  let groupId = await resolveGroupId(windowId, identity, persistedMap);

  // Re-query the target window immediately before grouping so tabs that moved
  // to another window, closed, were pinned, entered a manual group, or changed
  // container during earlier awaits are never moved or reparented.
  const currentWindowTabs = await browser.tabs.query({ windowId });
  const eligibleTabs = currentWindowTabs.filter(
    (tab) =>
      requestedIds.has(tab.id) &&
      !tab.pinned &&
      !isTabGrouped(tab) &&
      tab.cookieStoreId === cookieStoreId
  );
  if (eligibleTabs.length === 0) return null;

  if (groupId != null) {
    const members = currentWindowTabs.filter((tab) => tab.groupId === groupId);
    const stillValid =
      members.length > 0 && members.every((tab) => tab.cookieStoreId === cookieStoreId);
    if (!stillValid) {
      delete persistedMap[mapKey(windowId, cookieStoreId)];
      groupId = null;
    }
  }

  if (groupId == null) {
    // Create a new default group from these ungrouped tabs in their current window.
    groupId = await browser.tabs.group({
      tabIds: eligibleTabs.map((tab) => tab.id),
      createProperties: { windowId },
    });
    persistedMap[mapKey(windowId, cookieStoreId)] = groupId;
  } else {
    await browser.tabs.group({
      tabIds: eligibleTabs.map((tab) => tab.id),
      groupId,
    });
  }

  await applyGroupMetadata(groupId, identity);
  return groupId;
}

// ---------------------------------------------------------------------------
// Window-level grouping
// ---------------------------------------------------------------------------

async function groupTabsInWindow(windowId, persistedMap) {
  const tabs = await browser.tabs.query({ windowId });

  // Bucket only ungrouped, non-pinned container tabs. Tabs already inside any
  // group (manual or container) are left untouched so manual groups are never
  // emptied or deleted.
  const buckets = new Map();
  for (const tab of tabs) {
    if (tab.pinned) continue;
    if (isTabGrouped(tab)) continue;
    if (!isContainerCookieStoreId(tab.cookieStoreId)) continue;
    if (!buckets.has(tab.cookieStoreId)) buckets.set(tab.cookieStoreId, []);
    buckets.get(tab.cookieStoreId).push(tab.id);
  }

  for (const [cookieStoreId, tabIds] of buckets) {
    try {
      await placeTabsInContainerGroup(windowId, cookieStoreId, tabIds, persistedMap);
    } catch (e) {
      log.error("failed to group container", cookieStoreId, "in window", windowId, e);
    }
  }
}

async function syncWindowMapEntries(windowId, persistedMap) {
  let groups;
  let tabs;
  try {
    [groups, tabs] = await Promise.all([
      browser.tabGroups.query({ windowId }),
      browser.tabs.query({ windowId }),
    ]);
  } catch {
    return;
  }

  const groupById = new Map(groups.map((g) => [g.id, g]));
  const prefix = `${windowId}::`;
  for (const [key, gid] of Object.entries(persistedMap)) {
    if (!key.startsWith(prefix)) continue;
    const cookieStoreId = key.slice(prefix.length);
    const group = groupById.get(gid);
    const members = tabs.filter((tab) => tab.groupId === gid);
    const identity = await getContainerIdentity(cookieStoreId);
    const stillValid =
      group &&
      members.length > 0 &&
      members.every((tab) => tab.cookieStoreId === cookieStoreId) &&
      identity &&
      matchesContainerTitle(group.title, identity.name);
    if (!stillValid) {
      delete persistedMap[key];
    }
  }

  // Record restored default container groups in the cache (even when no
  // ungrouped tabs need placement) so later container renames find them.
  for (const group of groups) {
    const members = tabs.filter((tab) => tab.groupId === group.id);
    if (members.length === 0) continue;
    const { cookieStoreId } = members[0];
    if (!isContainerCookieStoreId(cookieStoreId)) continue;
    if (!members.every((tab) => tab.cookieStoreId === cookieStoreId)) continue;
    const key = mapKey(windowId, cookieStoreId);
    if (persistedMap[key] != null) continue;
    const identity = await getContainerIdentity(cookieStoreId);
    if (identity && matchesContainerTitle(group.title, identity.name)) {
      persistedMap[key] = group.id;
    }
  }
}

async function regroupAllWindowsImpl() {
  const persistedMap = await loadGroupMap();
  const windows = await browser.windows.getAll();
  const openWindowIds = new Set(windows.map((win) => String(win.id)));
  for (const key of Object.keys(persistedMap)) {
    const winId = key.split("::")[0];
    if (!openWindowIds.has(winId)) {
      delete persistedMap[key];
    }
  }
  for (const win of windows) {
    if (win.type !== "normal") continue;
    try {
      await syncWindowMapEntries(win.id, persistedMap);
      await groupTabsInWindow(win.id, persistedMap);
      await refreshAllWindowGroupsAudibleStateImpl(win.id);
      await reconcileAutoCollapseImpl(win.id);
    } catch (e) {
      log.error("failed in window", win.id, e);
    }
  }
  await saveGroupMap(persistedMap);
}

function regroupAllWindows() {
  return withLock("regroupAllWindows", regroupAllWindowsImpl);
}

// ---------------------------------------------------------------------------
// Live tab handling
// ---------------------------------------------------------------------------

async function handleSingleTabImpl(tabId) {
  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab || tab.pinned) return;
  if (isTabGrouped(tab)) return;
  if (!isContainerCookieStoreId(tab.cookieStoreId)) return;

  try {
    const win = await browser.windows.get(tab.windowId);
    if (!win || win.type !== "normal") return;
  } catch {
    return;
  }

  const persistedMap = await loadGroupMap();
  const groupId = await placeTabsInContainerGroup(
    tab.windowId,
    tab.cookieStoreId,
    [tab.id],
    persistedMap
  );
  await saveGroupMap(persistedMap);
  if (groupId != null) {
    await reconcileAutoCollapseImpl(tab.windowId);
  }
}

function handleSingleTab(tabId) {
  return withLock(`handleSingleTab(${tabId})`, () => handleSingleTabImpl(tabId));
}

// ---------------------------------------------------------------------------
// Auto-collapse inactive groups
// ---------------------------------------------------------------------------
//
// When a tab is activated, expand the group it belongs to (if any) and
// collapse every other group in the same window. The active tab's own
// group must stay expanded so the user can see siblings of the tab they
// just focused.

async function collapseInactiveGroupsImpl(windowId, keepExpandedGroupId) {
  let groups;
  try {
    groups = await browser.tabGroups.query({ windowId });
  } catch (e) {
    log.warn("tabGroups.query failed:", e);
    return;
  }
  for (const g of groups) {
    const shouldCollapse = g.id !== keepExpandedGroupId;
    if (g.collapsed === shouldCollapse) continue;
    try {
      await browser.tabGroups.update(g.id, { collapsed: shouldCollapse });
    } catch (e) {
      // Firefox rejects collapsing a group whose active tab is the focused
      // one - in our flow that group is the one we keep expanded, so this
      // shouldn't normally fire. Log and continue.
      log.warn("failed to set collapsed on group", g.id, e);
    }
  }
}

async function reconcileAutoCollapseImpl(windowId) {
  const settings = await loadSettings();
  if (!settings.autoCollapseInactiveGroups) return;

  let activeTabs;
  try {
    activeTabs = await browser.tabs.query({ windowId, active: true });
  } catch {
    return;
  }
  const activeTab = activeTabs && activeTabs[0];
  if (!activeTab) return;

  const activeGroupId =
    typeof activeTab.groupId === "number" && activeTab.groupId !== TAB_GROUP_ID_NONE
      ? activeTab.groupId
      : null;

  await collapseInactiveGroupsImpl(windowId, activeGroupId);
}

async function handleTabActivatedImpl(tabId, windowId) {
  const settings = await loadSettings();
  if (!settings.autoCollapseInactiveGroups) return;

  let tab;
  try {
    tab = await browser.tabs.get(tabId);
  } catch {
    return;
  }
  if (!tab) return;

  const activeGroupId =
    typeof tab.groupId === "number" && tab.groupId !== TAB_GROUP_ID_NONE ? tab.groupId : null;

  await collapseInactiveGroupsImpl(windowId, activeGroupId);
}

function handleTabActivated(tabId, windowId) {
  return withLock("tabs.onActivated", () => handleTabActivatedImpl(tabId, windowId));
}

// ---------------------------------------------------------------------------
// Audible indicator refresh
// ---------------------------------------------------------------------------
//
// When a tab in a group starts/stops playing audio, refresh that group's
// title so the " ♪" suffix appears or disappears accordingly. Debounced
// because audio state can flap rapidly during ad transitions, etc.

const audibleRefreshTimers = new Map();

function scheduleAudibleRefresh(groupId) {
  if (groupId == null || groupId === TAB_GROUP_ID_NONE) return;
  if (audibleRefreshTimers.has(groupId)) {
    clearTimeout(audibleRefreshTimers.get(groupId));
  }
  const timer = setTimeout(() => {
    audibleRefreshTimers.delete(groupId);
    withLock(`audible-refresh(${groupId})`, () => refreshGroupAudibleStateImpl(groupId)).catch(
      () => {}
    );
  }, AUDIBLE_REFRESH_DEBOUNCE_MS);
  audibleRefreshTimers.set(groupId, timer);
}

async function getGroupContainerCookieStoreId(groupId) {
  let tabs;
  try {
    tabs = await browser.tabs.query({ groupId });
  } catch {
    return null;
  }
  if (!tabs || tabs.length === 0) return null;
  const { cookieStoreId } = tabs[0];
  if (!isContainerCookieStoreId(cookieStoreId)) return null;
  if (!tabs.every((tab) => tab.cookieStoreId === cookieStoreId)) return null;
  return cookieStoreId;
}

async function refreshGroupAudibleStateImpl(groupId) {
  let group;
  try {
    group = await browser.tabGroups.get(groupId);
  } catch {
    return;
  }

  const cookieStoreId = await getGroupContainerCookieStoreId(groupId);
  if (cookieStoreId) {
    const identity = await getContainerIdentity(cookieStoreId);
    if (identity && matchesContainerTitle(group.title, identity.name)) {
      await applyGroupMetadata(groupId, identity);
      return;
    }
  }

  // Manual (custom-named, mixed, or uncontainerized) group: preserve its custom
  // title and color, only toggling the " ♪" suffix.
  let shouldHaveIndicator = false;
  try {
    const settings = await loadSettings();
    if (settings.audibleIndicator) {
      shouldHaveIndicator = await isGroupAudible(groupId);
    }
  } catch {
    shouldHaveIndicator = false;
  }

  const currentTitle = typeof group.title === "string" ? group.title : "";
  const baseTitle = stripAudibleIndicator(currentTitle);
  const nextTitle = shouldHaveIndicator ? `${baseTitle}${AUDIBLE_INDICATOR}` : baseTitle;
  if (nextTitle !== currentTitle) {
    try {
      await browser.tabGroups.update(groupId, { title: nextTitle });
    } catch (e) {
      log.warn("tabGroups.update failed:", e);
    }
  }
}

async function refreshAllWindowGroupsAudibleStateImpl(windowId) {
  let groups;
  try {
    groups = await browser.tabGroups.query({ windowId });
  } catch {
    return;
  }
  for (const group of groups) {
    await refreshGroupAudibleStateImpl(group.id);
  }
}

const windowAudibleRefreshTimers = new Map();

function scheduleWindowAudibleRefresh(windowId) {
  if (windowId == null) return;
  if (windowAudibleRefreshTimers.has(windowId)) {
    clearTimeout(windowAudibleRefreshTimers.get(windowId));
  }
  const timer = setTimeout(() => {
    windowAudibleRefreshTimers.delete(windowId);
    withLock(`window-audible-refresh(${windowId})`, () =>
      refreshWindowAudibleGroupsImpl(windowId)
    ).catch(() => {});
  }, AUDIBLE_REFRESH_DEBOUNCE_MS);
  windowAudibleRefreshTimers.set(windowId, timer);
}

async function refreshWindowAudibleGroupsImpl(windowId) {
  let groups;
  try {
    groups = await browser.tabGroups.query({ windowId });
  } catch {
    return;
  }
  for (const group of groups) {
    if (typeof group.title === "string" && group.title.endsWith(AUDIBLE_INDICATOR)) {
      await refreshGroupAudibleStateImpl(group.id);
    }
  }
}

// ---------------------------------------------------------------------------
// Toggle mute on the audible tab
// ---------------------------------------------------------------------------
//
// Why mute and not pause/play: HTMLMediaElement.play() called from an
// extension context is rejected by Firefox's autoplay policy because the
// user-gesture chain is not transferred to the target tab. Mute/unmute
// goes through the privileged `tabs` API and always succeeds, which keeps
// the addon's permissions surface minimal (no `scripting`, no host
// permissions).

const LAST_MUTED_TAB_KEY = "lastMutedTabId";

function isTabMuted(tab) {
  return Boolean(tab && tab.mutedInfo && tab.mutedInfo.muted);
}

function getMuteStateStorage() {
  return (browser.storage && browser.storage.session) || browser.storage.local;
}

async function loadLastMutedTabId() {
  try {
    const data = await getMuteStateStorage().get(LAST_MUTED_TAB_KEY);
    return typeof data[LAST_MUTED_TAB_KEY] === "number" ? data[LAST_MUTED_TAB_KEY] : null;
  } catch {
    return null;
  }
}

async function saveLastMutedTabId(tabId) {
  try {
    const store = getMuteStateStorage();
    if (tabId == null) {
      await store.remove(LAST_MUTED_TAB_KEY);
    } else {
      await store.set({ [LAST_MUTED_TAB_KEY]: tabId });
    }
  } catch {
    // Best effort.
  }
}

async function pickFocusedOrFirst(tabs) {
  if (tabs.length === 0) return null;
  try {
    const focused = await browser.windows.getLastFocused();
    return tabs.find((t) => t.windowId === focused.id) || tabs[0];
  } catch {
    return tabs[0];
  }
}

async function pickMuteTarget() {
  const audibleTabs = await browser.tabs.query({ audible: true });

  // 1. Always prefer an actively playing (unmuted) audible tab so the shortcut
  // silences noise rather than unmuting a previously muted tab.
  const unmutedAudible = audibleTabs.filter((t) => !isTabMuted(t));
  if (unmutedAudible.length > 0) {
    return pickFocusedOrFirst(unmutedAudible);
  }

  // 2. If nothing is currently producing audible sound, unmute the tab we most
  // recently muted (Firefox may clear `audible` once a tab is muted).
  const lastMutedTabId = await loadLastMutedTabId();
  if (lastMutedTabId != null) {
    try {
      const lastTab = await browser.tabs.get(lastMutedTabId);
      if (isTabMuted(lastTab)) {
        return lastTab;
      }
    } catch {
      // Tab no longer exists.
    }
    await saveLastMutedTabId(null);
  }

  // 3. Any muted tab that still reports audible (e.g. muted by the user).
  if (audibleTabs.length > 0) {
    return pickFocusedOrFirst(audibleTabs);
  }

  // 4. Any tab muted by this extension (e.g. via the toolbar popup).
  const mutedTabs = await browser.tabs.query({ muted: true });
  const extId = browser.runtime && browser.runtime.id;
  const extMuted = mutedTabs.filter(
    (t) =>
      t.mutedInfo &&
      t.mutedInfo.reason === "extension" &&
      (!extId || t.mutedInfo.extensionId === extId)
  );
  if (extMuted.length > 0) {
    return pickFocusedOrFirst(extMuted);
  }

  // 5. Fallback to the active tab in the focused window.
  const [active] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  return active || null;
}

async function toggleMuteOnAudibleTab() {
  const target = await pickMuteTarget();
  if (!target) return;
  const nextMuted = !isTabMuted(target);
  try {
    await browser.tabs.update(target.id, { muted: nextMuted });
    if (nextMuted) {
      await saveLastMutedTabId(target.id);
    } else {
      const lastId = await loadLastMutedTabId();
      if (lastId === target.id) {
        await saveLastMutedTabId(null);
      }
    }
  } catch (e) {
    log.warn("tabs.update muted failed:", e);
  }
}

// New tabs may not have their final cookieStoreId immediately, so debounce.
const pendingTabs = new Map();
function scheduleTabHandling(tabId) {
  if (pendingTabs.has(tabId)) {
    clearTimeout(pendingTabs.get(tabId));
  }
  const timer = setTimeout(() => {
    pendingTabs.delete(tabId);
    handleSingleTab(tabId).catch((e) => log.warn("handleSingleTab failed:", e));
  }, NEW_TAB_DEBOUNCE_MS);
  pendingTabs.set(tabId, timer);
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

browser.runtime.onInstalled.addListener(() => {
  regroupAllWindows().catch((e) => log.error("onInstalled regroup failed:", e));
});

browser.runtime.onStartup.addListener(() => {
  regroupAllWindows().catch((e) => log.error("onStartup regroup failed:", e));
});

// The toolbar action now opens popup.html, so onClicked never fires. The
// popup invokes regroupAllWindows via the runtime.onMessage channel below
// when the user clicks "Re-group all tabs by container".

browser.runtime.onMessage.addListener((message) => {
  if (message && message.type === "regroup-all") {
    return regroupAllWindows()
      .then(() => ({ ok: true }))
      .catch((e) => ({ ok: false, error: String(e) }));
  }
  if (message && message.type === "reset-cache") {
    return withLock("reset-cache", async () => {
      await browser.storage.local.remove(STORAGE_KEY);
    })
      .then(() => ({ ok: true }))
      .catch((e) => ({ ok: false, error: String(e) }));
  }
  return undefined;
});

browser.tabs.onCreated.addListener((tab) => {
  scheduleTabHandling(tab.id);
});

// In Firefox, when a tab is reopened in another container, the original tab
// is closed and a new tab is created with a different cookieStoreId, so
// onCreated covers most cases. We also watch for pinned/unpinned changes.
browser.tabs.onUpdated.addListener(
  (tabId, changeInfo, tab) => {
    if ("pinned" in changeInfo) {
      if (changeInfo.pinned && tab) {
        scheduleWindowAudibleRefresh(tab.windowId);
      } else {
        scheduleTabHandling(tabId);
      }
    }
  },
  { properties: ["pinned"] }
);

// Refresh the " ♪" suffix when a tab's audible / muted state flips.
browser.tabs.onUpdated.addListener(
  (_tabId, _changeInfo, tab) => {
    if (tab && typeof tab.groupId === "number" && tab.groupId !== TAB_GROUP_ID_NONE) {
      scheduleAudibleRefresh(tab.groupId);
    }
  },
  { properties: ["audible", "mutedInfo"] }
);

// Refresh the " ♪" suffix when a tab enters or leaves a group (e.g. ungrouped
// or dragged out of its group).
browser.tabs.onUpdated.addListener(
  (_tabId, _changeInfo, tab) => {
    if (!tab) return;
    if (typeof tab.groupId === "number" && tab.groupId !== TAB_GROUP_ID_NONE) {
      scheduleAudibleRefresh(tab.groupId);
    }
    scheduleWindowAudibleRefresh(tab.windowId);
  },
  { properties: ["groupId"] }
);

// Toggle mute on the audible tab via the configured keyboard shortcut.
browser.commands.onCommand.addListener((command) => {
  if (command === "toggle-mute") {
    toggleMuteOnAudibleTab().catch((e) => log.error("toggle-mute command failed:", e));
  }
});

// When a tab is closed, cancel pending placement and clear stale " ♪" titles
// in its window if that tab was the last audible one in its group.
if (browser.tabs.onRemoved) {
  browser.tabs.onRemoved.addListener((tabId, removeInfo) => {
    if (pendingTabs.has(tabId)) {
      clearTimeout(pendingTabs.get(tabId));
      pendingTabs.delete(tabId);
    }
    if (removeInfo && !removeInfo.isWindowClosing) {
      scheduleWindowAudibleRefresh(removeInfo.windowId);
    }
  });
}

// When a tab is dragged out of a window, refresh audible group indicators in
// the source window in case the detached tab was producing sound.
if (browser.tabs.onDetached) {
  browser.tabs.onDetached.addListener((_tabId, detachInfo) => {
    if (detachInfo) {
      scheduleWindowAudibleRefresh(detachInfo.oldWindowId);
    }
  });
}

// When a tab is dragged into another window, re-place it in that window's
// container group.
browser.tabs.onAttached.addListener((tabId) => {
  scheduleTabHandling(tabId);
});

// When the active tab changes, expand its container's group and collapse
// the rest (if the setting is enabled).
browser.tabs.onActivated.addListener(({ tabId, windowId }) => {
  handleTabActivated(tabId, windowId).catch(() => {});
});

const GROUP_SYNC_DEBOUNCE_MS = 400;
const groupSyncTimers = new Map();

function scheduleGroupMetadataSync(groupId) {
  if (groupId == null || groupId === TAB_GROUP_ID_NONE) return;
  if (groupSyncTimers.has(groupId)) {
    clearTimeout(groupSyncTimers.get(groupId));
  }
  const timer = setTimeout(() => {
    groupSyncTimers.delete(groupId);
    withLock(`group-sync(${groupId})`, () => refreshGroupAudibleStateImpl(groupId)).catch(() => {});
  }, GROUP_SYNC_DEBOUNCE_MS);
  groupSyncTimers.set(groupId, timer);
}

async function handleTabGroupUpdatedImpl(group) {
  if (!group || group.id == null) return;

  const persistedMap = await loadGroupMap();
  let mapChanged = false;
  let wasCachedForContainer = null;

  // 1. If this group is currently mapped as a container's default group, verify
  //    it still matches that container's name; otherwise detach it as a manual group.
  for (const [key, gid] of Object.entries(persistedMap)) {
    if (gid !== group.id) continue;
    const [winIdStr, cookieStoreId] = key.split("::");
    const identity = await getContainerIdentity(cookieStoreId);
    const currentContainer = await getGroupContainerCookieStoreId(group.id);
    const stillMatches =
      winIdStr === String(group.windowId) &&
      currentContainer === cookieStoreId &&
      identity &&
      matchesContainerTitle(group.title, identity.name);

    if (!stillMatches) {
      delete persistedMap[key];
      mapChanged = true;
      wasCachedForContainer = cookieStoreId;
    } else {
      wasCachedForContainer = cookieStoreId;
    }
  }

  // 2. If not currently mapped, check whether the user renamed it back to its
  //    container's name so it can regain its original default-group function.
  const alreadyMapped = Object.values(persistedMap).includes(group.id);
  let adopted = false;
  if (!alreadyMapped) {
    const cookieStoreId = await getGroupContainerCookieStoreId(group.id);
    if (cookieStoreId) {
      const identity = await getContainerIdentity(cookieStoreId);
      if (identity && matchesContainerTitle(group.title, identity.name)) {
        const key = mapKey(group.windowId, cookieStoreId);
        const existingId = persistedMap[key];
        let hasOtherValidDefault = false;
        if (existingId != null && existingId !== group.id) {
          try {
            const existingGroup = await browser.tabGroups.get(existingId);
            const existingContainer = await getGroupContainerCookieStoreId(existingId);
            hasOtherValidDefault =
              existingGroup.windowId === group.windowId &&
              existingContainer === cookieStoreId &&
              matchesContainerTitle(existingGroup.title, identity.name);
          } catch {
            hasOtherValidDefault = false;
          }
        }
        if (!hasOtherValidDefault) {
          persistedMap[key] = group.id;
          mapChanged = true;
          adopted = true;
        }
      }
    }
  }

  if (mapChanged) {
    await saveGroupMap(persistedMap);
  }

  // Sync color and audible " ♪" after typing settles (debounced so live
  // keystrokes in Firefox's tab-group rename UI are never interrupted).
  if (adopted || (mapChanged && wasCachedForContainer != null) || groupSyncTimers.has(group.id)) {
    scheduleGroupMetadataSync(group.id);
  }
}

async function handleTabGroupMovedImpl(group) {
  if (!group || group.id == null) return;
  const persistedMap = await loadGroupMap();
  let changed = false;
  let movedCookieStoreId = null;

  for (const [key, gid] of Object.entries(persistedMap)) {
    if (gid !== group.id) continue;
    const [winIdStr, cookieStoreId] = key.split("::");
    if (winIdStr !== String(group.windowId)) {
      delete persistedMap[key];
      changed = true;
      movedCookieStoreId = cookieStoreId;
    }
  }

  if (movedCookieStoreId) {
    const destKey = mapKey(group.windowId, movedCookieStoreId);
    if (persistedMap[destKey] == null) {
      const currentContainer = await getGroupContainerCookieStoreId(group.id);
      const identity = await getContainerIdentity(movedCookieStoreId);
      if (
        currentContainer === movedCookieStoreId &&
        identity &&
        matchesContainerTitle(group.title, identity.name)
      ) {
        persistedMap[destKey] = group.id;
        changed = true;
      }
    }
  }

  if (changed) {
    await saveGroupMap(persistedMap);
  }
}

if (browser.tabGroups && browser.tabGroups.onUpdated) {
  browser.tabGroups.onUpdated.addListener((group) => {
    withLock("tabGroups.onUpdated", () => handleTabGroupUpdatedImpl(group)).catch(() => {});
  });
}

if (browser.tabGroups && browser.tabGroups.onMoved) {
  browser.tabGroups.onMoved.addListener((group) => {
    withLock("tabGroups.onMoved", () => handleTabGroupMovedImpl(group)).catch(() => {});
  });
}

// If the user removes a tab group manually, drop its cached entries so the
// next pass recreates the group cleanly instead of pointing at a dead id.
if (browser.tabGroups && browser.tabGroups.onRemoved) {
  browser.tabGroups.onRemoved.addListener((group) => {
    if (groupSyncTimers.has(group.id)) {
      clearTimeout(groupSyncTimers.get(group.id));
      groupSyncTimers.delete(group.id);
    }
    withLock("tabGroups.onRemoved", async () => {
      const persistedMap = await loadGroupMap();
      let changed = false;
      for (const [key, gid] of Object.entries(persistedMap)) {
        if (gid === group.id) {
          delete persistedMap[key];
          changed = true;
        }
      }
      if (changed) await saveGroupMap(persistedMap);
    }).catch(() => {});
  });
}

// When a window is closed, drop its cached group entries.
if (browser.windows && browser.windows.onRemoved) {
  browser.windows.onRemoved.addListener((windowId) => {
    withLock("windows.onRemoved", async () => {
      const persistedMap = await loadGroupMap();
      const prefix = `${windowId}::`;
      let changed = false;
      for (const key of Object.keys(persistedMap)) {
        if (key.startsWith(prefix)) {
          delete persistedMap[key];
          changed = true;
        }
      }
      if (changed) await saveGroupMap(persistedMap);
    }).catch(() => {});
  });
}

// When containers are renamed/recolored, refresh metadata of the container's
// managed default group only (verified by actual tab ownership) so custom-named
// manual groups keep their own title and color.
async function handleContainerUpdatedImpl(contextualIdentity) {
  const persistedMap = await loadGroupMap();
  const windows = await browser.windows.getAll();
  let mapChanged = false;

  for (const win of windows) {
    if (win.type !== "normal") continue;
    let groups;
    let tabs;
    try {
      [groups, tabs] = await Promise.all([
        browser.tabGroups.query({ windowId: win.id }),
        browser.tabs.query({ windowId: win.id }),
      ]);
    } catch (e) {
      log.warn("failed to query window groups for container update:", win.id, e);
      continue;
    }

    const belongsToContainer = (groupId) => {
      const members = tabs.filter((tab) => tab.groupId === groupId);
      return (
        members.length > 0 &&
        members.every((tab) => tab.cookieStoreId === contextualIdentity.cookieStoreId)
      );
    };

    const key = mapKey(win.id, contextualIdentity.cookieStoreId);
    let targetGroup = null;
    const cached = persistedMap[key];
    if (cached != null) {
      const candidate = groups.find((g) => g.id === cached);
      if (candidate && belongsToContainer(candidate.id)) {
        targetGroup = candidate;
      } else {
        delete persistedMap[key];
        mapChanged = true;
      }
    }

    // If not cached (e.g. after cache reset on a color-only change), only adopt
    // a group whose title already matches this container's name.
    if (!targetGroup) {
      targetGroup = groups.find(
        (g) => belongsToContainer(g.id) && matchesContainerTitle(g.title, contextualIdentity.name)
      );
      if (targetGroup) {
        persistedMap[key] = targetGroup.id;
        mapChanged = true;
      }
    }

    if (targetGroup) {
      await applyGroupMetadata(targetGroup.id, contextualIdentity);
    }
  }

  if (mapChanged) {
    await saveGroupMap(persistedMap);
  }
}

browser.contextualIdentities.onUpdated.addListener(({ contextualIdentity }) => {
  withLock("contextualIdentities.onUpdated", () =>
    handleContainerUpdatedImpl(contextualIdentity)
  ).catch(() => {});
});

// When a container is removed, drop its cached group entries under the lock.
browser.contextualIdentities.onRemoved.addListener(({ contextualIdentity }) => {
  withLock("contextualIdentities.onRemoved", async () => {
    const persistedMap = await loadGroupMap();
    let changed = false;
    for (const key of Object.keys(persistedMap)) {
      if (key.endsWith(`::${contextualIdentity.cookieStoreId}`)) {
        delete persistedMap[key];
        changed = true;
      }
    }
    if (changed) await saveGroupMap(persistedMap);
  }).catch(() => {});
});
