"use strict";

/* ==========================================
   PLAYON IPTV PLAYER
   SMART AUTO FALLBACK EDITION
========================================== */


/* ==========================================
   DEFAULT SERVER SETTINGS
========================================== */

const DEFAULT_SERVERS = [
    {
        name: "Server 1 - Main",
        url: "https://raw.githubusercontent.com/Avijeet72/my-playlist/refs/heads/main/20-11-26.m3u"
    },
       {
        name: "Server 2-Bypass",
        url: "https://raw.githubusercontent.com/Avijeet72/my-playlist/refs/heads/main/Tvchit.m3u"
    },
    {
        name: "Server 3 - BDIX IPTV",
        url: "https://raw.githubusercontent.com/saeidrahmanbd/BDIX-IPTV/main/IPTV-Playlist.m3u"
    },
    {
        name: "Server 4 - BD IPTV",
        url: "https://raw.githubusercontent.com/abusaeeidx/Mrgify-BDIX-IPTV/main/playlist.m3u"
    },
    {
        name: "Server 5 - FreeHunter",
        url: "https://raw.githubusercontent.com/ahan443/FreeHunter/6818129ff8cae015282f65acbf25dce1b927d673/uyycbr.m3u"
    },
    {
        name: "Server 6 - SHIPTV",
        url: "https://raw.githubusercontent.com/shiptv75/SHIPTV/c7d7b3488ce6dc137d5a4d5f246fd4562cd4af2a/playlist.m3u"
    }
];

const PROXY_URL =
    "https://gentle-dawn-5afd.avijeetroy072.workers.dev/";

const STORAGE_KEY = "playon_servers_v1";
const FILE_DB_NAME = "playon_local_playlists";
const FILE_DB_VERSION = 2;
const FILE_STORE_NAME = "playlists";
const PLAYLIST_CACHE_STORE = "playlist_cache";

const OLD_IPTV_ORG_URL =
    "https://iptv-org.github.io/iptv/index.m3u";

const NAVIGATION_HIDE_DELAY = 3000;

const STREAM_START_TIMEOUT = 8000;
const NETWORK_RETRY_DELAY = 500;
const MAX_NETWORK_RETRIES = 1;

const $ = id => document.getElementById(id);

const video = $("video");
const videoContainer = $("video-container");
const playerShell = $("player-shell");
const channelsBox = $("channels");
const searchInput = $("channel-search");
const channelName = $("channel-name");
const channelCount = $("channel-count");
const searchStatus = $("search-status");
const clearSearchButton = $("clear-search");

let hls = null;
let servers = [];
let channelList = [];
let activeServerId = null;
let currentChannelIndex = -1;
let navigationChannelIndex = -1;
let currentVideoMode = "stretch";
let navigationTimer = null;

let playbackSession = 0;
let fallbackQueue = [];
let startupTimer = null;
let networkRetryCount = 0;
let mediaRecoveryUsed = false;
let currentAttemptIndex = -1;

// Experimental live-delay mode. If repeated buffer stalls occur,
// the current playback session automatically returns to the safer target.
let lowDelayFallbackForSession = false;
let lowDelayStallCount = 0;
let lowDelayStallWindowStart = 0;

const makeId = () =>
    window.crypto?.randomUUID?.() ||
    "server-" + Date.now() + "-" +
    Math.random().toString(36).slice(2);


/* ==========================================
   INDEXED DB
========================================== */

function openPlaylistDB() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(
            FILE_DB_NAME,
            FILE_DB_VERSION
        );

        request.onupgradeneeded = () => {
            const db = request.result;

            if (!db.objectStoreNames.contains(FILE_STORE_NAME)) {
                db.createObjectStore(FILE_STORE_NAME, {
                    keyPath: "id"
                });
            }

            // Keep remote playlist snapshots separately from uploaded files.
            if (!db.objectStoreNames.contains(PLAYLIST_CACHE_STORE)) {
                db.createObjectStore(PLAYLIST_CACHE_STORE, {
                    keyPath: "id"
                });
            }
        };

        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

async function saveLocalPlaylist(id, name, content) {
    const db = await openPlaylistDB();

    return new Promise((resolve, reject) => {
        const tx = db.transaction(FILE_STORE_NAME, "readwrite");

        tx.objectStore(FILE_STORE_NAME).put({
            id,
            name,
            content
        });

        tx.oncomplete = () => {
            db.close();
            resolve();
        };

        tx.onerror = () => {
            db.close();
            reject(tx.error);
        };
    });
}

async function getLocalPlaylist(id) {
    const db = await openPlaylistDB();

    return new Promise((resolve, reject) => {
        const request = db
            .transaction(FILE_STORE_NAME, "readonly")
            .objectStore(FILE_STORE_NAME)
            .get(id);

        request.onsuccess = () => {
            db.close();
            resolve(request.result || null);
        };

        request.onerror = () => {
            db.close();
            reject(request.error);
        };
    });
}

async function deleteLocalPlaylist(id) {
    const db = await openPlaylistDB();

    return new Promise((resolve, reject) => {
        const tx = db.transaction(FILE_STORE_NAME, "readwrite");

        tx.objectStore(FILE_STORE_NAME).delete(id);

        tx.oncomplete = () => {
            db.close();
            resolve();
        };

        tx.onerror = () => {
            db.close();
            reject(tx.error);
        };
    });
}

/* ==========================================
   REMOTE PLAYLIST CACHE
========================================== */

async function savePlaylistCache(serverId, content, playlistURL) {
    if (!serverId || typeof content !== "string" ||
        !content.includes("#EXTM3U")) return;

    let db;
    try {
        db = await openPlaylistDB();

        await new Promise((resolve, reject) => {
            const tx = db.transaction(PLAYLIST_CACHE_STORE, "readwrite");
            tx.objectStore(PLAYLIST_CACHE_STORE).put({
                id: serverId,
                content,
                playlistURL,
                updatedAt: Date.now()
            });
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } catch (error) {
        // Cache is an optimization. A quota/private-mode error must not
        // prevent normal live playback.
        console.warn("PlayON: Playlist cache could not be saved:", error);
    } finally {
        db?.close();
    }
}

async function getPlaylistCache(serverId) {
    let db;
    try {
        db = await openPlaylistDB();

        return await new Promise((resolve, reject) => {
            const request = db
                .transaction(PLAYLIST_CACHE_STORE, "readonly")
                .objectStore(PLAYLIST_CACHE_STORE)
                .get(serverId);

            request.onsuccess = () => resolve(request.result || null);
            request.onerror = () => reject(request.error);
        });
    } catch (error) {
        console.warn("PlayON: Playlist cache unavailable:", error);
        return null;
    } finally {
        db?.close();
    }
}


/* ==========================================
   SERVER STORAGE
========================================== */

function ensureDefaultServers(saved) {
    const result = Array.isArray(saved) ? saved : [];

    const customServers = result.filter(s =>
        s &&
        typeof s.url === "string" &&
        s.url !== OLD_IPTV_ORG_URL &&
        !DEFAULT_SERVERS.some(item =>
            item.name === s.name
        )
    ).map(s => ({
        id: s.id || makeId(),
        name: s.name || "My Server",
        url: s.url,
        type: s.type === "file" ? "file" : "url"
    }));

    const defaults = DEFAULT_SERVERS.map((item, index) => {
        const existing = result.find(s =>
            s &&
            (
                s.name === item.name ||
                s.id === "playon-default-" + (index + 1)
            )
        );

        return {
            id: existing?.id || "playon-default-" + (index + 1),
            name: item.name,
            url: item.url,
            type: "url"
        };
    });

    return [...defaults, ...customServers];
}

function saveServers() {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(servers));
}

function loadSavedServers() {
    try {
        servers = ensureDefaultServers(
            JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]")
        );
    } catch {
        servers = ensureDefaultServers([]);
    }

    saveServers();
    activeServerId = servers[0]?.id || null;
}

function isDefaultServer(server) {
    return DEFAULT_SERVERS.some(s =>
        s.name === server.name
    );
}

function getActiveServer() {
    return servers.find(s => s.id === activeServerId) || null;
}

function getActiveChannels() {
    return channelList
        .map((channel, index) => ({ ...channel, index }))
        .filter(channel => channel.serverId === activeServerId);
}

function getPlayingChannel() {
    return currentChannelIndex >= 0
        ? channelList[currentChannelIndex]
        : null;
}


/* ==========================================
   SERVER MANAGER
========================================== */

function createServerManager() {
    const panel = $("playlist-panel");
    if (!panel) return;

    const manager = document.createElement("div");
    manager.id = "playon-server-manager";

    manager.innerHTML = `
        <h3 class="server-heading">Playlist Servers</h3>

        <form id="server-add-form">
            <input id="server-name-input"
                type="text" placeholder="Server name" required>

            <input id="server-url-input"
                type="url" placeholder="Paste M3U playlist URL" required>

            <button type="submit" class="load-btn">+ Add Server</button>
        </form>

        <div class="local-playlist-box">
            <h4>Upload Local Playlist</h4>

            <input id="local-playlist-name"
                type="text" placeholder="Playlist name (optional)">

            <label for="local-playlist-input" class="local-upload-label">
                ＋ Choose M3U / M3U8 File
            </label>

            <input id="local-playlist-input" type="file"
                accept=".m3u,.m3u8" hidden>

            <p id="local-upload-status">
                Select a playlist file from your computer.
            </p>
        </div>

        <button type="button" id="load-all-servers">
            Load All Servers
        </button>

        <div id="server-list"></div>

        <p class="server-hint">
            Five default servers included. Add unlimited playlists.
        </p>
    `;

    panel.appendChild(manager);

    $("server-add-form").addEventListener("submit", event => {
        event.preventDefault();

        const name = $("server-name-input").value.trim();
        const url = $("server-url-input").value.trim();

        try {
            const parsed = new URL(url);

            if (!["http:", "https:"].includes(parsed.protocol)) {
                throw new Error();
            }

            if (servers.some(s => s.url === parsed.href)) {
                alert("This playlist is already added.");
                return;
            }

            const server = {
                id: makeId(),
                name,
                url: parsed.href,
                type: "url"
            };

            servers.push(server);
            saveServers();

            $("server-name-input").value = "";
            $("server-url-input").value = "";

            renderServerList();
            renderServerTabs();
            loadOneServer(server, true);

        } catch {
            alert("Enter a valid HTTP/HTTPS playlist URL.");
        }
    });

    $("local-playlist-input").addEventListener(
        "change",
        handleLocalPlaylistUpload
    );

    $("load-all-servers").addEventListener("click", loadAllServers);

    renderServerList();
}


/* ==========================================
   LOCAL PLAYLIST UPLOAD
========================================== */

async function handleLocalPlaylistUpload(event) {
    const file = event.target.files?.[0];
    if (!file) return;

    const status = $("local-upload-status");

    try {
        if (!/\.(m3u|m3u8)$/i.test(file.name)) {
            throw new Error("Select an M3U or M3U8 file.");
        }

        status.textContent = "Reading playlist...";

        const content = await file.text();

        if (!content.includes("#EXTM3U")) {
            throw new Error("Invalid M3U playlist.");
        }

        const name = $("local-playlist-name").value.trim() ||
            file.name.replace(/\.(m3u|m3u8)$/i, "");

        const server = {
            id: makeId(),
            name,
            url: "local-file://" + makeId(),
            type: "file"
        };

        await saveLocalPlaylist(server.id, file.name, content);

        servers.push(server);
        saveServers();

        $("local-playlist-name").value = "";

        renderServerList();
        renderServerTabs();

        await loadOneServer(server, true);

        status.textContent = "Playlist uploaded successfully.";

    } catch (error) {
        status.textContent = error.message;
        alert("Upload failed: " + error.message);

    } finally {
        event.target.value = "";
    }
}


/* ==========================================
   SERVER LIST
========================================== */

function renderServerList() {
    const list = $("server-list");
    if (!list) return;

    list.innerHTML = "";

    servers.forEach((server, index) => {
        const item = document.createElement("div");
        item.className = "server-item";
        item.dataset.serverId = server.id;

        const info = document.createElement("div");
        info.className = "server-info";

        const name = document.createElement("strong");
        name.textContent = server.name;

        const type = document.createElement("small");
        type.textContent = server.type === "file"
            ? "Local Playlist"
            : `Server ${index + 1}`;

        info.append(name, type);

        const actions = document.createElement("div");
        actions.className = "server-buttons";

        const load = document.createElement("button");
        load.textContent = "Load";
        load.type = "button";
        load.addEventListener("click", () => loadOneServer(server, true));

        actions.appendChild(load);

        if (!isDefaultServer(server)) {
            const remove = document.createElement("button");
            remove.textContent = "×";
            remove.type = "button";
            remove.className = "server-remove";
            remove.addEventListener("click", () => removeServer(server));
            actions.appendChild(remove);
        }

        item.append(info, actions);
        list.appendChild(item);
    });
}

async function removeServer(server) {
    if (isDefaultServer(server)) {
        alert("Default servers cannot be removed.");
        return;
    }

    if (!confirm(`Remove ${server.name}?`)) return;

    const playing = getPlayingChannel();

    if (playing?.serverId === server.id) {
        stopPlayer();
        currentChannelIndex = -1;
    }

    servers = servers.filter(s => s.id !== server.id);
    channelList = channelList.filter(c => c.serverId !== server.id);

    if (server.type === "file") {
        try {
            await deleteLocalPlaylist(server.id);
        } catch (error) {
            console.error(error);
        }
    }

    if (playing && playing.serverId !== server.id) {
        currentChannelIndex = channelList.findIndex(
            c => c.serverId === playing.serverId && c.url === playing.url
        );
    }

    if (activeServerId === server.id) {
        activeServerId = servers[0]?.id || null;
    }

    saveServers();
    renderServerList();
    renderServerTabs();
    renderChannels();
    updateChannelCount();
}


/* ==========================================
   SERVER TABS
========================================== */

function createServerTabs() {
    const tabs = document.createElement("div");
    tabs.id = "playon-server-tabs";
    tabs.className = "playon-server-tabs";

    channelsBox.parentNode.insertBefore(tabs, channelsBox);
}

function renderServerTabs() {
    const tabs = $("playon-server-tabs");
    if (!tabs) return;

    tabs.innerHTML = "";

    servers.forEach(server => {
        const count = channelList.filter(
            c => c.serverId === server.id
        ).length;

        const button = document.createElement("button");
        button.type = "button";
        button.className = "playon-server-tab";

        if (server.id === activeServerId) {
            button.classList.add("active");
        }

        button.textContent = server.name;

        const badge = document.createElement("small");
        badge.textContent = count;
        button.appendChild(badge);

        button.addEventListener("click", () => {
            const playing = getPlayingChannel();

            cancelFallback();

            if (playing && playing.serverId !== server.id) {
                stopPlayer();
                currentChannelIndex = -1;
            }

            activeServerId = server.id;

            searchInput.value = "";
            updateClearButton();

            renderServerTabs();
            renderChannels();
            updateChannelCount();
        });

        tabs.appendChild(button);
    });
}


/* ==========================================
   M3U PARSER
========================================== */

function parseM3U(data, playlistUrl, server) {
    const parsed = [];
    const lines = data.split(/\r?\n/);

    let name = "Unknown Channel";
    let logo = "";

    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;

        if (line.startsWith("#EXTINF:")) {
            const comma = line.lastIndexOf(",");

            name = comma >= 0
                ? line.slice(comma + 1).trim()
                : "Unknown Channel";

            const match = line.match(/tvg-logo="([^"]*)"/i);
            logo = match ? match[1] : "";
            continue;
        }

        if (line.startsWith("#")) continue;

        try {
            if (server.type === "file" && !/^https?:\/\//i.test(line)) {
                console.warn("Skipping relative stream:", line);
                name = "Unknown Channel";
                logo = "";
                continue;
            }

            const url = new URL(line, playlistUrl);

            if (!["http:", "https:"].includes(url.protocol)) continue;

            parsed.push({
                id: makeId(),
                name,
                url: url.href,
                logo,
                server: server.name,
                serverId: server.id
            });

        } catch (error) {
            console.warn("Invalid stream:", line);
        }

        name = "Unknown Channel";
        logo = "";
    }

    return parsed;
}


/* ==========================================
   SMART NEXT-CHANNEL CONNECTION WARMUP
========================================== */

const PRECONNECT_LINK_ATTRIBUTE = "data-playon-preconnect";

function warmNextChannelConnection(currentIndex) {
    if (!Array.isArray(channelList) || !channelList.length) return;

    const active = getActiveChannels();
    if (!active.length) return;

    const position = active.findIndex(item => item.index === currentIndex);
    const nextItem = position >= 0 ? active[position + 1] : null;
    const nextChannel = nextItem?.index !== undefined
        ? channelList[nextItem.index]
        : null;

    if (!nextChannel?.url) return;

    let origin;
    try {
        const parsed = new URL(nextChannel.url, window.location.href);
        if (!["http:", "https:"].includes(parsed.protocol)) return;
        origin = parsed.origin;
    } catch {
        return;
    }

    // Keep only a tiny number of hints. This opens no media request and
    // does not fetch the next channel's manifest or video segments.
    const existing = [...document.head.querySelectorAll(
        `link[${PRECONNECT_LINK_ATTRIBUTE}]`
    )];

    if (existing.some(link => link.href === origin + "/")) return;

    existing.forEach(link => link.remove());

    const link = document.createElement("link");
    link.rel = "preconnect";
    link.href = origin;
    link.crossOrigin = "anonymous";
    link.setAttribute(PRECONNECT_LINK_ATTRIBUTE, "true");
    document.head.appendChild(link);
}


/* ==========================================
   LOAD SERVER
========================================== */

function isSkyM3U(server) {
    return server.type !== "file" &&
        server.url.includes("go.skym3u.dev");
}

function getProxyURL(url) {
    return PROXY_URL + "?url=" + encodeURIComponent(url);
}

async function loadOneServer(server, activate = false, silent = false) {
    const row = [...document.querySelectorAll(".server-item")]
        .find(item => item.dataset.serverId === server.id);

    const playing = getPlayingChannel();

    try {
        row?.classList.add("server-loading");

        let data;
        let playlistURL = server.url;

        if (server.type === "file") {
            const saved = await getLocalPlaylist(server.id);

            if (!saved) {
                throw new Error("Local playlist not found. Upload again.");
            }

            data = saved.content;
            playlistURL = "https://playon.invalid/";

        } else {
            playlistURL = isSkyM3U(server)
                ? getProxyURL(server.url)
                : server.url;

            const response = await fetch(playlistURL, {
                cache: "no-store"
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            data = await response.text();
        }

        if (!data.includes("#EXTM3U")) {
            throw new Error("Invalid M3U playlist.");
        }

        // Store a fresh remote snapshot for the next visit.
        if (server.type !== "file") {
            void savePlaylistCache(server.id, data, playlistURL);
        }

        const parsed = parseM3U(data, playlistURL, server);

        channelList = channelList.filter(c => c.serverId !== server.id);
        channelList.push(...parsed);

        // A background playlist must never stop a channel playing from
        // another server. Re-index only when refreshing that same server.
        if (playing && playing.serverId === server.id) {
            currentChannelIndex = channelList.findIndex(
                c => c.serverId === playing.serverId && c.url === playing.url
            );

            if (currentChannelIndex === -1) stopPlayer();
        }

        if (activate) {
            if (playing && playing.serverId !== server.id) {
                stopPlayer();
                currentChannelIndex = -1;
            }

            activeServerId = server.id;
            searchInput.value = "";
            updateClearButton();
        }

        renderServerTabs();
        renderChannels();
        updateChannelCount();

        console.info(`${server.name}: ${parsed.length} channels loaded`);

        if (!parsed.length && !silent) {
            alert(`${server.name}: No playable stream URLs found.`);
        }

    } catch (error) {
        console.error(error);
        if (!silent) {
            alert(`Unable to load ${server.name}:\n${error.message}`);
        }

    } finally {
        row?.classList.remove("server-loading");
    }
}


async function loadAllServers() {
    const button = $("load-all-servers");

    if (button) {
        button.disabled = true;
        button.textContent = "Loading main playlist...";
    }

    const selectedId = activeServerId;
    const primary = servers.find(server => server.id === selectedId) || servers[0];

    try {
        // INSTANT START: use the last saved playlist snapshot immediately.
        // The network refresh below still runs on every visit.
        if (primary && primary.type !== "file") {
            const cached = await getPlaylistCache(primary.id);

            if (cached?.content?.includes("#EXTM3U")) {
                const cachedBase = cached.playlistURL || primary.url;
                const cachedChannels = parseM3U(cached.content, cachedBase, primary);

                if (cachedChannels.length) {
                    channelList = channelList.filter(c => c.serverId !== primary.id);
                    channelList.push(...cachedChannels);
                    activeServerId = primary.id;

                    renderServerList();
                    renderServerTabs();
                    renderChannels();
                    updateChannelCount();

                    const cachedFirst = getActiveChannels()[0];
                    if (currentChannelIndex === -1 && cachedFirst) {
                        video.muted = true;
                        video.autoplay = true;
                        video.playsInline = true;
                        playChannel(cachedFirst.index);
                    }

                    console.info(
                        `PlayON: Instant startup from cached playlist (${cachedChannels.length} channels).`
                    );
                }
            }
        }

        // Refresh the primary playlist in the background/foreground path.
        // A cached stream already playing is not restarted unnecessarily.
        if (primary) {
            await loadOneServer(primary, false, false);
        }

        activeServerId = primary?.id || null;
        renderServerList();
        renderServerTabs();
        renderChannels();
        updateChannelCount();

        if (currentChannelIndex === -1) {
            let firstChannel = getActiveChannels()[0];

            if (!firstChannel) {
                const available = servers.find(server =>
                    channelList.some(channel => channel.serverId === server.id)
                );
                if (available) {
                    activeServerId = available.id;
                    firstChannel = getActiveChannels()[0];
                }
            }

            if (firstChannel) {
                video.muted = true;
                video.autoplay = true;
                video.playsInline = true;
                playChannel(firstChannel.index);
            }
        }

        // Secondary playlists load two at a time in the background.
        // They do not block the primary playlist's first playback.
        const secondary = servers.filter(server => server.id !== primary?.id);
        for (let i = 0; i < secondary.length; i += 2) {
            if (button) button.textContent = `Loading playlists ${i + 1}-${Math.min(i + 2, secondary.length)}...`;
            await Promise.allSettled(
                secondary.slice(i, i + 2).map(server =>
                    loadOneServer(server, false, true)
                )
            );
        }

        // If the selected playlist was empty or failed, start the first
        // channel found in a secondary playlist after those sources load.
        if (currentChannelIndex === -1) {
            const available = servers.find(server =>
                channelList.some(channel => channel.serverId === server.id)
            );
            if (available) {
                activeServerId = available.id;
                const firstChannel = getActiveChannels()[0];
                if (firstChannel) {
                    video.muted = true;
                    video.autoplay = true;
                    video.playsInline = true;
                    playChannel(firstChannel.index);
                }
            }
        }

        // Preserve the user's selected server after background loading,
        // unless it had no channels and a fallback server was selected.
        const selectedHasChannels = channelList.some(
            channel => channel.serverId === selectedId
        );
        if (selectedHasChannels) activeServerId = selectedId;
        else if (!getActiveServer()) activeServerId = primary?.id || servers[0]?.id || null;

    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = "Load All Servers";
        }

        renderServerList();
        renderServerTabs();
        renderChannels();
        updateChannelCount();
    }
}


/* ==========================================
   CHANNEL DISPLAY
========================================== */

function updateChannelCount() {
    if (!channelCount) return;

    const count = getActiveChannels().length;
    channelCount.textContent = `${count.toLocaleString()} CHANNELS`;
}

function renderChannels() {
    if (!channelsBox) return;

    const query = (searchInput?.value || "").trim().toLowerCase();

    channelsBox.innerHTML = "";

    const filtered = getActiveChannels().filter(channel =>
        channel.name.toLowerCase().includes(query)
    );

    filtered.forEach(channel => {
        const item = document.createElement("button");
        item.type = "button";
        item.className = "channel";

        if (channel.index === currentChannelIndex) {
            item.classList.add("selected");
        }

        const title = document.createElement("span");
        title.className = "channel-title";
        title.textContent = channel.name;

        const server = document.createElement("small");
        server.className = "channel-server";
        server.textContent = channel.server;

        item.append(title, server);

        item.addEventListener("click", () => playChannel(channel.index));

        channelsBox.appendChild(item);
    });

    if (!filtered.length) {
        const empty = document.createElement("div");
        empty.className = "empty-state";

        const heading = document.createElement("h3");
        heading.textContent = query
            ? "No matching channels"
            : "No channels loaded";

        const message = document.createElement("p");
        message.textContent = query
            ? "Try another channel."
            : "Load a playlist to see channels.";

        empty.append(heading, message);
        channelsBox.appendChild(empty);
    }

    if (searchStatus) {
        searchStatus.textContent = query
            ? `${filtered.length} matching channels`
            : `${getActiveChannels().length} channels available`;
    }
}


/* ==========================================
   SEARCH
========================================== */

function updateClearButton() {
    clearSearchButton?.classList.toggle(
        "visible",
        !!searchInput?.value
    );
}

searchInput?.addEventListener("input", () => {
    updateClearButton();
    renderChannels();
});

clearSearchButton?.addEventListener("click", () => {
    searchInput.value = "";
    updateClearButton();
    renderChannels();
    searchInput.focus();
});

function focusChannelSearch() {
    $("channel-guide")?.scrollIntoView({ behavior: "smooth" });
    setTimeout(() => searchInput?.focus(), 350);
}

$("header-search-btn")?.addEventListener("click", focusChannelSearch);
$("mobile-search-btn")?.addEventListener("click", focusChannelSearch);


/* ==========================================
   SMART AUTO FALLBACK
========================================== */

function normalizeChannelName(name) {
    return String(name || "")
        .toLowerCase()
        .replace(/\b(hd|fhd|uhd|4k|sd|live)\b/g, "")
        .replace(/[^a-z0-9]/g, "")
        .trim();
}

function clearStartupTimer() {
    if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
    }
}

function cancelFallback() {
    playbackSession++;
    clearStartupTimer();
    fallbackQueue = [];
    networkRetryCount = 0;
    mediaRecoveryUsed = false;
    currentAttemptIndex = -1;

    // A new user-selected channel gets a fresh low-delay trial.
    lowDelayFallbackForSession = false;
    lowDelayStallCount = 0;
    lowDelayStallWindowStart = 0;
}

function buildFallbackQueue(originalIndex) {
    const original = channelList[originalIndex];

    if (!original) return [];

    const queue = [];

    const targetName = normalizeChannelName(original.name);

    const sameChannelMatches = channelList
        .map((channel, index) => ({
            ...channel,
            index
        }))
        .filter(channel =>
            channel.serverId !== original.serverId &&
            normalizeChannelName(channel.name) === targetName
        );

    const usedURLs = new Set([original.url]);

    sameChannelMatches.forEach(channel => {
        if (!usedURLs.has(channel.url)) {
            usedURLs.add(channel.url);
            queue.push(channel.index);
        }
    });

    const originalServerChannels = channelList
        .map((channel, index) => ({
            ...channel,
            index
        }))
        .filter(channel => channel.serverId === original.serverId);

    const currentPosition = originalServerChannels.findIndex(
        channel => channel.index === originalIndex
    );



    return queue;
}

function startFallbackTimer(session) {
    clearStartupTimer();

    startupTimer = setTimeout(() => {
        if (session !== playbackSession) return;

        console.warn("Stream startup timeout. Trying fallback.");

        tryNextFallback(session);

    }, STREAM_START_TIMEOUT);
}

function onPlaybackStarted(session, player) {
    if (session !== playbackSession) return;
    if (player && hls !== player) return;

    clearStartupTimer();

    fallbackQueue = [];
    networkRetryCount = 0;
    mediaRecoveryUsed = false;

    console.info("PlayON: Playback started successfully.");

    renderServerTabs();
    renderChannels();
}

function tryNextFallback(session) {
    if (session !== playbackSession) return;

    clearStartupTimer();

    if (hls) {
        hls.destroy();
        hls = null;
    }

    video.pause();
    video.removeAttribute("src");
    video.load();

    if (fallbackQueue.length > 0) {
        const nextIndex = fallbackQueue.shift();

        const nextChannel = channelList[nextIndex];

        if (nextChannel) {
            console.info(
                "PlayON: Trying fallback:",
                nextChannel.name,
                nextChannel.server
            );

            startChannelAttempt(nextIndex, session);
            return;
        }
    }

    channelName.textContent = "Stream unavailable";

    console.warn("PlayON: All fallback attempts failed.");

    renderChannels();
    renderServerTabs();
}

function startChannelAttempt(index, session) {
    if (session !== playbackSession) return;

    const channel = channelList[index];

    if (!channel) {
        tryNextFallback(session);
        return;
    }

currentAttemptIndex = index;
currentChannelIndex = index;

// Keep the originally selected server for channel navigation.
// Fallback servers are used only for the current channel.

networkRetryCount = 0;
mediaRecoveryUsed = false;;

    channelName.textContent = channel.name;

    renderServerTabs();
    renderChannels();
    updateChannelCount();

    if (hls) {
        hls.destroy();
        hls = null;
    }

    video.pause();
    video.removeAttribute("src");
    video.load();

    startFallbackTimer(session);

    if (window.Hls && Hls.isSupported()) {

        const player = new Hls({
    startPosition: -1,

    // Buffer optimization
    maxBufferLength: 10,
    maxMaxBufferLength: 20,
    maxBufferSize: 20 * 1000 * 1000,
    backBufferLength: 5,

    // Live stream settings.
    // This source uses ordinary 9-second MPEG-TS segments, not LL-HLS parts.
    // Trial target: 1.5 segments (about 13.5 seconds for this source).
    // If repeated stalls occur, the session is restarted with the safer 2-segment target.
    lowLatencyMode: false,
    liveSyncDurationCount: lowDelayFallbackForSession ? 2 : 1.5,
    liveMaxLatencyDurationCount: lowDelayFallbackForSession ? 6 : 4,
    maxLiveSyncPlaybackRate: lowDelayFallbackForSession ? 1.2 : 1.08,

    // Faster manifest connection
    manifestLoadingMaxRetry: 1,
    manifestLoadingRetryDelay: 500,
    manifestLoadingTimeOut: 7000,

    // Faster quality-level loading
    levelLoadingMaxRetry: 1,
    levelLoadingRetryDelay: 500,
    levelLoadingTimeOut: 7000,

    // Faster segment recovery
    fragLoadingMaxRetry: 2,
    fragLoadingRetryDelay: 500,
    fragLoadingTimeOut: 8000,

    // Prepare first segment early
    startFragPrefetch: true,

    enableWorker: true
});

        hls = player;

        player.on(Hls.Events.MANIFEST_PARSED, () => {
            if (session !== playbackSession || hls !== player) return;

            video.play().catch(error => {
                console.warn("Playback error:", error);
            });
        });

        player.on(Hls.Events.ERROR, (_event, data) => {
            if (session !== playbackSession || hls !== player) return;

            // Auto-rollback only after repeated stalls during the experimental
            // low-delay trial. One isolated stall is not enough to trigger it.
            if (
                !data.fatal &&
                !lowDelayFallbackForSession &&
                data.details === Hls.ErrorDetails.BUFFER_STALLED_ERROR
            ) {
                const now = Date.now();

                if (!lowDelayStallWindowStart || now - lowDelayStallWindowStart > 30000) {
                    lowDelayStallWindowStart = now;
                    lowDelayStallCount = 0;
                }

                lowDelayStallCount++;

                console.warn(
                    "PlayON: Experimental low-delay buffer stall",
                    lowDelayStallCount,
                    "/ 3"
                );

                if (lowDelayStallCount >= 3) {
                    lowDelayFallbackForSession = true;
                    lowDelayStallCount = 0;
                    lowDelayStallWindowStart = 0;

                    console.warn(
                        "PlayON: Repeated stalls detected. Returning to the safer 2-segment live target."
                    );

                    player.destroy();
                    if (hls === player) hls = null;

                    video.pause();
                    video.removeAttribute("src");
                    video.load();

                    startChannelAttempt(index, session);
                    return;
                }
            }

            if (!data.fatal) return;

            console.warn(
                "HLS fatal error:",
                data.type,
                data.details
            );

            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {

                if (networkRetryCount < MAX_NETWORK_RETRIES) {
                    networkRetryCount++;

                    console.log("Retrying network connection...");

                    setTimeout(() => {
                        if (session === playbackSession && hls === player) {
                            player.startLoad();
                        }
                    }, NETWORK_RETRY_DELAY);

                } else {
                    tryNextFallback(session);
                }

            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {

                if (!mediaRecoveryUsed) {
                    mediaRecoveryUsed = true;
                    player.recoverMediaError();

                } else {
                    tryNextFallback(session);
                }

            } else {
                tryNextFallback(session);
            }
        });

        player.loadSource(channel.url);
        player.attachMedia(video);

        video.addEventListener("playing", () => {
            onPlaybackStarted(session, player);
        }, { once: true });

    } else {

        video.src = channel.url;

        video.addEventListener("loadedmetadata", () => {
            if (session !== playbackSession) return;
            seekToLiveEdge();
        }, { once: true });

        video.addEventListener("playing", () => {
            onPlaybackStarted(session, null);
        }, { once: true });

        video.addEventListener("error", () => {
            if (session === playbackSession) {
                tryNextFallback(session);
            }
        }, { once: true });

        video.play().catch(error => {
            console.warn("Native playback error:", error);
        });
    }

    showPlayerNavigation();

    if (window.matchMedia("(max-width: 700px)").matches) {
        $("watch").scrollIntoView({ behavior: "smooth" });
    }
}

/* ==========================================
   PLAYON PREMIUM CHANNEL NAME OVERLAY
========================================== */

function showChannelNameOverlay(channel) {
    const container = document.querySelector(".video-container");
    if (!container || !channel) return;

    let overlay = container.querySelector("#playon-channel-overlay");

    if (!overlay) {
        overlay = document.createElement("div");
        overlay.id = "playon-channel-overlay";

        Object.assign(overlay.style, {
            position: "absolute",
            top: "18px",
            left: "18px",
            zIndex: "30",
            maxWidth: "75%",
            padding: "11px 17px",
            background: "rgba(12, 14, 20, 0.88)",
            border: "1px solid rgba(255,255,255,0.13)",
            borderLeft: "3px solid #e50914",
            borderRadius: "7px",
            color: "#ffffff",
            fontSize: "15px",
            fontWeight: "700",
            letterSpacing: "0.3px",
            fontFamily: "Inter, Arial, sans-serif",
            boxShadow: "0 5px 22px rgba(0,0,0,0.35)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
            opacity: "0",
            transform: "translateY(-8px)",
            transition: "opacity 350ms ease, transform 350ms ease",
            pointerEvents: "none",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap"
        });

        container.appendChild(overlay);
    }

    const name =
        channel.name ||
        channel.title ||
        channel.channelName ||
        channel.tvgName ||
        "Channel";

    overlay.textContent = String(name);

    clearTimeout(overlay.hideTimer);

    overlay.style.display = "block";
    overlay.style.opacity = "0";
    overlay.style.transform = "translateY(-8px)";

    requestAnimationFrame(() => {
        overlay.style.opacity = "1";
        overlay.style.transform = "translateY(0)";
    });

    overlay.hideTimer = setTimeout(() => {
        overlay.style.opacity = "0";
        overlay.style.transform = "translateY(-8px)";
    }, 3200);
}



function playChannel(index) {
    if (index < 0 || index >= channelList.length) return;

    const channel = channelList[index];

    if (!channel) return;

    // Show premium channel name overlay
    showChannelNameOverlay(channel);

    cancelFallback();

    const session = playbackSession;

    // Remember the originally requested channel.
    // Fallback must not change Next/Previous navigation.
    navigationChannelIndex = index;
    warmNextChannelConnection(index);

    fallbackQueue = buildFallbackQueue(index);

    console.info(
        "PlayON: Fallback candidates:",
        fallbackQueue.length
    );

    startChannelAttempt(index, session);
    setTimeout(publishPlayONRemoteState, 350);
}



/* ==========================================
   STOP PLAYER
========================================== */

function stopPlayer() {
    cancelFallback();

    if (hls) {
        hls.destroy();
        hls = null;
    }

    video.pause();
    video.removeAttribute("src");
    video.load();

    channelName.textContent = "Select a channel";

    hidePlayerNavigation();
}


/* ==========================================
   SEEK TO LIVE EDGE
========================================== */

function seekToLiveEdge() {
    try {
        if (video.seekable.length) {
            const end = video.seekable.end(video.seekable.length - 1);

            if (end > 0) {
                video.currentTime = Math.max(0, end - 1);
            }
        }
    } catch (error) {
        console.debug(error);
    }
}


/* ==========================================
   PREVIOUS / NEXT
========================================== */

function navigateChannel(direction) {
    const active = getActiveChannels();

    if (!active.length) return;

    const position = active.findIndex(
        c => c.index === navigationChannelIndex
    );

    let next = position === -1
        ? (direction > 0 ? 0 : active.length - 1)
        : position + direction;

    if (next < 0 || next >= active.length) return;

    playChannel(active[next].index);
}

function previousChannel() {
    navigateChannel(-1);
}

function nextChannel() {
    navigateChannel(1);
}

window.previousChannel = previousChannel;
window.nextChannel = nextChannel;


/* ==========================================
   VIDEO FIT / STRETCH
========================================== */

function setVideoMode(mode) {
    if (!["fit", "stretch"].includes(mode)) return;

    currentVideoMode = mode;

    const fitValue = mode === "fit" ? "contain" : "fill";

    video.style.setProperty("--playon-video-fit", fitValue);
    video.style.setProperty("object-fit", fitValue, "important");

    $("fit-btn")?.classList.toggle("active", mode === "fit");
    $("stretch-btn")?.classList.toggle("active", mode === "stretch");
}
/* ==========================================
   CUSTOM PLAYER FULLSCREEN — FIXED
========================================== */

function isPlayerFullscreen() {
    return !!(
        document.fullscreenElement === playerShell ||
        document.webkitFullscreenElement === playerShell ||
        document.fullscreenElement === video ||
        document.webkitFullscreenElement === video ||
        playerShell.matches(":fullscreen") ||
        playerShell.matches(":-webkit-full-screen") ||
        video.matches(":fullscreen") ||
        video.matches(":-webkit-full-screen")
    );
}



function showFullscreenApproval() {
    document.getElementById("playon-fullscreen-approval")?.remove();

    const overlay = document.createElement("div");
    overlay.id = "playon-fullscreen-approval";

    Object.assign(overlay.style, {
        position: "fixed",
        inset: "0",
        zIndex: "999999",
        background: "rgba(0,0,0,0.92)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        flexDirection: "column",
        gap: "18px",
        padding: "20px"
    });

    const message = document.createElement("div");
    message.textContent = "PlayON Remote wants to enter fullscreen";

    Object.assign(message.style, {
        color: "#fff",
        fontSize: "18px",
        textAlign: "center"
    });

    const button = document.createElement("button");
    button.type = "button";
    button.textContent = "ENTER FULLSCREEN";

    Object.assign(button.style, {
        padding: "18px 32px",
        fontSize: "18px",
        fontWeight: "bold",
        color: "#fff",
        background: "#e50914",
        border: "none",
        borderRadius: "12px",
        cursor: "pointer",
        outline: "3px solid white",
        outlineOffset: "4px"
    });

    let started = false;

    function cleanup() {
        window.removeEventListener("keydown", handleKey, true);
        overlay.remove();
    }

    function approve() {
        if (started) return;
        started = true;

        cleanup();

        // Call immediately inside the user interaction
        enterPlayerFullscreen().then(() => {
            publishPlayONRemoteState();
        }).catch(error => {
            console.error("Fullscreen approval failed:", error);
        });
    }

    function handleKey(event) {
        if (event.key !== "Enter") return;

        if (event.target instanceof HTMLInputElement ||
            event.target instanceof HTMLTextAreaElement) return;

        event.preventDefault();
        event.stopPropagation();
        approve();
    }

    button.addEventListener("click", approve);
    window.addEventListener("keydown", handleKey, true);

    overlay.append(message, button);
    document.body.appendChild(overlay);

    button.focus();
}


async function enterPlayerFullscreen() {
    try {
        if (isPlayerFullscreen()) {
            if (document.exitFullscreen) {
                await document.exitFullscreen();
            } else if (document.webkitExitFullscreen) {
                document.webkitExitFullscreen();
            } else if (video.webkitExitFullscreen) {
                video.webkitExitFullscreen();
            }
            return;
        }

        let entered = false;

        // First try the complete player.
        if (playerShell.requestFullscreen) {
            try {
                await playerShell.requestFullscreen();
                entered = true;
            } catch (error) {
                console.warn("Player fullscreen failed:", error);
            }
        }

        // WebKit fallback for older browsers.
        if (!entered && playerShell.webkitRequestFullscreen) {
            try {
                playerShell.webkitRequestFullscreen();
                entered = true;
            } catch (error) {
                console.warn("WebKit player fullscreen failed:", error);
            }
        }

        // Final fallback: video fullscreen.
        if (!entered && video.requestFullscreen) {
            try {
                await video.requestFullscreen();
                entered = true;
            } catch (error) {
                console.warn("Video fullscreen failed:", error);
            }
        }

        if (!entered && video.webkitEnterFullscreen) {
            try {
                video.webkitEnterFullscreen();
                entered = true;
            } catch (error) {
                console.warn("Native video fullscreen failed:", error);
            }
        }

        if (!entered) {
            throw new Error("All fullscreen methods were rejected.");
        }

        showPlayerNavigation();

        if (screen.orientation?.lock) {
            screen.orientation.lock("landscape").catch(() => {});
        }

    } catch (error) {
        console.error("Fullscreen error:", error);
        alert("Fullscreen could not be started. Check your browser permissions.");
    }
}

function unlockScreenOrientation() {
    if (screen.orientation?.unlock) {
        try {
            screen.orientation.unlock();
        } catch (error) {
            console.warn(error);
        }
    }
}



/* ==========================================
   PLAYER NAVIGATION AUTO HIDE
========================================== */

function showPlayerNavigation() {
    if (!videoContainer) return;

    clearTimeout(navigationTimer);
    navigationTimer = null;

    videoContainer.classList.add("show-navigation");
    playerShell?.classList.add("show-navigation");

    // Automatically hide after 3 seconds of inactivity
    scheduleNavigationHide();
}

function scheduleNavigationHide() {
    clearTimeout(navigationTimer);

    navigationTimer = setTimeout(() => {
        hidePlayerNavigation();
    }, NAVIGATION_HIDE_DELAY);
}

function hidePlayerNavigation() {
    clearTimeout(navigationTimer);
    navigationTimer = null;

    videoContainer?.classList.remove("show-navigation");
    playerShell?.classList.remove("show-navigation");
}

function handleFullscreenChange() {
    if (isPlayerFullscreen()) {
        showPlayerNavigation();

        if (screen.orientation?.lock) {
            screen.orientation.lock("landscape").catch(() => {});
        }

    } else {
        unlockScreenOrientation();
        hidePlayerNavigation();
    }
}




/* ==========================================
   CENTER PLAY / PAUSE BUTTON
========================================== */

function createCenterPlayButton() {
    const navigation = videoContainer.querySelector(".video-navigation");
    if (!navigation) return;

    let button = $("center-play-btn");

    if (!button) {
        button = document.createElement("button");

        button.type = "button";
        button.id = "center-play-btn";
        button.className = "center-play-btn";

        navigation.insertBefore(
            button,
            $("video-next-btn")
        );
    }

    button.setAttribute("aria-label", "Play");

    button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();

        if (video.paused) {
            video.play().catch(console.warn);
        } else {
            video.pause();
        }

        showPlayerNavigation();
    });

    video.removeAttribute("controls");

    video.addEventListener("play", updateCenterPlayButton);
    video.addEventListener("pause", updateCenterPlayButton);

    updateCenterPlayButton();
}

function updateCenterPlayButton() {
    const button = $("center-play-btn");
    if (!button) return;

    button.textContent = video.paused ? "▶" : "Ⅱ";

    button.setAttribute(
        "aria-label",
        video.paused ? "Play" : "Pause"
    );
}


/* ==========================================
   FIND FULLSCREEN / FIT / STRETCH CONTROLS
========================================== */

function prepareScreenControls() {
    const fitButton = $("fit-btn");
    const stretchButton = $("stretch-btn");
    const fullscreenButton = $("fullscreen-btn");

    if (!fitButton || !stretchButton || !fullscreenButton) {
        console.warn("PlayOn: Player control buttons not found.");
        return;
    }

    const existing = playerShell.querySelector(".screen-controls");

    if (existing &&
        existing.contains(fitButton) &&
        existing.contains(stretchButton) &&
        existing.contains(fullscreenButton)) {
        return;
    }

    let parent = fitButton.parentElement;

    while (parent && parent !== playerShell) {
        if (
            parent.contains(stretchButton) &&
            parent.contains(fullscreenButton)
        ) {
            parent.classList.add("screen-controls");
            return;
        }

        parent = parent.parentElement;
    }

    console.warn(
        "PlayOn: Could not find a common parent for player controls."
    );
}



/* ==========================================
   NAVIGATION CSS
========================================== */

function installNavigationCSS() {
    if ($("playon-navigation-auto-hide-css")) return;

    const style = document.createElement("style");
    style.id = "playon-navigation-auto-hide-css";

    style.textContent = `
        #player-shell:fullscreen,
        #player-shell:-webkit-full-screen {
            width: 100% !important;
            height: 100% !important;
            max-width: none !important;
            max-height: none !important;
            margin: 0 !important;
            padding: 0 !important;
            background: #000 !important;
            overflow: hidden !important;
            display: flex !important;
            flex-direction: column !important;
        }

        #player-shell:fullscreen .player-top,
        #player-shell:-webkit-full-screen .player-top,
        #player-shell:fullscreen .player-details,
        #player-shell:-webkit-full-screen .player-details {
            display: none !important;
        }

        #player-shell:fullscreen .video-container,
        #player-shell:-webkit-full-screen .video-container {
            position: relative !important;
            flex: 1 1 0% !important;
            width: 100% !important;
            height: 100% !important;
            min-width: 0 !important;
            min-height: 0 !important;
            aspect-ratio: auto !important;
            background: #000 !important;
            overflow: hidden !important;
        }

        /* SCREEN CONTROLS */
        #player-shell .screen-controls {
            display: flex !important;
            position: relative !important;
            z-index: 9999 !important;
            flex-shrink: 0 !important;
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            transition: opacity .25s ease, visibility .25s ease !important;
        }

        #player-shell.show-navigation .screen-controls {
            opacity: 1 !important;
            visibility: visible !important;
            pointer-events: auto !important;
        }

        /* FULLSCREEN CONTROLS */
        #player-shell:fullscreen .screen-controls,
        #player-shell:-webkit-full-screen .screen-controls {
            position: absolute !important;
            bottom: 18px !important;
            right: 20px !important;
            z-index: 99999 !important;
            background: rgba(0,0,0,.65) !important;
            border-radius: 10px !important;
            padding: 8px !important;
        }

        #player-shell:fullscreen.show-navigation .screen-controls,
        #player-shell:-webkit-full-screen.show-navigation .screen-controls {
            opacity: 1 !important;
            visibility: visible !important;
            pointer-events: auto !important;
        }

        /* VIDEO NAVIGATION */
        #video-container {
            position: relative !important;
        }

        #video-container .video-navigation {
            position: absolute !important;
            top: 50% !important;
            left: 50% !important;
            transform: translate(-50%, -50%) !important;
            display: flex !important;
            flex-direction: row !important;
            align-items: center !important;
            justify-content: center !important;
            gap: 24px !important;
            width: auto !important;
            height: auto !important;
            z-index: 100 !important;
            opacity: 0 !important;
            visibility: hidden !important;
            pointer-events: none !important;
            transition: opacity .25s ease, visibility .25s ease !important;
        }

        #video-container.show-navigation .video-navigation {
            opacity: 1 !important;
            visibility: visible !important;
        }

        #video-container .video-navigation button {
            pointer-events: auto !important;
            display: flex !important;
            align-items: center !important;
            justify-content: center !important;
            border-radius: 50% !important;
            cursor: pointer !important;
            flex-shrink: 0 !important;
        }

        #video-container .video-navigation .center-play-btn {
            width: 82px !important;
            height: 82px !important;
            font-size: 34px !important;
            background: #ffb900 !important;
            color: #111 !important;
            border: 3px solid rgba(255,255,255,.7) !important;
            box-shadow: 0 4px 18px rgba(0,0,0,.4) !important;
        }

        #video-container .video-navigation #video-previous-btn,
        #video-container .video-navigation #video-next-btn {
            width: 58px !important;
            height: 58px !important;
            font-size: 30px !important;
            background: rgba(10,20,38,.92) !important;
            color: #20c9e8 !important;
            border: 2px solid #20c9e8 !important;
        }

        @media (max-width: 700px) {
            #player-shell:fullscreen .screen-controls,
            #player-shell:-webkit-full-screen .screen-controls {
                right: 10px !important;
                bottom: 10px !important;
                padding: 6px !important;
            }

            #video-container .video-navigation {
                gap: 15px !important;
            }

            #video-container .video-navigation .center-play-btn {
                width: 68px !important;
                height: 68px !important;
                font-size: 29px !important;
            }

            #video-container .video-navigation #video-previous-btn,
            #video-container .video-navigation #video-next-btn {
                width: 48px !important;
                height: 48px !important;
                font-size: 25px !important;
            }
        }

        @media (max-width: 420px) {
            #video-container .video-navigation {
                gap: 12px !important;
            }

            #video-container .video-navigation .center-play-btn {
                width: 60px !important;
                height: 60px !important;
            }

            #video-container .video-navigation #video-previous-btn,
            #video-container .video-navigation #video-next-btn {
                width: 44px !important;
                height: 44px !important;
            }
        }
    `;

    document.head.appendChild(style);
}


/* ==========================================
   PLAYON SOUND CONTROL
========================================== */

function setupSoundToggle() {
    const button = $("sound-toggle-btn");

    if (!button) return;

    video.muted = true;

    button.style.cssText = `
        position: absolute;
        top: 14px;
        right: 14px;
        z-index: 200;
        padding: 10px 16px;
        border: 1px solid rgba(255,255,255,.25);
        border-radius: 8px;
        background: rgba(0,0,0,.8);
        color: #fff;
        font-size: 13px;
        font-weight: 600;
        cursor: pointer;
        opacity: 1;
        display: block;
        transition: opacity .4s ease;
    `;

    button.textContent = "🔇 Sound Off";

    let hidden = false;

    function hideSoundButton() {
        if (hidden) return;

        hidden = true;
        button.style.opacity = "0";
        button.style.pointerEvents = "none";

        setTimeout(() => {
            button.style.display = "none";
        }, 400);
    }

   const hideTimer = setTimeout(hideSoundButton, 300000);

    button.addEventListener("click", event => {
        event.preventDefault();
        event.stopPropagation();

        clearTimeout(hideTimer);

        video.muted = false;
        video.volume = 1;

        if (video.paused) {
            video.play().catch(console.warn);
        }

        hideSoundButton();
    }, { once: true });
}


/* ==========================================
   BUTTON EVENTS
========================================== */

$("fit-btn").addEventListener("click", () => {
    setVideoMode("fit");
    showPlayerNavigation();
});

$("stretch-btn").addEventListener("click", () => {
    setVideoMode("stretch");
    showPlayerNavigation();
});

$("fullscreen-btn").addEventListener("click", () => {
    enterPlayerFullscreen();
    showPlayerNavigation();
});

$("video-previous-btn").addEventListener("click", event => {
    event.stopPropagation();
    previousChannel();
    showPlayerNavigation();
});

$("video-next-btn").addEventListener("click", event => {
    event.stopPropagation();
    nextChannel();
    showPlayerNavigation();
});

$("details-previous-btn").addEventListener("click", previousChannel);
$("details-next-btn").addEventListener("click", nextChannel);


/* ==========================================
   PLAYER INTERACTION
========================================== */

// Desktop mouse and pen interaction.
playerShell.addEventListener("pointerenter", event => {
    if (event.pointerType !== "touch") {
        showPlayerNavigation();
    }
});

playerShell.addEventListener("pointermove", event => {
    if (event.pointerType !== "touch") {
        showPlayerNavigation();
    }
}, { passive: true });

// Hide only after leaving the complete player area.
playerShell.addEventListener("pointerleave", event => {
    if (event.pointerType !== "touch") {
        scheduleNavigationHide();
    }
});

// Mobile touch interaction.
playerShell.addEventListener("touchstart", () => {
    showPlayerNavigation();
}, { passive: true });

playerShell.addEventListener("touchend", () => {
    scheduleNavigationHide();
}, { passive: true });

playerShell.addEventListener("touchcancel", () => {
    scheduleNavigationHide();
}, { passive: true });

// Keyboard accessibility.
playerShell.addEventListener("focusin", () => {
    showPlayerNavigation();
});

playerShell.addEventListener("focusout", event => {
    if (!playerShell.contains(event.relatedTarget)) {
        scheduleNavigationHide();
    }
});

// Clicking the video also reveals the controls.
videoContainer.addEventListener("click", event => {
    if (!event.target.closest(".video-navigation button")) {
        showPlayerNavigation();
    }
});


/* ==========================================
   FULLSCREEN EVENTS
========================================== */

document.addEventListener("fullscreenchange", handleFullscreenChange);
document.addEventListener("webkitfullscreenchange", handleFullscreenChange);



/* ==========================================
   PLAYON REMOTE CONTROL
   Cloudflare Durable Object WebSocket relay
========================================== */

const PLAYON_REMOTE_WORKER_URL = "https://playon.playonlive.workers.dev";
let playONRemoteSocket = null;
let playONRemoteRoom = null;
let playONRemoteHostToken = null;
let playONRemoteModal = null;
let playONRemoteHeartbeat = null;

function playONRemoteWorkerReady() {
    return /^https:\/\/[a-z0-9.-]+\.workers\.dev$/i.test(PLAYON_REMOTE_WORKER_URL);
}

function playONRemoteSend(payload) {
    if (playONRemoteSocket?.readyState === WebSocket.OPEN) {
        playONRemoteSocket.send(JSON.stringify(payload));
        return true;
    }
    return false;
}

function playONRemoteState() {
    const channel = navigationChannelIndex >= 0
        ? channelList[navigationChannelIndex]
        : getPlayingChannel();

    return {
        type: "state",
        connected: true,
        channel: channel?.name || channelName?.textContent || "No channel",
        server: channel?.server || "",
        paused: !!video.paused,
        muted: !!video.muted,
        volume: Number(video.volume || 0),
        fullscreen: isPlayerFullscreen()
    };
}

function publishPlayONRemoteState() {
    playONRemoteSend(playONRemoteState());
}

function playONRemoteToast(message) {
    let toast = $("playon-remote-toast");
    if (!toast) {
        toast = document.createElement("div");
        toast.id = "playon-remote-toast";
        document.body.appendChild(toast);
    }
    toast.textContent = message;
    toast.classList.add("visible");
    clearTimeout(toast._hideTimer);
    toast._hideTimer = setTimeout(() => toast.classList.remove("visible"), 3500);
}

function closePlayONRemoteModal() {
    playONRemoteModal?.remove();
    playONRemoteModal = null;
}

function playONRemoteDisconnect() {
    try {
        clearInterval(playONRemoteHeartbeat);
        playONRemoteHeartbeat = null;
        playONRemoteSend({ type: "host", action: "disconnect" });
        playONRemoteSocket?.close(1000, "Host disconnected");
    } catch (_) {}
    playONRemoteSocket = null;
    playONRemoteRoom = null;
    playONRemoteHostToken = null;
    closePlayONRemoteModal();
    playONRemoteToast("Remote disconnected");
}

function showPlayONRemoteModal(room, pin, remoteUrl) {
    closePlayONRemoteModal();

    const modal = document.createElement("div");
    modal.id = "playon-remote-modal";
    modal.innerHTML = `
      <div class="playon-remote-card" role="dialog" aria-modal="true" aria-labelledby="playon-remote-title">
        <button type="button" class="playon-remote-close" aria-label="Close">×</button>
        <div class="playon-remote-eyebrow">PLAYON CONNECT</div>
        <h2 id="playon-remote-title">Connect your phone</h2>
        <p class="playon-remote-help">Scan this QR code with your phone. Both devices need an Internet connection.</p>
        <div id="playon-remote-qr" class="playon-remote-qr"></div>
        <div class="playon-remote-pin-label">PAIRING CODE</div>
        <div class="playon-remote-pin">${pin}</div>
        <div class="playon-remote-status" id="playon-remote-status">Waiting for your phone…</div>
        <button type="button" class="playon-remote-stop" id="playon-remote-stop">Disconnect remote</button>
        <p class="playon-remote-security">Keep this code private. Anyone with the active QR/code may control this player.</p>
      </div>`;
    document.body.appendChild(modal);
    playONRemoteModal = modal;

    modal.querySelector(".playon-remote-close").addEventListener("click", closePlayONRemoteModal);
    modal.querySelector("#playon-remote-stop").addEventListener("click", playONRemoteDisconnect);
    modal.addEventListener("click", event => {
        if (event.target === modal) closePlayONRemoteModal();
    });

    if (window.QRCode) {
        new QRCode(modal.querySelector("#playon-remote-qr"), {
            text: remoteUrl,
            width: 190,
            height: 190,
            colorDark: "#111111",
            colorLight: "#ffffff",
            correctLevel: QRCode.CorrectLevel.M
        });
    } else {
        modal.querySelector("#playon-remote-qr").innerHTML =
            `<a href="${remoteUrl}" target="_blank" rel="noopener">Open remote pairing link</a>`;
    }
}

async function startPlayONRemote() {
    if (!playONRemoteWorkerReady()) {
        playONRemoteToast("Set your deployed Remote Worker URL in script.js first");
        return;
    }

    try {
        const response = await fetch(`${PLAYON_REMOTE_WORKER_URL}/api/create`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ client: "playon-player" })
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`);

        playONRemoteRoom = result.room;
        playONRemoteHostToken = result.hostToken;

        const remoteUrl = new URL("remote.html", window.location.href);
        remoteUrl.searchParams.set("room", result.room);
        remoteUrl.searchParams.set("pin", result.pin);

        showPlayONRemoteModal(result.room, result.pin, remoteUrl.href);

        const wsUrl = PLAYON_REMOTE_WORKER_URL.replace(/^https:/, "wss:") +
            `/ws?room=${encodeURIComponent(result.room)}&role=host&token=${encodeURIComponent(result.hostToken)}`;
        playONRemoteSocket = new WebSocket(wsUrl);

        playONRemoteSocket.addEventListener("open", () => {
            playONRemoteSend({ type: "host", action: "ready" });
            clearInterval(playONRemoteHeartbeat);
            playONRemoteHeartbeat = setInterval(() => {
                playONRemoteSend({ type: "ping" });
            }, 25000);
        });

        playONRemoteSocket.addEventListener("message", event => {
            let message;
            try { message = JSON.parse(event.data); } catch (_) { return; }

if (message.type === "remoteConnected") {
    playONRemoteSend(playONRemoteState());

    // Automatically close QR pairing window
    closePlayONRemoteModal();

    playONRemoteToast("Phone connected ✓");
    return;
}

            if (message.type === "remoteDisconnected") {
                const status = $("playon-remote-status");
                if (status) status.textContent = "Phone disconnected";
                return;
            }

            if (message.type === "command") {
                handlePlayONRemoteCommand(message);
            }
        });

        playONRemoteSocket.addEventListener("close", () => {
            clearInterval(playONRemoteHeartbeat);
            playONRemoteHeartbeat = null;
            const status = $("playon-remote-status");
            if (status) status.textContent = "Connection closed. Create a new pairing.";
        });

        playONRemoteSocket.addEventListener("error", () => {
            playONRemoteToast("Remote connection error");
        });

    } catch (error) {
        console.error("PlayON Remote setup failed:", error);
        playONRemoteToast(`Could not create remote: ${error.message}`);
    }
}


function handlePlayONRemoteCommand(message) {
    const action = message.action;

    switch (action) {
        case "next":
            nextChannel();
            break;

        case "previous":
            previousChannel();
            break;

        case "play":
            video.play().catch(() =>
                playONRemoteToast("Press Play on the player once")
            );
            break;

        case "pause":
            video.pause();
            break;

        case "toggle":
            if (video.paused) {
                video.play().catch(() => {});
            } else {
                video.pause();
            }
            break;

        case "mute":
            video.muted = true;
            break;

        case "unmute":
            video.muted = false;
            break;

        case "volumeUp":
            video.volume = Math.min(
                1,
                Math.round((video.volume + 0.05) * 100) / 100
            );
            break;

        case "volumeDown":
            video.volume = Math.max(
                0,
                Math.round((video.volume - 0.05) * 100) / 100
            );
            break;

        case "setVolume":
            if (Number.isFinite(message.value)) {
                video.volume = Math.max(
                    0,
                    Math.min(1, message.value)
                );
            }
            break;

        case "playIndex":
            if (
                Number.isInteger(message.index) &&
                message.index >= 0 &&
                message.index < channelList.length
            ) {
                playChannel(message.index);
            }
            break;

        case "searchChannels": {
            const query = String(message.query || "")
                .trim()
                .toLowerCase()
                .slice(0, 80);

            const results = getActiveChannels()
                .filter(item =>
                    item.name.toLowerCase().includes(query)
                )
                .slice(0, 40)
                .map(item => ({
                    index: item.index,
                    name: item.name
                }));

            playONRemoteSend({
                type: "channelResults",
                results,
                query
            });
            return;
        }

        case "fullscreen":
            if (isPlayerFullscreen()) {
                enterPlayerFullscreen().catch(() => {});
            } else {
                showFullscreenApproval();
            }
            break;

        case "disconnect":
            playONRemoteSocket?.close(
                1000,
                "Remote requested disconnect"
            );
            break;

        default:
            return;
    }

    showPlayerNavigation();
    setTimeout(publishPlayONRemoteState, 250);
}


function setupPlayONRemote() {
    const topbar = document.querySelector(".topbar");
    if (!topbar || $("playon-remote-connect")) return;

    const button = document.createElement("button");
    button.type = "button";
    button.id = "playon-remote-connect";
    button.textContent = "📱 Remote";
    button.addEventListener("click", startPlayONRemote);

    const live = topbar.querySelector(".header-live");
    topbar.insertBefore(button, live || null);

    video.addEventListener("play", publishPlayONRemoteState);
    video.addEventListener("pause", publishPlayONRemoteState);
    video.addEventListener("volumechange", publishPlayONRemoteState);
    document.addEventListener("fullscreenchange", publishPlayONRemoteState);
    window.addEventListener("beforeunload", () => {
        try { playONRemoteSocket?.close(); } catch (_) {}
    });
}


/* ==========================================
   INITIALIZATION
========================================== */

function initializePlayOn() {
    prepareScreenControls();

    installNavigationCSS();

    video.removeAttribute("controls");

createCenterPlayButton();

setupSoundToggle();
setupPlayONRemote();

loadSavedServers();

    createServerManager();
    createServerTabs();

    renderServerList();
    renderServerTabs();

    setVideoMode(currentVideoMode);
    updateClearButton();

    hidePlayerNavigation();

    loadAllServers();
}


/* ==========================================
   ANDROID TV REMOTE / D-PAD NAVIGATION
========================================== */

function getTVChannelButtons() {
    return [...channelsBox.querySelectorAll("button.channel")];
}

function focusTVChannel(direction = 0) {
    const buttons = getTVChannelButtons();

    if (!buttons.length) return;

    const focusedIndex = buttons.indexOf(document.activeElement);

    const selectedIndex = buttons.findIndex(button =>
        button.classList.contains("selected")
    );

    let index = focusedIndex >= 0
        ? focusedIndex
        : selectedIndex >= 0
            ? selectedIndex
            : 0;

    if (focusedIndex >= 0) {
        index += direction;
    }

    index = Math.max(0, Math.min(index, buttons.length - 1));

    buttons[index].focus({ preventScroll: true });

    buttons[index].scrollIntoView({
        block: "nearest",
        behavior: "smooth"
    });
}

function focusTVPlayer() {
    const target =
        $("fullscreen-btn") ||
        $("fit-btn") ||
        videoContainer;

    if (!target) return;

    target.focus({ preventScroll: true });
    showPlayerNavigation();
}

function isTVChannelFocused(element) {
    return !!element?.closest("#channels .channel");
}

function isTVPlayerFocused(element) {
    return !!element?.closest("#player-shell");
}

function isTextInputFocused(element) {
    return (
        element?.tagName === "INPUT" ||
        element?.tagName === "TEXTAREA" ||
        element?.tagName === "SELECT" ||
        element?.isContentEditable
    );
}

document.addEventListener("keydown", event => {
    const key = event.key;
    const active = document.activeElement;

    // Do not interfere with typing in search or other inputs.
    if (isTextInputFocused(active)) return;

    const channelFocused = isTVChannelFocused(active);
    const playerFocused = isTVPlayerFocused(active);

    // UP / DOWN: Move through the channel list.
    // FULLSCREEN: Arrow UP / DOWN changes channel immediately.
if (
    document.fullscreenElement &&
    (key === "ArrowUp" || key === "ArrowDown")
) {
    event.preventDefault();
    event.stopPropagation();

    if (key === "ArrowDown") {
        nextChannel();
    } else {
        previousChannel();
    }

    showPlayerNavigation();
    return;
}

// NORMAL SCREEN: Move through channel list.
if (key === "ArrowDown" || key === "ArrowUp") {
    if (channelFocused) {
        event.preventDefault();

        focusTVChannel(
            key === "ArrowDown" ? 1 : -1
        );

        return;
    }

    if (!playerFocused) {
        event.preventDefault();
        focusTVChannel(0);
        return;
    }
}

    // RIGHT: Move from channel list to player.
    if (key === "ArrowRight" && channelFocused) {
        event.preventDefault();
        focusTVPlayer();
        return;
    }

    // LEFT: Move from player to channel list.
    if (key === "ArrowLeft" && playerFocused) {
        event.preventDefault();
        focusTVChannel(0);
        return;
    }

    // ENTER / OK: Native button activation handles channel selection.
    if (key === "Enter" || key === "NumpadEnter") {
        if (channelFocused || playerFocused) {
            showPlayerNavigation();
        }
        return;
    }

    // PLAY / PAUSE remote keys.
    if (
        key === "MediaPlayPause" ||
        key === "MediaPlay" ||
        key === "MediaPause"
    ) {
        event.preventDefault();

        if (key === "MediaPause") {
            video.pause();
        } else if (key === "MediaPlay") {
            video.play().catch(console.warn);
        } else if (video.paused) {
            video.play().catch(console.warn);
        } else {
            video.pause();
        }

        showPlayerNavigation();
    }
});

// Keep player controls visible while using the TV remote.
document.addEventListener("focusin", event => {
    if (isTVPlayerFocused(event.target)) {
        showPlayerNavigation();
    }
});

// Make the player area available for keyboard focus.
if (videoContainer) {
    videoContainer.tabIndex = 0;
}

if (playerShell) {
    playerShell.tabIndex = -1;
}


if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initializePlayOn);
} else {
    initializePlayOn();
                  }
