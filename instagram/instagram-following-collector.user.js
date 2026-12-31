// ==UserScript==
// @name         Instagram Following Collector
// @namespace    https://local.instagram-following-collector
// @version      1.6.9
// @updateURL    https://raw.githubusercontent.com/hoolies/UserScripts/main/instagram/instagram-following-collector.user.js
// @downloadURL  https://raw.githubusercontent.com/hoolies/UserScripts/main/instagram/instagram-following-collector.user.js
// @description  Collect accounts you follow and export handle, name, category, location, professional category, profile URL, and bio.
// @author       local
// @match        https://www.instagram.com/*
// @match        https://instagram.com/*
// @match        http://127.0.0.1/*
// @match        http://localhost/*
// @connect      www.instagram.com
// @connect      instagram.com
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_openInTab
// @grant        GM_setClipboard
// @grant        GM_notification
// @grant        unsafeWindow
// @run-at       document-start
// ==/UserScript==

((root) => {
    "use strict";

    const SCRIPT_VERSION = "1.6.9";
    const STORAGE_STATE = "ifc_state_v1";
    const STORAGE_ROWS = "ifc_rows_v1";
    const STORAGE_OVERRIDES = "ifc_overrides_v1";
    const STORAGE_CLAIMS = "ifc_claims_v1";
    const STORAGE_UI = "ifc_ui_v1";
    const STORAGE_VERBOSE = "ifc_verbose_v1";
    const VERBOSE_LIMIT = 400;
    const PANEL_ID = "ifc-panel";
    const CATEGORIES = [
        "family",
        "friend",
        "influencer",
        "restaurant",
        "business",
        "brand",
        "media",
        "other",
        "unknown",
    ];
    const RESERVED_PATHS = new Set([
        "about",
        "accounts",
        "api",
        "blog",
        "challenge",
        "developer",
        "direct",
        "directory",
        "emails",
        "explore",
        "legal",
        "nametag",
        "p",
        "privacy",
        "reel",
        "reels",
        "stories",
        "tv",
        "web",
    ]);
    const PROFILE_DELAY_MS = 280;
    const PROFILE_JITTER_MS = 120;
    const SCROLL_WAIT_MS = 800;
    const WORKER_KEY = "ifc_worker";
    const WORKER_SLOT_KEY = "ifc_slot";
    const WORKER_RUN_KEY = "ifc_run";
    const WORKER_SLOTS = 1;
    const MAX_FOLLOWING_SCROLLS = 400;
    const WORKER_ALIVE_MS = 180000;
    const STALL_MS = 90000;
    const STABLE_SCROLL_LIMIT = 6;
    const ENRICH_CONCURRENCY = 3;
    const SKIP_LINE = /followers|following|posts|follow|message|edit profile|view archive|threads|more$|following collector|^(hide|verbose|verbose on|copy|copy verbose|export verbose|collect following|fast scan|pause|resume|play)$/i

    const PROFESSIONAL_CATEGORY_MAP = [
        { category: "restaurant", pattern: /\b(restaurant|cafe|coffee shop|bakery|bar|pub|bistro|food truck|pizza|sushi|kabab|kebab|gyro|souvlaki|taverna|grill)\b/i },
        { category: "media", pattern: /\b(media|news|magazine|newspaper|tv|radio|publisher|journalist)\b/i },
        { category: "influencer", pattern: /\b(digital creator|public figure|blogger|influencer|artist|musician|athlete|actor|comedian|creator|personal blog)\b/i },
        { category: "brand", pattern: /\b(brand|product\/service|shopping|retail|clothing|apparel|jewelry|beauty)\b/i },
        { category: "business", pattern: /\b(business|company|local business|entrepreneur|grocery|store|shop|service|salon|gym|hotel|pharmacy|cleaners?)\b/i },
        { category: "other", pattern: /\b(professional sports team|sports team|community|nonprofit|organization)\b/i },
    ];

    const INFLUENCER_HINT = /\b(creator|influencer|youtuber|tiktoker|podcast|official)\b/i;

    const parseHandleFromHref = (href) => {
        if (!href) {
            return null;
        }
        let path = String(href).trim();
        if (!path || path === "#" || path.startsWith("javascript:")) {
            return null;
        }
        try {
            if (/^https?:/i.test(path)) {
                path = new URL(path).pathname;
            } else {
                path = path.split("?")[0].split("#")[0];
            }
            path = path.replace(/^\/_u\//, "/");
        } catch (err) {
            return null;
        }
        const match = path.match(/^\/([A-Za-z0-9._]+)\/?$/);
        if (!match) {
            return null;
        }
        const handle = match[1];
        if (RESERVED_PATHS.has(handle.toLowerCase())) {
            return null;
        }
        return handle;
    }

    const mapProfessionalCategory = (text) => {
        const value = String(text || "").trim();
        if (!value) {
            return null;
        }
        for (const entry of PROFESSIONAL_CATEGORY_MAP) {
            if (entry.pattern.test(value)) {
                return entry.category;
            }
        }
        return null;
    }

    const inferCategoryFromLabel = (text) => {
        const mapped = mapProfessionalCategory(text);
        if (mapped) {
            return mapped;
        }
        const compact = String(text || "").replace(/[\s._-]+/g, "");
        if (/grocery|pharmacy|cleaners?/i.test(compact)) {
            return "business";
        }
        if (/restaurant|cafe|bakery|kabab|kebab|taverna/i.test(compact)) {
            return "restaurant";
        }
        return null;
    }

    const looksLikeCategoryLine = (line, name) => {
        const value = String(line || "").trim();
        if (!value || value === name || value.length > 48) {
            return false;
        }
        if (value.split(/\s+/).length > 4) {
            return false;
        }
        return Boolean(mapProfessionalCategory(value) || /^(artist|brand|restaurant|product\/service|personal blog|apparel & clothing|professional sports team)$/i.test(value));
    }

    const extractLocation = (text) => {
        const source = String(text || "");
        const pins = [];
        const pinPattern = /📍\s*([^📍\n]+)/g;
        let match = pinPattern.exec(source);
        while (match) {
            const value = match[1].replace(/[.,;]+$/g, "").replace(/\s+/g, " ").trim();
            if (value && !/coming soon|we do have|link in bio|order now/i.test(value)) {
                pins.push(value);
            }
            match = pinPattern.exec(source);
        }
        if (pins.length) {
            return pins.join("; ");
        }
        const lines = source.split("\n").map((line) => line.trim()).filter(Boolean);
        const address = lines.find((line) => (
            /,\s*[A-Z]{2}\b/.test(line) ||
            /\b\d{1,5}\s+\w+/.test(line) && /\b(street|st\.?|ave|road|blvd|drive|dr\.?)\b/i.test(line) ||
            /,\s*(Greece|Canada|Cyprus|USA|UK|Australia|Germany|France|Italy|Athens|Toronto|Thessaloniki|Montreal)\b/i.test(line)
        ));
        return address || "";
    }

    const usableDisplayName = (name, handle) => {
        const value = String(name || "").trim();
        if (!value || SKIP_LINE.test(value) || /^following collector$/i.test(value)) {
            return "";
        }
        if (/^(opening|saved|collecting|reading|skipped|finished|starting|paused|resuming)\b/i.test(value)) {
            return "";
        }
        if (/\(\d+\s*\/\s*\d+\)/.test(value)) {
            return "";
        }
        if (/^verified$/i.test(value)) {
            return "";
        }
        if (handle && value.toLowerCase() === String(handle).toLowerCase() + "verified") {
            return "";
        }
        if (handle && value.toLowerCase() === String(handle).toLowerCase() && value === handle) {
            return "";
        }
        return value;
    }

    const preferredName = (existing, fetched, handle) => {
        const current = usableDisplayName(existing, handle);
        const next = usableDisplayName(fetched, handle);
        if (current && !/verified$/i.test(current)) {
            return current;
        }
        return next || current || "";
    }

    const pickDisplayName = (handle, heading, lines) => {
        const headingText = usableDisplayName(heading, handle);
        if (headingText && headingText.toLowerCase() !== String(handle || "").toLowerCase()) {
            return headingText;
        }
        for (const line of lines) {
            if (!line) {
                continue;
            }
            if (line.toLowerCase() === String(handle || "").toLowerCase()) {
                if (line !== handle) {
                    return line;
                }
                continue;
            }
            if (SKIP_LINE.test(line) || /^[\d.,]+[KMB]?\b/i.test(line) || !usableDisplayName(line, handle)) {
                continue;
            }
            if (line.length > 80) {
                continue;
            }
            return line;
        }
        return "";
    }

    const parseProfileHeader = (input) => {
        const handle = input.handle || "";
        const lines = String(input.headerText || "")
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        const name = input.name || pickDisplayName(handle, input.heading, lines);
        const professional = input.professional_category ||
            lines.find((line) => looksLikeCategoryLine(line, name)) ||
            "";
        const location = input.location || extractLocation(input.locationText || input.headerText || input.bio || "");
        let bio = input.bio || "";
        if (!bio) {
            bio = lines
                .filter((line) => line !== handle && line !== name && line !== professional && line !== location)
                .filter((line) => !SKIP_LINE.test(line) && !/^verified$/i.test(line) && !/^[\d.,]+[KMB]?\b/i.test(line))
                .slice(0, 4)
                .join(" ");
        }
        return {
            handle,
            name,
            professional_category: professional,
            location,
            bio,
            is_private: Boolean(input.is_private) || /this account is private/i.test(input.pageText || ""),
            verified: Boolean(input.verified) || textLooksVerified(input.headerText || input.pageText || ""),
            profile_url: "https://www.instagram.com/" + handle + "/",
            source: "profile",
        };
    }

    const classifyAccount = (profile, override) => {
        if (override && CATEGORIES.includes(override)) {
            return { category: override, needs_review: false };
        }
        const rawProfessional = String(profile.professional_category || "").trim();
        if (rawProfessional) {
            const professional = mapProfessionalCategory(rawProfessional) || "other";
            return { category: professional, needs_review: professional === "other" };
        }
        const haystack = [profile.name, profile.bio, profile.handle].filter(Boolean).join(" ");
        const inferred = inferCategoryFromLabel(profile.name || "") ||
            inferCategoryFromLabel(profile.bio || "") ||
            inferCategoryFromLabel(profile.handle || "");
        if (inferred) {
            return { category: inferred, needs_review: true };
        }
        if (INFLUENCER_HINT.test(haystack)) {
            return { category: "influencer", needs_review: true };
        }
        return { category: "unknown", needs_review: true };
    }

    const csvEscape = (value) => {
        let text = value == null ? "" : String(value);
        if (/^[=+\-@]/.test(text)) {
            text = "'" + text;
        }
        if (/[",\n\r]/.test(text)) {
            return '"' + text.replace(/"/g, '""') + '"';
        }
        return text;
    }

    const sortRows = (rows) => {
        return rows.slice().sort((a, b) => {
            const category = String(a.category || "").localeCompare(String(b.category || ""));
            if (category !== 0) {
                return category;
            }
            return String(a.handle || "").localeCompare(String(b.handle || ""));
        });
    }

    const toCsv = (rows) => {
        const header = ["handle", "name", "category", "location", "professional_category", "profile_url", "bio"];
        const lines = [header.join(",")];
        for (const row of sortRows(rows)) {
            const values = {
                handle: row.handle || "",
                name: row.name || "",
                category: row.category || "",
                location: row.location || "",
                professional_category: row.professional_category || "",
                profile_url: row.profile_url || (row.handle ? "https://www.instagram.com/" + row.handle + "/" : ""),
                bio: row.bio || "",
            };
            lines.push(header.map((key) => csvEscape(values[key])).join(","));
        }
        return lines.join("\n") + "\n";
    }

    const usernameFromLabel = (label) => {
        const match = String(label || "").match(/([A-Za-z0-9._]+)['’]s profile picture/i);
        if (!match) {
            return null;
        }
        return parseHandleFromHref("/" + match[1] + "/") ? match[1] : null;
    }

    const resolveCollectionOwner = (signedIn, typed) => {
        const live = String(signedIn || "").trim().replace(/^@/, "");
        if (live && parseHandleFromHref("/" + live + "/")) {
            return live;
        }
        const field = String(typed || "").trim().replace(/^@/, "");
        if (field && parseHandleFromHref("/" + field + "/")) {
            return field;
        }
        return "";
    }

    const looksLikeFollowingControl = (text) => {
        const value = String(text || "").replace(/\s+/g, " ").trim();
        if (!value || value.length > 32 || /\bfollowers\b/i.test(value)) {
            return false;
        }
        return /^[\d.,]+\s*[KMB]?\s*following$/i.test(value);
    }

    const parseUsernameFromPolarisViewer = (text) => {
        const source = String(text || "");
        const marker = source.indexOf('"PolarisViewer"');
        if (marker < 0) {
            return null;
        }
        const slice = source.slice(marker, marker + 8000);
        const match = slice.match(/"username"\s*:\s*"([A-Za-z0-9._]+)"/);
        if (match && parseHandleFromHref("/" + match[1] + "/")) {
            return match[1];
        }
        return null;
    }

    const parseUsernameFromEditHtml = (html) => {
        const source = String(html || "");
        const inputMatch = source.match(/id=["']pepUsername["'][^>]*value=["']([^"']+)["']/i) ||
            source.match(/value=["']([^"']+)["'][^>]*id=["']pepUsername["']/i) ||
            source.match(/name=["']username["'][^>]*value=["']([^"']+)["']/i);
        if (inputMatch && parseHandleFromHref("/" + inputMatch[1] + "/")) {
            return inputMatch[1];
        }
        const jsonMatch = source.match(/"username"\s*:\s*"([A-Za-z0-9._]+)"/);
        if (jsonMatch && parseHandleFromHref("/" + jsonMatch[1] + "/")) {
            return jsonMatch[1];
        }
        return null;
    }

    const decodeHtml = (text) => {
        return String(text || "")
            .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
            .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, "&")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">");
    }

    const nameFromProfileMeta = (handle, html) => {
        const source = String(html || "");
        const safeHandle = String(handle || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const pattern = new RegExp("^(.+?)\\s*\\(@" + safeHandle + "\\)", "i");
        const candidates = [
            (source.match(/<title>([^<]+)<\/title>/i) || [])[1],
            (source.match(/property=["']og:title["'][^>]*content=["']([^"']+)["']/i) || [])[1],
            (source.match(/content=["']([^"']+)["'][^>]*property=["']og:title["']/i) || [])[1],
        ];
        for (const candidate of candidates) {
            const match = decodeHtml(candidate).match(pattern);
            const name = usableDisplayName(match && match[1], handle);
            if (name) {
                return name;
            }
        }
        return "";
    }

    const nameFromFollowingText = (handle, text) => {
        const lines = String(text || "")
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean);
        for (const line of lines) {
            if (line.toLowerCase() === String(handle || "").toLowerCase()) {
                continue;
            }
            if (/^(follow|following|requested|remove|follow back|verified)$/i.test(line)) {
                continue;
            }
            const name = usableDisplayName(line, handle);
            if (name && name.length <= 80) {
                return name;
            }
        }
        return "";
    }

    const textLooksVerified = (text) => {
        return String(text || "")
            .split("\n")
            .map((line) => line.trim())
            .some((line) => /^verified$/i.test(line));
    }

    const nodeLooksVerified = (node) => {
        if (!node || !node.querySelector) {
            return textLooksVerified(node && (node.innerText || node.textContent) || "");
        }
        if (node.querySelector('[aria-label="Verified"], [aria-label="verified"], [title="Verified"], svg[aria-label*="Verified" i]')) {
            return true;
        }
        return textLooksVerified(node.innerText || node.textContent || "");
    }

    const parseCompactCount = (text) => {
        const match = String(text || "").replace(/,/g, "").match(/([\d.]+)\s*([KMB])?/i);
        if (!match) {
            return null;
        }
        const base = Number(match[1]);
        if (!Number.isFinite(base)) {
            return null;
        }
        const suffix = (match[2] || "").toUpperCase();
        const factor = suffix === "K" ? 1000 : suffix === "M" ? 1000000 : suffix === "B" ? 1000000000 : 1;
        return Math.round(base * factor);
    }

    const followingCountFromText = (text) => {
        const match = String(text || "").replace(/\s+/g, " ").match(/([\d.,]+\s*[KMB]?)\s*following\b/i);
        if (!match) {
            return null;
        }
        return parseCompactCount(match[1]);
    }

    const jsonStringField = (source, key) => {
        const match = String(source || "").match(new RegExp('"' + key + '"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"'));
        if (!match) {
            return "";
        }
        return match[1].replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }

    const parseProfileFromHtml = (handle, html) => {
        const source = String(html || "");
        const safeHandle = String(handle || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const markerPattern = new RegExp('"username"\\s*:\\s*"' + safeHandle + '"', "ig");
        const viewerName = parseUsernameFromPolarisViewer(source);
        let slice = "";
        let match = markerPattern.exec(source);
        while (match) {
            const candidate = source.slice(Math.max(0, match.index - 4000), match.index + 4000);
            const viewerSlice = /PolarisViewer/.test(candidate) && viewerName && viewerName !== handle;
            if (viewerSlice) {
                match = markerPattern.exec(source);
                continue;
            }
            if (!slice) {
                slice = candidate;
            }
            if (/"full_name"\s*:/.test(candidate) || /"category"\s*:/.test(candidate) || /"city_name"\s*:/.test(candidate)) {
                slice = candidate;
                break;
            }
            match = markerPattern.exec(source);
        }
        const metaName = nameFromProfileMeta(handle, source);
        if (!slice && !metaName) {
            return null;
        }
        const location = [jsonStringField(slice, "address_street"), jsonStringField(slice, "city_name"), jsonStringField(slice, "zip")]
            .filter(Boolean)
            .join(", ");
        return {
            handle,
            name: usableDisplayName(jsonStringField(slice, "full_name"), handle) || metaName,
            professional_category: jsonStringField(slice, "category") || jsonStringField(slice, "category_name"),
            location: location || extractLocation(jsonStringField(slice, "biography")),
            bio: jsonStringField(slice, "biography"),
            is_private: /"is_private"\s*:\s*true/.test(slice),
            verified: /"is_verified"\s*:\s*true/.test(slice),
            profile_url: "https://www.instagram.com/" + handle + "/",
            source: "profile",
        };
    }

    const pageLooksUnavailable = (text) => {
        const haystack = String(text || "").toLowerCase();
        return (
            haystack.includes("sorry, this page isn't available") ||
            haystack.includes("profile isn't available") ||
            haystack.includes("page isn't available")
        );
    }

    const pageLooksBlocked = (text, href) => {
        const haystack = String(text || "").toLowerCase();
        const url = String(href || "").toLowerCase();
        if (url.includes("/accounts/login") || url.includes("/challenge/") || url.includes("/accounts/suspended")) {
            return true;
        }
        return (
            haystack.includes("please wait a few minutes") ||
            haystack.includes("try again later") ||
            haystack.includes("we suspended your account") ||
            haystack.includes("confirm it's you") ||
            haystack.includes("enter the code") ||
            haystack.includes("suspicious login")
        );
    }

    const safeUrl = (url) => {
        try {
            const parsed = new URL(String(url || ""), "https://www.instagram.com/");
            parsed.hash = "";
            parsed.search = "";
            return parsed.toString();
        } catch (err) {
            return String(url || "");
        }
    }

    const followingAccount = (handle, name) => {
        const parsed = parseHandleFromHref("/" + String(handle || "").replace(/^@/, "") + "/");
        if (!parsed) {
            return null;
        }
        return {
            handle: parsed,
            name: usableDisplayName(name, parsed) || "",
        };
    }

    const accountsFromFollowingList = (list) => {
        const accounts = [];
        const seen = new Set();
        for (const item of list || []) {
            const entry = item && Array.isArray(item.string_list_data) ? item.string_list_data[0] : null;
            const fromHref = entry ? parseHandleFromHref(entry.href) : null;
            const account = followingAccount(
                fromHref || (entry && entry.value) || (item && (item.username || item.handle)) || "",
                (item && (item.full_name || item.name || item.title)) || ""
            );
            if (!account || seen.has(account.handle)) {
                continue;
            }
            seen.add(account.handle);
            accounts.push(account);
        }
        return accounts;
    }

    const parseFollowingExport = (text) => {
        const raw = String(text || "").replace(/^\uFEFF/, "").trim();
        if (!raw) {
            return [];
        }
        if (raw[0] === "{" || raw[0] === "[") {
            let data;
            try {
                data = JSON.parse(raw);
            } catch (err) {
                return [];
            }
            if (Array.isArray(data)) {
                return accountsFromFollowingList(data);
            }
            if (data && Array.isArray(data.relationships_following)) {
                return accountsFromFollowingList(data.relationships_following);
            }
            return [];
        }
        const accounts = [];
        const seen = new Set();
        const pattern = /https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?([A-Za-z0-9._]+)/gi;
        let match = pattern.exec(raw);
        while (match) {
            const account = followingAccount(match[1], "");
            if (account && !seen.has(account.handle)) {
                seen.add(account.handle);
                accounts.push(account);
            }
            match = pattern.exec(raw);
        }
        return accounts;
    }

    const verboseUrlUseful = (url) => {
        const value = String(url || "");
        if (!value) {
            return false;
        }
        if (/cdninstagram|fbcdn|scontent|mqtt|logging_client_events|\/ajax\/bz|bulk-route-definitions|bootloader-endpoint|ads\/|\/sync\/instagram/i.test(value)) {
            return false;
        }
        return /instagram\.com/i.test(value);
    }

    const api = {
        CATEGORIES,
        parseHandleFromHref,
        mapProfessionalCategory,
        inferCategoryFromLabel,
        looksLikeCategoryLine,
        extractLocation,
        pickDisplayName,
        parseProfileHeader,
        classifyAccount,
        csvEscape,
        sortRows,
        toCsv,
        pageLooksBlocked,
        pageLooksUnavailable,
        parseUsernameFromEditHtml,
        usernameFromLabel,
        parseUsernameFromPolarisViewer,
        looksLikeFollowingControl,
        resolveCollectionOwner,
        parseProfileFromHtml,
        nameFromFollowingText,
        textLooksVerified,
        followingCountFromText,
        parseFollowingExport,
        safeUrl,
        verboseUrlUseful,
        SCRIPT_VERSION,
    };

    if (typeof module !== "undefined" && module.exports) {
        module.exports = api;
        return;
    }

    const memoryStore = {};

    const storageKey = (key) => {
        const host = (root.location && root.location.hostname) || "local";
        return key + ":" + host;
    }

    const storageGet = (key, fallback) => {
        key = storageKey(key);
        try {
            if (typeof GM_getValue === "function") {
                const value = GM_getValue(key, fallback);
                return value === undefined ? fallback : value;
            }
        } catch (err) {
            // Fall through to localStorage.
        }
        try {
            const raw = root.localStorage.getItem(key);
            return raw == null ? fallback : JSON.parse(raw);
        } catch (err) {
            return Object.prototype.hasOwnProperty.call(memoryStore, key) ? memoryStore[key] : fallback;
        }
    }

    const storageSet = (key, value) => {
        key = storageKey(key);
        memoryStore[key] = value;
        try {
            if (typeof GM_setValue === "function") {
                GM_setValue(key, value);
                return;
            }
        } catch (err) {
            // Fall through to localStorage.
        }
        try {
            root.localStorage.setItem(key, JSON.stringify(value));
        } catch (err) {
            // Keep the in-memory copy.
        }
    }

    const sleep = (ms) => {
        return new Promise((resolve) => {
            root.setTimeout(resolve, ms);
        });
    }

    const jitterDelay = () => {
        if (isFixtureHost()) {
            return 250;
        }
        return PROFILE_DELAY_MS + Math.floor(Math.random() * PROFILE_JITTER_MS);
    }

    const tabIsHidden = () => {
        try {
            return Boolean(pageWindow().document && pageWindow().document.hidden);
        } catch (err) {
            return false;
        }
    }

    const scrollWaitMs = () => {
        if (isFixtureHost()) {
            return 150;
        }
        return SCROLL_WAIT_MS;
    }

    const stableScrollLimit = () => {
        return isFixtureHost() ? 3 : STABLE_SCROLL_LIMIT;
    }

    const followingScrollBudget = (expected, already) => {
        const total = Math.max(Number(expected) || 0, Number(already) || 0, 1);
        return Math.max(MAX_FOLLOWING_SCROLLS, total * 3 + 120);
    }

    const workerLooksAlive = (state) => {
        return Boolean(state && state.heartbeatAt && Date.now() - state.heartbeatAt < WORKER_ALIVE_MS);
    }

    const pageWindow = () => {
        if (typeof unsafeWindow !== "undefined" && unsafeWindow.location) {
            return unsafeWindow;
        }
        return root;
    }

    const isFixtureHost = () => {
        const host = pageWindow().location.hostname;
        return host === "127.0.0.1" || host === "localhost";
    }

    const workerUrlMarker = () => {
        return String(pageWindow().location.search || "") + String(pageWindow().location.hash || "");
    }

    const urlMarksWorker = () => {
        return /(?:^|[?#&])ifc_worker=1(?:&|$)/.test(workerUrlMarker());
    }

    const clearWorkerIdentity = () => {
        try {
            pageWindow().sessionStorage.removeItem(WORKER_KEY);
            pageWindow().sessionStorage.removeItem(WORKER_SLOT_KEY);
            pageWindow().sessionStorage.removeItem(WORKER_RUN_KEY);
        } catch (err) {
            // The tab can still act as the panel without storage.
        }
    }

    const releasePanelTab = () => {
        if (isFixtureHost()) {
            return;
        }
        clearWorkerIdentity();
        if (!urlMarksWorker()) {
            return;
        }
        try {
            const next = new URL(pageWindow().location.href);
            next.searchParams.delete("ifc_worker");
            next.searchParams.delete("ifc_slot");
            next.searchParams.delete("ifc_run");
            next.hash = "";
            pageWindow().history.replaceState({}, "", next.pathname + next.search + next.hash);
        } catch (err) {
            // Clearing session storage is enough for this tab to stay the panel.
        }
    }

    const isWorkerTab = () => {
        if (isFixtureHost()) {
            return true;
        }
        const marker = workerUrlMarker();
        if (urlMarksWorker()) {
            try {
                pageWindow().sessionStorage.setItem(WORKER_KEY, "1");
                const slotMatch = marker.match(/(?:^|[?#&])ifc_slot=(\d+)/);
                if (slotMatch) {
                    pageWindow().sessionStorage.setItem(WORKER_SLOT_KEY, slotMatch[1]);
                }
                const runMatch = marker.match(/(?:^|[?#&])ifc_run=(\d+)/);
                if (runMatch) {
                    pageWindow().sessionStorage.setItem(WORKER_RUN_KEY, runMatch[1]);
                }
            } catch (err) {
                // The query flag is enough for this load.
            }
            return true;
        }
        try {
            if (pageWindow().sessionStorage.getItem(WORKER_KEY) !== "1") {
                return false;
            }
            const storedRun = pageWindow().sessionStorage.getItem(WORKER_RUN_KEY) || "";
            const runId = loadState().runId;
            if (runId && storedRun && String(storedRun) !== String(runId)) {
                clearWorkerIdentity();
                return false;
            }
            return true;
        } catch (err) {
            return false;
        }
    }

    const workerRunId = () => {
        try {
            return pageWindow().sessionStorage.getItem(WORKER_RUN_KEY) || "";
        } catch (err) {
            return "";
        }
    }

    const isCurrentWorker = () => {
        if (isFixtureHost()) {
            return true;
        }
        if (!isWorkerTab()) {
            return false;
        }
        const runId = loadState().runId;
        if (!runId) {
            return true;
        }
        return String(workerRunId()) === String(runId);
    }

    const workerSlot = () => {
        if (isFixtureHost()) {
            return 0;
        }
        try {
            const stored = pageWindow().sessionStorage.getItem(WORKER_SLOT_KEY);
            if (stored != null && stored !== "") {
                return Number(stored);
            }
        } catch (err) {
            // Fall through to the query string.
        }
        const marker = String(pageWindow().location.search || "") + String(pageWindow().location.hash || "");
        const slotMatch = marker.match(/(?:^|[?#&])ifc_slot=(\d+)/);
        if (slotMatch) {
            const slot = Number(slotMatch[1]);
            rememberWorkerSlot(slot);
            return slot;
        }
        return claimWorkerSlot();
    }

    const rememberWorkerSlot = (slot) => {
        try {
            pageWindow().sessionStorage.setItem(WORKER_SLOT_KEY, String(slot));
            pageWindow().sessionStorage.setItem(WORKER_KEY, "1");
        } catch (err) {
            // The in-memory slot is enough for this load.
        }
        const claims = storageGet("ifc_slot_claims_v1", {});
        claims[slot] = Date.now();
        storageSet("ifc_slot_claims_v1", claims);
        const runId = loadState().runId;
        if (runId) {
            try {
                pageWindow().sessionStorage.setItem(WORKER_RUN_KEY, String(runId));
            } catch (err) {
                // The query flag is enough for this load.
            }
        }
    }

    const claimWorkerSlot = () => {
        if (loadState().phase === "collecting_following") {
            return -1;
        }
        const claims = storageGet("ifc_slot_claims_v1", {});
        const now = Date.now();
        for (let slot = 0; slot < WORKER_SLOTS; slot += 1) {
            const stamp = Number(claims[slot]) || 0;
            if (!stamp || now - stamp > 20000) {
                rememberWorkerSlot(slot);
                return slot;
            }
        }
        return -1;
    }

    const workerUrl = (owner, slot) => {
        const run = loadState().runId || Date.now();
        return `https://www.instagram.com/${owner}/?ifc_worker=1&ifc_slot=${slot}&ifc_run=${run}#ifc_worker=1&ifc_slot=${slot}&ifc_run=${run}`;
    }

    const openedWorkerTabs = [];

    const keepCurrentTabFocused = () => {
        if (isWorkerTab()) {
            return;
        }
        const focusPanelTab = () => {
            try {
                pageWindow().focus();
            } catch (err) {
                // The browser may ignore focus requests.
            }
        };
        focusPanelTab();
        root.setTimeout(focusPanelTab, 0);
        root.setTimeout(focusPanelTab, 50);
        root.setTimeout(focusPanelTab, 250);
    }

    const closeWorkerTabs = () => {
        while (openedWorkerTabs.length) {
            const tab = openedWorkerTabs.pop();
            try {
                if (tab && typeof tab.close === "function") {
                    tab.close();
                }
            } catch (err) {
                // The tab may already be closed.
            }
        }
    }

    const openOneWorkerTab = (owner, slot) => {
        const url = workerUrl(owner, slot);
        logVerbose("step", { text: "Opened background collector tab" });
        if (typeof GM_openInTab !== "function") {
            return false;
        }
        const tab = GM_openInTab(url, {
            active: false,
            loadInBackground: true,
        });
        if (tab) {
            openedWorkerTabs.push(tab);
        }
        keepCurrentTabFocused();
        return true;
    }

    const openListWorker = (owner) => {
        storageSet("ifc_slot_claims_v1", { 0: Date.now() });
        storageSet("ifc_profile_workers_run", 0);
        return openOneWorkerTab(owner, 0);
    }

    const maybeOpenProfileWorkers = () => {
        // One background tab reads every profile. Extra tabs stay closed.
    }

    const loadUi = () => {
        return Object.assign({ collapsed: false, verbose: false }, storageGet(STORAGE_UI, {}));
    }

    const saveUi = (ui) => {
        storageSet(STORAGE_UI, {
            collapsed: Boolean(ui && ui.collapsed),
            verbose: Boolean(ui && ui.verbose),
        });
    }

    const loadVerbose = () => {
        const entries = storageGet(STORAGE_VERBOSE, []);
        return Array.isArray(entries) ? entries : [];
    }

    const saveVerbose = (entries) => {
        storageSet(STORAGE_VERBOSE, Array.isArray(entries) ? entries.slice(-VERBOSE_LIMIT) : []);
    }

    const logVerbose = (kind, detail) => {
        if (kind === "network" && detail && !verboseUrlUseful(detail.url) && detail.type !== "document") {
            return;
        }
        const entry = Object.assign({
            t: Date.now(),
            time: new Date().toISOString(),
            kind: kind,
            slot: null,
        }, detail || {});
        try {
            if (isCurrentWorker() && !isFixtureHost()) {
                entry.slot = workerSlot();
            }
        } catch (err) {
            entry.slot = null;
        }
        saveVerbose(loadVerbose().concat([entry]));
    }

    const noteActivity = (text) => {
        if (!isFixtureHost() && isWorkerTab() && !isCurrentWorker()) {
            return;
        }
        const state = loadState();
        const stamp = new Date().toLocaleTimeString();
        state.heartbeatAt = Date.now();
        if (text && text !== state.message) {
            state.log = (state.log || []).concat([stamp + "  " + text]).slice(-10);
            logVerbose("step", { text: text });
        }
        if (text) {
            state.message = text;
        }
        saveState(state);
        renderPanel();
    }

    let probeInstalled = false;

    const installNetworkProbe = () => {
        if (probeInstalled || !isCurrentWorker()) {
            return;
        }
        probeInstalled = true;
        const win = pageWindow();
        logVerbose("network", {
            method: "GET",
            url: safeUrl(win.location.href),
            type: "document",
            status: 200,
            ms: 0,
        });
        if (typeof win.fetch === "function") {
            const originalFetch = win.fetch;
            win.fetch = function (input, init) {
                const started = Date.now();
                const method = (init && init.method) || (input && input.method) || "GET";
                const url = safeUrl(typeof input === "string" ? input : input && input.url);
                return originalFetch.apply(this, arguments).then((response) => {
                    logVerbose("network", {
                        method: method,
                        url: url,
                        type: "fetch",
                        status: response && response.status,
                        ms: Date.now() - started,
                    });
                    return response;
                }, (err) => {
                    logVerbose("network", {
                        method: method,
                        url: url,
                        type: "fetch",
                        status: 0,
                        ms: Date.now() - started,
                        error: String((err && err.message) || err),
                    });
                    throw err;
                });
            };
        }
        const XHR = win.XMLHttpRequest;
        if (XHR && XHR.prototype) {
            const originalOpen = XHR.prototype.open;
            const originalSend = XHR.prototype.send;
            XHR.prototype.open = function (method, url) {
                this.__ifcRequest = {
                    method: method || "GET",
                    url: safeUrl(url),
                    started: 0,
                };
                return originalOpen.apply(this, arguments);
            };
            XHR.prototype.send = function () {
                if (this.__ifcRequest) {
                    this.__ifcRequest.started = Date.now();
                    this.addEventListener("loadend", () => {
                        logVerbose("network", {
                            method: this.__ifcRequest.method,
                            url: this.__ifcRequest.url,
                            type: "xhr",
                            status: this.status,
                            ms: Date.now() - this.__ifcRequest.started,
                        });
                    });
                }
                return originalSend.apply(this, arguments);
            };
        }
    }

    const currentPath = () => {
        return pageWindow().location.pathname || "/";
    }

    const pathHandle = () => {
        const match = currentPath().match(/^\/([A-Za-z0-9._]+)(?:\/following)?\/?$/);
        if (!match) {
            return null;
        }
        return parseHandleFromHref("/" + match[1] + "/");
    }

    const pageText = () => {
        return (root.document.body && root.document.body.innerText) || "";
    }

    const isBlocked = () => {
        return pageLooksBlocked(pageText(), pageWindow().location.href);
    }

    const isUnavailable = () => {
        if (pageLooksUnavailable(pageText())) {
            return true;
        }
        const html = pageRoot().documentElement ? pageRoot().documentElement.innerHTML : "";
        return /"pageID"\s*:\s*"httpErrorPage"/.test(html);
    }

    const resetFixtureLeak = () => {
        if (isFixtureHost()) {
            return;
        }
        const state = loadState();
        const fixtureHandles = new Set(["night.oven", "ada.lovelace", "city.news", "lacatedralcafe", "closed.account", "fixture_owner"]);
        const leaked = state.owner === "fixture_owner" || (state.handles || []).some((handle) => fixtureHandles.has(handle));
        if (!leaked) {
            return;
        }
        saveState(defaultState());
        saveRows([]);
    }

    const pageHasEditProfile = () => {
        const nodes = root.document.querySelectorAll("a, button, [role='button'], [role='link']");
        for (const node of nodes) {
            const text = (node.innerText || node.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
            if (/^edit profile$/i.test(text)) {
                return true;
            }
        }
        return false;
    }

    let signedInUsername = "";

    const pageRoot = () => {
        if (typeof unsafeWindow !== "undefined" && unsafeWindow.document) {
            return unsafeWindow.document;
        }
        return root.document;
    }

    const linkLabel = (link) => {
        const parts = [
            link.getAttribute("aria-label"),
            link.getAttribute("title"),
            link.innerText,
        ];
        const named = link.querySelectorAll("[aria-label], img[alt], svg title");
        for (const node of named) {
            parts.push(node.getAttribute("aria-label") || node.getAttribute("alt") || node.textContent);
        }
        return parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
    }

    const detectOwnUsername = () => {
        const doc = pageRoot();
        const fixtureOwner = doc.documentElement.getAttribute("data-ifc-owner");
        if (fixtureOwner) {
            return fixtureOwner;
        }
        if (signedInUsername) {
            return signedInUsername;
        }
        const fromPage = usernameFromPageScripts();
        if (fromPage) {
            return fromPage;
        }
        if (pageHasEditProfile()) {
            const own = pathHandle();
            const signedIn = usernameFromPageScripts();
            if (own && (!signedIn || own === signedIn)) {
                return own;
            }
        }
        const scored = [];
        const links = doc.querySelectorAll("a[href]");
        for (const link of links) {
            const handle = parseHandleFromHref(link.getAttribute("href"));
            if (!handle) {
                continue;
            }
            const label = linkLabel(link).toLowerCase();
            const rect = link.getBoundingClientRect();
            const inSidebar = rect.width > 0 && rect.left < 360 && !link.closest("main, article, [role='main'], [role='dialog'], header");
            let score = 0;
            if (/\bprofile\b/i.test(label) && inSidebar) {
                score = 100;
            } else if (usernameFromLabel(label) && usernameFromLabel(label).toLowerCase() === handle.toLowerCase() && inSidebar) {
                score = 90;
            } else if (link.closest("nav, [role='navigation']") && /\bprofile\b/i.test(label)) {
                score = 80;
            }
            if (score) {
                scored.push({ score, handle });
            }
        }
        scored.sort((a, b) => b.score - a.score);
        if (scored.length) {
            return scored[0].handle;
        }
        const remembered = storageGet(STORAGE_STATE, {}).owner || "";
        return remembered && remembered !== "fixture_owner" ? remembered : "";
    }

    const usernameFromPageScripts = () => {
        const doc = pageRoot();
        const scripts = doc.querySelectorAll("script");
        for (const script of scripts) {
            const found = parseUsernameFromPolarisViewer(script.textContent || "");
            if (found) {
                return found;
            }
        }
        return parseUsernameFromPolarisViewer(doc.documentElement ? doc.documentElement.innerHTML : "") || "";
    }

    const csrfToken = () => {
        const doc = pageRoot();
        const match = String(doc.cookie || "").match(/(?:^|; )csrftoken=([^;]+)/);
        return match ? decodeURIComponent(match[1]) : "";
    }

    const requestText = (url, headers) => {
        return new Promise((resolve) => {
            const finish = (value) => resolve(value);
            const pageFetch = pageWindow().fetch;
            if (typeof pageFetch === "function") {
                pageFetch.call(pageWindow(), url, { credentials: "include", headers: headers })
                    .then(async (response) => finish({ status: response.status, text: await response.text() }))
                    .catch(() => {
                        if (typeof GM_xmlhttpRequest !== "function") {
                            finish(null);
                            return;
                        }
                        GM_xmlhttpRequest({
                            method: "GET",
                            url: url,
                            headers: headers,
                            onload: (response) => finish({ status: response.status, text: response.responseText || "" }),
                            onerror: () => finish(null),
                            ontimeout: () => finish(null),
                        });
                    });
                return;
            }
            if (typeof GM_xmlhttpRequest === "function") {
                GM_xmlhttpRequest({
                    method: "GET",
                    url: url,
                    headers: headers,
                    onload: (response) => finish({ status: response.status, text: response.responseText || "" }),
                    onerror: () => finish(null),
                    ontimeout: () => finish(null),
                });
                return;
            }
            finish(null);
        });
    }

    const usernameFromSession = async () => {
        if (isFixtureHost()) {
            return "";
        }
        const headers = {
            Accept: "text/html",
        };
        const token = csrfToken();
        if (token) {
            headers["X-CSRFToken"] = token;
        }
        const response = await requestText("https://www.instagram.com/accounts/edit/", headers);
        if (!response || response.status !== 200) {
            return "";
        }
        return parseUsernameFromPolarisViewer(response.text) || parseUsernameFromEditHtml(response.text) || "";
    }

    const resolveOwnUsername = async () => {
        const detected = detectOwnUsername();
        if (detected) {
            return detected;
        }
        return usernameFromSession();
    }

    const rememberUsername = (username) => {
        if (!username) {
            return;
        }
        signedInUsername = username;
        const state = loadState();
        const stale = state.owner && state.owner !== username && state.owner !== "fixture_owner";
        if (!state.owner || state.owner === "fixture_owner" || stale) {
            state.owner = username;
            if (stale && (state.phase === "collecting_following" || state.phase === "enriching" || state.phase === "error")) {
                state.phase = "idle";
                state.handles = [];
                state.partialHandles = [];
                state.index = 0;
            }
            if (state.phase === "idle" || !state.phase) {
                state.message = "Ready. Signed in as @" + username + ".";
            }
            saveState(state);
        }
        renderPanel();
    }

    const fillOwnerField = async () => {
        const username = await resolveOwnUsername();
        if (username) {
            rememberUsername(username);
        }
    }

    const defaultState = () => {
        return {
            phase: "idle",
            owner: "",
            handles: [],
            partialHandles: [],
            index: 0,
            message: "Ready.",
            startedAt: 0,
            progressCurrent: 0,
            progressTotal: 0,
            enrichedHandles: [],
            heartbeatAt: 0,
            progressAt: 0,
            progressSignature: "",
            runId: 0,
            mode: "full",
            listScrolls: 0,
            log: [],
        };
    }

    const loadState = () => {
        return Object.assign(defaultState(), storageGet(STORAGE_STATE, {}));
    }

    const saveState = (state) => {
        if (!isFixtureHost() && isWorkerTab() && !isCurrentWorker()) {
            return;
        }
        const signature = [
            state.phase || "",
            Number(state.progressCurrent) || 0,
            Number(state.progressTotal) || 0,
            (state.handles || []).length,
            (state.enrichedHandles || []).length,
            Number(state.listScrolls) || 0,
        ].join(":");
        if (signature !== state.progressSignature) {
            state.progressSignature = signature;
            state.progressAt = Date.now();
        }
        const previous = storageGet(STORAGE_STATE, {});
        if (previous && Number(previous.heartbeatAt) > Number(state.heartbeatAt || 0)) {
            state.heartbeatAt = previous.heartbeatAt;
        }
        if (
            previous
            && previous.phase === "collecting_following"
            && state.phase === "collecting_following"
            && (previous.partialHandles || []).length > (state.partialHandles || []).length
        ) {
            state.partialHandles = previous.partialHandles;
            state.progressCurrent = Math.max(Number(state.progressCurrent) || 0, (previous.partialHandles || []).length);
        }
        storageSet(STORAGE_STATE, state);
    }

    const loadRows = () => {
        const rows = storageGet(STORAGE_ROWS, []);
        return Array.isArray(rows) ? rows : [];
    }

    const saveRows = (rows) => {
        storageSet(STORAGE_ROWS, rows);
    }

    const loadOverrides = () => {
        const overrides = storageGet(STORAGE_OVERRIDES, {});
        return overrides && typeof overrides === "object" ? overrides : {};
    }

    const loadClaims = () => {
        const claims = storageGet(STORAGE_CLAIMS, {});
        return claims && typeof claims === "object" ? claims : {};
    }

    const saveClaims = (claims) => {
        storageSet(STORAGE_CLAIMS, claims || {});
    }

    const claimNextHandle = (slot) => {
        const state = loadState();
        const handles = state.handles || [];
        const enriched = new Set(state.enrichedHandles || []);
        const claims = loadClaims();
        for (const handle of Object.keys(claims)) {
            if (Number(claims[handle]) === slot && !enriched.has(handle)) {
                return handle;
            }
        }
        const taken = new Set(enriched);
        for (const handle of Object.keys(claims)) {
            taken.add(handle);
        }
        const next = handles.find((handle) => !taken.has(handle));
        if (!next) {
            return "";
        }
        claims[next] = slot;
        saveClaims(claims);
        const verified = loadClaims();
        if (Number(verified[next]) !== slot) {
            return claimNextHandle(slot);
        }
        return next;
    }

    const releaseClaim = (handle) => {
        const claims = loadClaims();
        delete claims[handle];
        saveClaims(claims);
    }

    const saveOverrides = (overrides) => {
        storageSet(STORAGE_OVERRIDES, overrides);
    }

    const upsertRow = (row) => {
        const rows = loadRows();
        const index = rows.findIndex((item) => item.handle === row.handle);
        if (index >= 0) {
            rows[index] = Object.assign({}, rows[index], row);
        } else {
            rows.push(row);
        }
        saveRows(rows);
        return rows;
    }

    const applyClassification = (row) => {
        const overrides = loadOverrides();
        const classified = classifyAccount(row, overrides[row.handle]);
        row.category = classified.category;
        row.needs_review = classified.needs_review;
        return row;
    }

    let navigatingTo = "";
    let navigatingAt = 0;

    const navigateTo = (path) => {
        if (isFixtureHost()) {
            root.history.pushState({}, "", path);
            root.dispatchEvent(new Event("ifc:navigate"));
            return;
        }
        if (!isCurrentWorker()) {
            return;
        }
        if (navigatingTo === path && Date.now() - navigatingAt < 8000) {
            return;
        }
        navigatingTo = path;
        navigatingAt = Date.now();
        const slot = workerSlot();
        const run = loadState().runId || Date.now();
        logVerbose("network", {
            method: "GET",
            url: safeUrl("https://www.instagram.com" + path),
            type: "document",
            status: null,
            ms: 0,
        });
        pageWindow().location.assign(`https://www.instagram.com${path}?ifc_worker=1&ifc_slot=${slot}&ifc_run=${run}#ifc_worker=1&ifc_slot=${slot}&ifc_run=${run}`);
    }

    const dismissUnrelatedDialogs = () => {
        const dialogs = pageRoot().querySelectorAll('[role="dialog"]');
        for (const dialog of dialogs) {
            const text = dialog.innerText || "";
            if (/following/i.test(text) && collectHandlesFrom(dialog, "").length) {
                continue;
            }
            const buttons = dialog.querySelectorAll("button, [role='button']");
            for (const button of buttons) {
                const label = (button.innerText || button.getAttribute("aria-label") || "").trim();
                if (/^(not now|close|dismiss)$/i.test(label)) {
                    button.click();
                }
            }
        }
    }

    const expectedFollowingCount = () => {
        const doc = pageRoot();
        const panel = doc.getElementById(PANEL_ID);
        const scope = doc.querySelector("main") || doc.body;
        const nodes = scope.querySelectorAll("a, button, span, div");
        for (const node of nodes) {
            if (panel && panel.contains(node)) {
                continue;
            }
            const text = (node.innerText || "").replace(/\s+/g, " ").trim();
            if (looksLikeFollowingControl(text)) {
                return parseCompactCount(text);
            }
        }
        const header = scope.querySelector("header") || scope;
        const headerText = panel && header.contains(panel) ? "" : header.innerText || "";
        return followingCountFromText(headerText);
    }

    const clickableControl = (node) => {
        return node.closest("a, button, [role='link'], [role='button']") || node;
    }

    const nodeDepth = (node) => {
        let depth = 0;
        let walk = node;
        while (walk) {
            depth += 1;
            walk = walk.parentElement;
        }
        return depth;
    }

    const findFollowingControl = (owner) => {
        const doc = pageRoot();
        const expected = "/" + owner + "/following/";
        const links = doc.querySelectorAll("a[href]");
        for (const link of links) {
            const href = link.getAttribute("href") || "";
            if (href === expected || href.endsWith(expected)) {
                return link;
            }
        }
        const scopes = [doc.querySelector("header"), doc.querySelector("main"), doc.body];
        for (const scope of scopes) {
            if (!scope) {
                continue;
            }
            let best = null;
            let bestDepth = -1;
            const candidates = scope.querySelectorAll("a, button, [role='link'], [role='button'], span, div");
            for (const node of candidates) {
                const text = (node.innerText || node.getAttribute("aria-label") || "").replace(/\s+/g, " ").trim();
                if (!looksLikeFollowingControl(text)) {
                    continue;
                }
                const depth = nodeDepth(node);
                if (depth >= bestDepth) {
                    best = node;
                    bestDepth = depth;
                }
            }
            if (best) {
                return best;
            }
        }
        return null;
    }

    const pressControl = (node) => {
        if (!node) {
            return;
        }
        const win = pageWindow();
        const opts = { bubbles: true, cancelable: true, view: win, composed: true };
        node.dispatchEvent(new MouseEvent("pointerdown", opts));
        node.dispatchEvent(new MouseEvent("mousedown", opts));
        node.dispatchEvent(new MouseEvent("pointerup", opts));
        node.dispatchEvent(new MouseEvent("mouseup", opts));
        node.dispatchEvent(new MouseEvent("click", opts));
        if (typeof node.click === "function") {
            node.click();
        }
    }

    const visibleDialog = () => {
        const dialogs = pageRoot().querySelectorAll('[role="dialog"], [aria-modal="true"]');
        for (const dialog of dialogs) {
            const style = pageWindow().getComputedStyle(dialog);
            if (style.display !== "none" && style.visibility !== "hidden") {
                return dialog;
            }
        }
        return null;
    }

    const followingDialog = () => {
        const doc = pageRoot();
        const dialogs = doc.querySelectorAll('[role="dialog"], [aria-modal="true"]');
        let best = null;
        let bestCount = -1;
        for (const dialog of dialogs) {
            const style = pageWindow().getComputedStyle(dialog);
            if (style.display === "none" || style.visibility === "hidden") {
                continue;
            }
            const text = dialog.innerText || "";
            const count = collectHandlesFrom(dialog, "").length;
            if ((/following/i.test(text) || count) && count >= bestCount) {
                best = dialog;
                bestCount = count;
            }
        }
        if (best) {
            return best;
        }
        const search = doc.querySelector('input[placeholder*="Search" i], input[aria-label*="Search" i]');
        if (search) {
            let rootNode = search.closest('[role="dialog"], [aria-modal="true"]') || search.parentElement;
            while (rootNode && collectHandlesFrom(rootNode, "").length < 1 && rootNode !== doc.body) {
                rootNode = rootNode.parentElement;
            }
            if (rootNode && collectHandlesFrom(rootNode, "").length) {
                return rootNode;
            }
        }
        return null;
    }

    const openFollowingList = async (owner) => {
        const control = findFollowingControl(owner);
        if (!control) {
            return false;
        }
        const chain = [];
        let node = control;
        while (node && chain.length < 6) {
            chain.push(node);
            node = node.parentElement;
        }
        const clickable = clickableControl(control);
        if (clickable && chain.indexOf(clickable) < 0) {
            chain.unshift(clickable);
        }
        for (const item of chain) {
            pressControl(item);
            if (await waitFor(() => Boolean(followingDialog()), 2500)) {
                return true;
            }
        }
        return Boolean(followingDialog());
    }

    const nodeCanScroll = (node) => {
        if (!node || node === pageRoot().documentElement) {
            return false;
        }
        const max = node.scrollHeight - node.clientHeight;
        if (max <= 8) {
            return false;
        }
        const before = node.scrollTop;
        const probe = before > 0 ? before - 1 : Math.min(1, max);
        node.scrollTop = probe;
        const moved = node.scrollTop !== before;
        node.scrollTop = before;
        return moved;
    }

    const followingScrollers = (dialog) => {
        const found = [];
        const seen = new Set();
        const consider = (node) => {
            if (!node || seen.has(node)) {
                return;
            }
            seen.add(node);
            if (nodeCanScroll(node)) {
                found.push(node);
            }
        }
        if (!dialog) {
            return found;
        }
        const overflowNodes = dialog.querySelectorAll('[style*="overflow"]');
        for (const node of overflowNodes) {
            consider(node.parentElement);
            consider(node);
        }
        const link = Array.from(dialog.querySelectorAll("a[href]")).find((anchor) => parseHandleFromHref(anchor.getAttribute("href")));
        let node = link || dialog;
        while (node && node !== pageRoot().body) {
            consider(node);
            node = node.parentElement;
        }
        for (const child of dialog.querySelectorAll("*")) {
            consider(child);
        }
        found.sort((left, right) => {
            const leftLinks = left.querySelectorAll("a[href]").length;
            const rightLinks = right.querySelectorAll("a[href]").length;
            return rightLinks - leftLinks;
        });
        return found;
    }

    const findScroller = (dialog) => {
        const scrollers = followingScrollers(dialog);
        return scrollers[0] || dialog;
    }

    const followingScroller = (dialog) => {
        return findScroller(dialog);
    }

    const moveScroller = (scroller, nudge) => {
        if (!scroller) {
            return false;
        }
        const before = scroller.scrollTop;
        if (nudge && scroller.clientHeight) {
            scroller.scrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight * 2);
        }
        const step = Math.max((scroller.clientHeight || 240) - 32, 160);
        scroller.scrollTop = Math.min(scroller.scrollHeight, scroller.scrollTop + step);
        if (scroller.scrollTop <= before) {
            scroller.scrollTop = scroller.scrollHeight;
        }
        try {
            if (typeof scroller.scrollTo === "function") {
                scroller.scrollTo(0, scroller.scrollHeight);
            }
        } catch (err) {
            // Some nodes reject scrollTo.
        }
        scroller.dispatchEvent(new Event("scroll", { bubbles: true }));
        return scroller.scrollTop !== before || scroller.scrollTop > 0;
    }

    const scrollFollowingList = (dialog, nudge) => {
        if (!dialog) {
            return;
        }
        const scrollers = followingScrollers(dialog);
        let moved = false;
        for (const scroller of scrollers) {
            if (moveScroller(scroller, nudge)) {
                moved = true;
            }
        }
        const links = Array.from(dialog.querySelectorAll("a[href]")).filter((link) => parseHandleFromHref(link.getAttribute("href")));
        const last = links[links.length - 1];
        if (last && typeof last.scrollIntoView === "function") {
            last.scrollIntoView({ block: "end", inline: "nearest" });
        }
        notifyFollowingSentinels(dialog);
        try {
            const Wheel = pageWindow().WheelEvent;
            const target = scrollers[0] || last || dialog;
            if (typeof Wheel === "function") {
                target.dispatchEvent(new Wheel("wheel", { deltaY: 1800, bubbles: true, cancelable: true }));
            }
        } catch (err) {
            // Some pages reject constructed wheel events.
        }
    }

    const followingRowRoot = (link, dialog) => {
        let best = link;
        let node = link;
        while (node && node.parentElement && node.parentElement !== dialog) {
            const parent = node.parentElement;
            const handles = new Set();
            const anchors = parent.querySelectorAll("a[href]");
            for (const anchor of anchors) {
                const handle = parseHandleFromHref(anchor.getAttribute("href"));
                if (handle) {
                    handles.add(handle);
                }
            }
            if (handles.size > 1) {
                break;
            }
            best = parent;
            node = parent;
        }
        return best;
    }

    const rowName = (link, handle) => {
        const dialog = link.closest('[role="dialog"], [aria-modal="true"]');
        const row = followingRowRoot(link, dialog);
        const spans = row.querySelectorAll ? row.querySelectorAll("span") : [];
        for (const span of spans) {
            const text = String(span.textContent || "").trim();
            if (!text || text.toLowerCase() === String(handle || "").toLowerCase()) {
                continue;
            }
            if (/^(follow|following|requested|remove|follow back|verified)$/i.test(text)) {
                continue;
            }
            const name = usableDisplayName(text, handle);
            if (name && name.length <= 80) {
                return name;
            }
        }
        return nameFromFollowingText(handle, row.innerText || link.innerText || "");
    }

    const rowVerified = (link, handle) => {
        const dialog = link.closest('[role="dialog"], [aria-modal="true"]');
        const row = followingRowRoot(link, dialog);
        return nodeLooksVerified(row) || textLooksVerified(row.innerText || link.innerText || "");
    }

    const collectHandlesFrom = (rootNode, owner) => {
        const found = [];
        const seen = new Set();
        const links = rootNode.querySelectorAll("a[href]");
        for (const link of links) {
            const handle = parseHandleFromHref(link.getAttribute("href"));
            if (!handle || handle === owner || seen.has(handle)) {
                continue;
            }
            seen.add(handle);
            found.push({
                handle,
                name: rowName(link, handle),
                verified: rowVerified(link, handle),
            });
        }
        return found;
    }

    const headerRoot = () => {
        const doc = pageRoot();
        const panel = doc.getElementById(PANEL_ID);
        const main = doc.querySelector("main");
        if (main && (!panel || !panel.contains(main))) {
            return main;
        }
        const header = doc.querySelector("header");
        if (header && (!panel || !panel.contains(header))) {
            return header;
        }
        return doc.body;
    }

    const headerTextWithoutPanel = (header) => {
        let text = (header && header.innerText) || "";
        const panel = pageRoot().getElementById(PANEL_ID);
        if (panel && header && header.contains(panel) && panel.innerText) {
            text = text.split(panel.innerText).join(" ");
        }
        return text;
    }

    const readProfile = (expectedHandle) => {
        const header = headerRoot();
        const headings = Array.from(header.querySelectorAll("h1, h2"));
        const headingNode = headings.find((node) => !node.closest("#" + PANEL_ID));
        const heading = headingNode;
        const categoryNode = header.querySelector("[data-ifc-category]");
        const locationNode = header.querySelector("[data-ifc-location], a[href*='maps.google'], a[href*='maps.apple'], a[href*='/maps'], a[href*='/explore/locations/']");
        const bioNode = header.querySelector("[data-ifc-bio]");
        const headerText = headerTextWithoutPanel(header);
        return parseProfileHeader({
            handle: expectedHandle || pathHandle() || "",
            heading: heading ? heading.innerText.trim() : "",
            headerText: headerText,
            professional_category: categoryNode ? categoryNode.innerText.trim() : "",
            location: locationNode ? locationNode.innerText.trim() : "",
            locationText: locationNode ? locationNode.innerText.trim() : headerText,
            bio: bioNode ? bioNode.innerText.trim() : "",
            pageText: pageText(),
            is_private: /this account is private/i.test(pageText()),
            verified: nodeLooksVerified(header) || nodeLooksVerified(headingNode),
        });
    }

    const waitFor = async (predicate, timeoutMs) => {
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
            if (predicate()) {
                return true;
            }
            await sleep(200);
        }
        return false;
    }

    let jobLock = false;
    let downloadMenuOpen = false;

    const seedRowsFromFollowing = (seen) => {
        const existing = loadRows();
        const byHandle = new Map(existing.map((row) => [row.handle, row]));
        for (const item of seen.values()) {
            const current = byHandle.get(item.handle);
            if (!current) {
                byHandle.set(item.handle, applyClassification({
                    handle: item.handle,
                    name: item.name || "",
                    category: "unknown",
                    location: "",
                    bio: "",
                    is_private: false,
                    verified: Boolean(item.verified),
                    profile_url: "https://www.instagram.com/" + item.handle + "/",
                    source: "following_list",
                    needs_review: true,
                }));
            } else if ((item.name && !current.name) || (item.verified && !current.verified)) {
                if (item.name && !current.name) {
                    current.name = item.name;
                }
                if (item.verified) {
                    current.verified = true;
                }
                byHandle.set(item.handle, applyClassification(current));
            }
        }
        saveRows(Array.from(byHandle.values()));
    }

    const collectFollowing = async (state) => {
        state = loadState();
        state.phase = "collecting_following";
        saveState(state);
        noteActivity("Opening your following list…");

        const owner = state.owner;
        dismissUnrelatedDialogs();
        if (pathHandle() !== owner) {
            noteActivity("Opening your profile…");
            navigateTo("/" + owner + "/");
            await waitFor(() => pathHandle() === owner, 15000);
            if (pathHandle() !== owner) {
                throw new Error("Could not open your profile. Open your profile and try again.");
            }
        }
        if (isUnavailable()) {
            throw new Error("Instagram says @" + owner + " is unavailable. Enter your real username and try again.");
        }

        await waitFor(() => Boolean(expectedFollowingCount()), 8000);
        const expected = expectedFollowingCount();
        state = loadState();
        const already = (state.partialHandles || []).length;
        state.progressCurrent = already;
        state.progressTotal = expected || already;
        saveState(state);
        noteActivity(expected
            ? (already
                ? "Opening the following list (" + already + "/" + expected + ")"
                : "Opening the following list (0/" + expected + ")")
            : "Opening the following list");

        let dialog = followingDialog();
        if (!dialog) {
            await waitFor(() => Boolean(findFollowingControl(owner)), 15000);
            if (!findFollowingControl(owner)) {
                throw new Error("Could not find the Following control on your profile.");
            }
            const opened = await openFollowingList(owner);
            if (!opened) {
                throw new Error("Could not open the following list. Open your profile and try again.");
            }
            dialog = followingDialog();
        }
        await waitFor(() => collectHandlesFrom(followingDialog() || dialog || root.document.createElement("div"), owner).length > 0, 8000);

        const seen = new Map();
        const savedRows = loadRows();
        state = loadState();
        for (const handle of state.partialHandles || []) {
            const saved = savedRows.find((row) => row.handle === handle);
            seen.set(handle, { handle, name: (saved && saved.name) || "", verified: Boolean(saved && saved.verified) });
        }
        let stable = 0;
        const scrollBudget = followingScrollBudget(expected, seen.size);
        for (let i = 0; i < scrollBudget; i += 1) {
            if (!isFixtureHost() && !isCurrentWorker()) {
                return;
            }
            if (loadState().phase === "paused") {
                state = loadState();
                state.partialHandles = Array.from(seen.keys());
                saveState(state);
                seedRowsFromFollowing(seen);
                return;
            }
            if (isBlocked()) {
                throw new Error("Instagram showed a login, challenge, or wait page. Collection stopped.");
            }
            dialog = followingDialog() || dialog;
            if (!dialog) {
                const reopened = await openFollowingList(owner);
                dialog = followingDialog();
                if (!reopened || !dialog) {
                    throw new Error("The following list closed before every account was collected.");
                }
            }
            const batch = collectHandlesFrom(dialog || root.document.createElement("div"), owner);
            let added = 0;
            for (const item of batch) {
                if (!seen.has(item.handle)) {
                    seen.set(item.handle, item);
                    added += 1;
                } else {
                    const current = seen.get(item.handle);
                    if ((item.name && !current.name) || (item.verified && !current.verified)) {
                        seen.set(item.handle, {
                            handle: item.handle,
                            name: item.name || current.name || "",
                            verified: Boolean(item.verified || current.verified),
                        });
                    }
                }
            }
            const catchingUp = added === 0
                && batch.length > 0
                && batch.every((item) => seen.has(item.handle))
                && seen.size > 0
                && (!expected || seen.size < expected);
            state = loadState();
            state.partialHandles = Array.from(seen.keys());
            state.progressCurrent = seen.size;
            state.progressTotal = expected || seen.size;
            state.listScrolls = i + 1;
            saveState(state);
            noteActivity(catchingUp
                ? (expected
                    ? "Catching up in the following list: " + seen.size + "/" + expected
                    : "Catching up in the following list: " + seen.size + " accounts")
                : (expected
                    ? "Scrolling the following list: " + seen.size + "/" + expected
                    : "Scrolling the following list: " + seen.size + " accounts"));
            seedRowsFromFollowing(seen);
            if (expected && seen.size >= expected) {
                break;
            }
            if (catchingUp) {
                stable = 0;
                const before = batch.map((item) => item.handle).join(",");
                scrollFollowingList(dialog, true);
                await sleep(scrollWaitMs());
                await waitFor(() => {
                    const nextDialog = followingDialog() || dialog;
                    const next = collectHandlesFrom(nextDialog || root.document.createElement("div"), owner);
                    const after = next.map((item) => item.handle).join(",");
                    return after !== before || next.some((item) => !seen.has(item.handle));
                }, tabIsHidden() ? 8000 : 5000);
                continue;
            }
            if (added === 0) {
                stable += 1;
            } else {
                stable = 0;
            }
            const shortOfExpected = expected && seen.size < expected;
            if (added === 0 && shortOfExpected) {
                noteActivity("Waiting for more following accounts: " + seen.size + "/" + expected);
            }
            if (stable >= stableScrollLimit() && !shortOfExpected) {
                break;
            }
            if (stable >= stableScrollLimit() + 80 && shortOfExpected) {
                break;
            }
            scrollFollowingList(dialog, stable > 0);
            await sleep(scrollWaitMs());
            if (shortOfExpected || added === 0) {
                await waitFor(() => {
                    const nextDialog = followingDialog() || dialog;
                    const next = collectHandlesFrom(nextDialog || root.document.createElement("div"), owner);
                    return next.some((item) => !seen.has(item.handle));
                }, shortOfExpected ? (tabIsHidden() ? 6000 : 4000) : 1200);
            }
        }

        const handles = Array.from(seen.keys());
        if (!handles.length) {
            throw new Error("No following accounts were found. Confirm you are signed in and on your own profile.");
        }
        if (expected && handles.length < expected) {
            state = loadState();
            state.partialHandles = handles;
            state.progressCurrent = handles.length;
            state.progressTotal = expected;
            saveState(state);
            throw new Error("Following list stopped at " + handles.length + "/" + expected + ". Click play to continue.");
        }
        state = loadState();
        state.handles = handles;
        state.partialHandles = handles;
        state.index = 0;
        seedRowsFromFollowing(seen);
        saveClaims({});
        if (state.mode === "fast") {
            state.progressCurrent = handles.length;
            state.progressTotal = handles.length;
            saveState(state);
            finishCollection("Done. Fast scan found " + handles.length + " accounts.");
            return;
        }
        state.phase = "enriching";
        state.enrichedHandles = [];
        state.progressCurrent = 0;
        state.progressTotal = handles.length;
        saveState(state);
        noteActivity("Following list collected: " + handles.length + " accounts. Reading profiles.");
    }

    const notifyDone = (text) => {
        try {
            if (typeof GM_notification === "function") {
                GM_notification({
                    title: "Following collector",
                    text: text,
                    timeout: 8000,
                });
            }
        } catch (err) {
            // The panel still shows the finished state.
        }
    }

    const finishCollection = (message) => {
        const state = loadState();
        if (state.phase === "done") {
            renderPanel();
            return;
        }
        const count = (state.handles || []).length || loadRows().length;
        state.phase = "done";
        state.progressCurrent = count;
        state.progressTotal = count;
        state.message = message || "Done. Download CSV or JSON.";
        saveState(state);
        notifyDone(state.message);
        renderPanel();
    }

    const completeFastScanIfReady = () => {
        const state = loadState();
        if (state.mode !== "fast" || state.phase === "done" || state.phase === "paused") {
            return false;
        }
        const handles = state.handles || [];
        const rows = loadRows();
        if (!handles.length && !rows.length) {
            return false;
        }
        if (state.phase === "enriching" || (state.phase === "collecting_following" && handles.length)) {
            finishCollection("Done. Fast scan found " + (handles.length || rows.length) + " accounts.");
            return true;
        }
        return false;
    }

    const enrichFromProfilePage = async (handle) => {
        const response = await requestText("https://www.instagram.com/" + handle + "/", { Accept: "text/html" });
        if (!response || response.status !== 200) {
            return null;
        }
        if (pageLooksUnavailable(response.text)) {
            return {
                handle,
                name: "",
                professional_category: "",
                location: "",
                bio: "",
                is_private: false,
                verified: false,
                profile_url: "https://www.instagram.com/" + handle + "/",
                source: "unavailable",
            };
        }
        return parseProfileFromHtml(handle, response.text);
    }

    let enrichProgressChain = Promise.resolve();

    const saveEnrichProgress = (total, enrichedHandles, completed) => {
        enrichProgressChain = enrichProgressChain.then(() => {
            const latest = loadState();
            latest.enrichedHandles = enrichedHandles;
            latest.index = completed;
            latest.progressCurrent = completed;
            latest.progressTotal = total;
            latest.message = latest.phase === "paused"
                ? "Paused."
                : "Reading profile details: " + completed + "/" + total;
            saveState(latest);
            renderPanel();
        });
        return enrichProgressChain;
    }

    const enrichAll = async (state) => {
        const handles = state.handles || [];
        const enriched = new Set(state.enrichedHandles || []);
        const pending = handles.filter((handle) => !enriched.has(handle));
        let cursor = 0;
        let completed = handles.length - pending.length;
        const limit = Math.min(ENRICH_CONCURRENCY, Math.max(pending.length, 1));

        const worker = async () => {
            while (true) {
                if (loadState().phase === "paused") {
                    return;
                }
                const current = cursor;
                if (current >= pending.length) {
                    return;
                }
                cursor += 1;
                const handle = pending[current];
                const fetched = await enrichFromProfilePage(handle);
                const existing = loadRows().find((row) => row.handle === handle) || {};
                const profile = fetched || {};
                const row = applyClassification({
                    handle,
                    name: preferredName(existing.name, profile.name, handle),
                    category: "unknown",
                    location: profile.location || existing.location || "",
                    bio: profile.bio || existing.bio || "",
                    is_private: Boolean(profile.is_private),
                    verified: Boolean(profile.verified || existing.verified),
                    profile_url: "https://www.instagram.com/" + handle + "/",
                    source: profile.source || existing.source || "following_list",
                    professional_category: profile.professional_category || existing.professional_category || "",
                    needs_review: true,
                });
                upsertRow(row);
                enriched.add(handle);
                completed += 1;
                await saveEnrichProgress(handles.length, Array.from(enriched), completed);
                if (loadState().phase === "paused") {
                    return;
                }
            }
        }

        state.message = "Reading profile details: " + completed + "/" + handles.length;
        state.progressCurrent = completed;
        state.progressTotal = handles.length;
        saveState(state);
        renderPanel();

        const workers = [];
        for (let i = 0; i < limit; i += 1) {
            workers.push(worker());
        }
        await Promise.all(workers);

        const latest = loadState();
        if (latest.phase === "paused") {
            return;
        }
        latest.index = handles.length;
        latest.enrichedHandles = handles.slice();
        saveState(latest);
        finishCollection("Done. Download CSV or JSON.");
    }

    const enrichCurrent = async (state) => {
        state = loadState();
        const handle = state.handles[state.index];
        if (!handle) {
            finishCollection("Done. Download CSV or JSON.");
            return;
        }
        if (pathHandle() !== handle) {
            state.progressCurrent = state.index;
            state.progressTotal = state.handles.length;
            saveState(state);
            noteActivity("Reading category and location: " + (state.index + 1) + "/" + state.handles.length);
            navigateTo("/" + handle + "/");
            return;
        }

        dismissUnrelatedDialogs();
        await waitForProfile(handle);
        if (isUnavailable()) {
            const existing = loadRows().find((row) => row.handle === handle) || {};
            upsertRow(applyClassification({
                handle,
                name: existing.name || "",
                category: "unknown",
                location: existing.location || "",
                bio: existing.bio || "",
                is_private: false,
                verified: Boolean(existing.verified),
                profile_url: "https://www.instagram.com/" + handle + "/",
                source: "unavailable",
                needs_review: true,
            }));
            state.index += 1;
            state.progressCurrent = state.index;
            state.progressTotal = state.handles.length;
            saveState(state);
            noteActivity("Skipped unavailable @" + handle + " (" + state.index + "/" + state.handles.length + ")");
            if (state.index >= state.handles.length) {
                finishCollection("Done. Download CSV or JSON.");
                return;
            }
            await sleep(jitterDelay());
            if (loadState().phase === "paused") {
                return;
            }
            navigateTo("/" + state.handles[state.index] + "/");
            return;
        }

        const existing = loadRows().find((row) => row.handle === handle) || {};
        const profile = readProfile(handle);
        if (!profile.name || !profile.professional_category || !profile.location || !profile.verified) {
            const fromHtml = parseProfileFromHtml(handle, pageRoot().documentElement ? pageRoot().documentElement.innerHTML : "");
            if (fromHtml) {
                profile.name = profile.name || fromHtml.name;
                profile.professional_category = profile.professional_category || fromHtml.professional_category;
                profile.location = profile.location || fromHtml.location;
                profile.bio = profile.bio || fromHtml.bio;
                profile.verified = Boolean(profile.verified || fromHtml.verified);
            }
        }
        const row = applyClassification(Object.assign({
            handle,
            name: existing.name || "",
            location: existing.location || "",
            bio: existing.bio || "",
            is_private: false,
            verified: Boolean(existing.verified),
            profile_url: "https://www.instagram.com/" + handle + "/",
            source: "profile",
        }, profile, {
            name: profile.name || existing.name || "",
            location: profile.location || existing.location || "",
            bio: profile.bio || existing.bio || "",
            verified: Boolean(profile.verified || existing.verified),
        }));
        upsertRow(row);

        state.index += 1;
        state.progressCurrent = state.index;
        state.progressTotal = state.handles.length;
        saveState(state);
        noteActivity("Saved @" + handle + " (" + state.index + "/" + state.handles.length + ")");

        if (state.index >= state.handles.length) {
            finishCollection("Done. Download CSV or JSON.");
            return;
        }

        await sleep(jitterDelay());
        if (loadState().phase === "paused") {
            return;
        }
        navigateTo("/" + state.handles[state.index] + "/");
    }

    const saveLoadedProfile = async (handle) => {
        if (isUnavailable()) {
            const existing = loadRows().find((row) => row.handle === handle) || {};
            upsertRow(applyClassification({
                handle,
                name: existing.name || "",
                category: "unknown",
                location: existing.location || "",
                bio: existing.bio || "",
                is_private: false,
                verified: Boolean(existing.verified),
                profile_url: "https://www.instagram.com/" + handle + "/",
                source: "unavailable",
                needs_review: true,
            }));
            return;
        }
        const existing = loadRows().find((row) => row.handle === handle) || {};
        const profile = readProfile(handle);
        if (!profile.name || !profile.professional_category || !profile.location || !profile.verified) {
            const fromHtml = parseProfileFromHtml(handle, pageRoot().documentElement ? pageRoot().documentElement.innerHTML : "");
            if (fromHtml) {
                profile.name = profile.name || fromHtml.name;
                profile.professional_category = profile.professional_category || fromHtml.professional_category;
                profile.location = profile.location || fromHtml.location;
                profile.bio = profile.bio || fromHtml.bio;
                profile.verified = Boolean(profile.verified || fromHtml.verified);
            }
        }
        upsertRow(applyClassification(Object.assign({
            handle,
            name: existing.name || "",
            location: existing.location || "",
            bio: existing.bio || "",
            is_private: false,
            verified: Boolean(existing.verified),
            profile_url: "https://www.instagram.com/" + handle + "/",
            source: "profile",
        }, profile, {
            name: profile.name || existing.name || "",
            location: profile.location || existing.location || "",
            bio: profile.bio || existing.bio || "",
            verified: Boolean(profile.verified || existing.verified),
        })));
    }

    const profileReady = (handle) => {
        if (isUnavailable() || /this account is private/i.test(pageText())) {
            return true;
        }
        const profile = readProfile(handle);
        if (profile.professional_category || profile.location || profile.bio || profile.name) {
            return true;
        }
        return pathHandle() === handle && /\b(posts|followers|following)\b/i.test(pageText());
    }

    const waitForProfile = async (handle) => {
        noteActivity(`Waiting for @${handle} to load.`);
        const ready = await waitFor(() => profileReady(handle), 4500);
        if (!ready && isBlocked()) {
            throw new Error("Instagram showed a login, challenge, or wait page. Collection stopped.");
        }
    }

    const markEnriched = (handle) => {
        const latest = loadState();
        const enriched = new Set(latest.enrichedHandles || []);
        enriched.add(handle);
        latest.enrichedHandles = Array.from(enriched);
        latest.progressCurrent = latest.enrichedHandles.length;
        latest.progressTotal = (latest.handles || []).length;
        latest.index = latest.enrichedHandles.length;
        if (latest.enrichedHandles.length >= latest.progressTotal && latest.progressTotal > 0) {
            saveState(latest);
            finishCollection("Done. Download CSV or JSON.");
            return loadState();
        }
        latest.message = "Reading category and location: " + latest.progressCurrent + "/" + latest.progressTotal;
        saveState(latest);
        renderPanel();
        return latest;
    }

    const enrichSlot = async () => {
        const slot = workerSlot();
        const handle = claimNextHandle(slot);
        if (!handle) {
            const state = loadState();
            if ((state.enrichedHandles || []).length >= (state.handles || []).length && (state.handles || []).length) {
                finishCollection("Done. Download CSV or JSON.");
            }
            return;
        }
        if (pathHandle() !== handle) {
            const state = loadState();
            noteActivity("Tab " + (slot + 1) + " opening @" + handle + " (" + ((state.enrichedHandles || []).length) + "/" + (state.handles || []).length + ")");
            navigateTo("/" + handle + "/");
            return;
        }
        dismissUnrelatedDialogs();
        await waitForProfile(handle);
        if (loadState().phase === "paused") {
            return;
        }
        await saveLoadedProfile(handle);
        const latest = markEnriched(handle);
        releaseClaim(handle);
        noteActivity("Tab " + (slot + 1) + " saved @" + handle + " (" + latest.progressCurrent + "/" + latest.progressTotal + ")");
        if (latest.phase !== "enriching") {
            return;
        }
        await sleep(jitterDelay());
        if (loadState().phase === "paused") {
            return;
        }
        const nextHandle = claimNextHandle(slot);
        if (nextHandle) {
            navigateTo("/" + nextHandle + "/");
        }
    }

    const runJob = async () => {
        if (jobLock) {
            return;
        }
        const state = loadState();
        if (state.phase !== "collecting_following" && state.phase !== "enriching") {
            return;
        }
        jobLock = true;
        try {
            if (!isFixtureHost() && (!isCurrentWorker() || workerSlot() < 0)) {
                return;
            }
            if (isBlocked()) {
                throw new Error("Instagram showed a login, challenge, or wait page. Collection stopped.");
            }
            if (state.phase === "collecting_following") {
                if (!isFixtureHost() && workerSlot() !== 0) {
                    return;
                }
                await collectFollowing(state);
            }
            const next = loadState();
            if (next.phase === "enriching") {
                if (isFixtureHost()) {
                    await enrichCurrent(next);
                } else {
                    await enrichSlot();
                }
            }
        } catch (err) {
            if (!isFixtureHost() && !isCurrentWorker()) {
                return;
            }
            const failed = loadState();
            failed.phase = "error";
            failed.message = err && err.message ? err.message : String(err);
            failed.log = (failed.log || []).concat([new Date().toLocaleTimeString() + "  " + failed.message]).slice(-10);
            failed.heartbeatAt = Date.now();
            saveState(failed);
            renderPanel();
        } finally {
            jobLock = false;
        }
    }

    const downloadFile = (filename, contents, type) => {
        const blob = new Blob([contents], { type: type });
        const url = URL.createObjectURL(blob);
        const link = root.document.createElement("a");
        link.href = url;
        link.download = filename;
        root.document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
    }

    const exportStamp = () => {
        return new Date().toISOString().slice(0, 10);
    }

    const importOfficialExport = (file) => {
        const reader = new FileReader();
        reader.onload = () => {
            const accounts = parseFollowingExport(reader.result);
            if (!accounts.length) {
                const failed = loadState();
                failed.phase = "error";
                failed.message = "That file did not contain a following list. Choose Instagram's following.json, not the followers file.";
                saveState(failed);
                renderPanel();
                return;
            }
            saveRows(accounts.map((account) => applyClassification({
                handle: account.handle,
                name: account.name || "",
                category: "unknown",
                location: "",
                bio: "",
                is_private: false,
                profile_url: "https://www.instagram.com/" + account.handle + "/",
                source: "instagram_export",
                needs_review: true,
            })));
            saveClaims({});
            const state = defaultState();
            state.phase = "done";
            state.mode = "fast";
            state.owner = loadState().owner || signedInUsername || "";
            state.handles = accounts.map((account) => account.handle);
            state.partialHandles = state.handles.slice();
            state.progressCurrent = accounts.length;
            state.progressTotal = accounts.length;
            state.message = "Imported " + accounts.length + " followed accounts. Category and location are not in Instagram's export.";
            saveState(state);
            notifyDone(state.message);
            renderPanel();
        };
        reader.onerror = () => {
            const failed = loadState();
            failed.phase = "error";
            failed.message = "Could not read that export file.";
            saveState(failed);
            renderPanel();
        };
        reader.readAsText(file);
    }

    const startCollection = async (mode) => {
        const ownerInput = root.document.getElementById("ifc-owner");
        const typed = ((ownerInput && ownerInput.value) || "").trim().replace(/^@/, "");
        let signedIn = detectOwnUsername();
        let owner = resolveCollectionOwner(signedIn, typed);
        if (!parseHandleFromHref("/" + owner + "/")) {
            signedIn = await resolveOwnUsername();
            owner = resolveCollectionOwner(signedIn, typed);
        }
        if (ownerInput && owner) {
            ownerInput.value = owner;
        }
        if (!parseHandleFromHref("/" + owner + "/")) {
            closeWorkerTabs();
            const state = loadState();
            state.phase = "error";
            state.message = "Could not detect the signed-in username. Type it in the panel.";
            saveState(state);
            renderPanel();
            return;
        }
        saveRows([]);
        saveClaims({});
        saveVerbose([]);
        const state = defaultState();
        state.phase = "collecting_following";
        state.owner = owner;
        state.mode = mode === "fast" ? "fast" : "full";
        state.startedAt = Date.now();
        state.heartbeatAt = Date.now();
        state.runId = Date.now();
        state.message = state.mode === "fast"
            ? "Starting fast scan for @" + owner
            : "Starting collection for @" + owner;
        saveState(state);
        renderPanel();
        if (!isFixtureHost()) {
            releasePanelTab();
            noteActivity("Opening a background tab to collect your following list.");
            if (!openListWorker(owner)) {
                const failed = loadState();
                failed.phase = "error";
                failed.message = "Could not open a background collector tab. Enable Tampermonkey and try again.";
                saveState(failed);
                renderPanel();
            }
            return;
        }
        runJob();
    }

    const pauseCollection = () => {
        const state = loadState();
        if (state.phase === "collecting_following" || state.phase === "enriching") {
            state.phase = "paused";
            saveState(state);
            noteActivity("Paused.");
        }
    }

    const resumeCollection = () => {
        const state = loadState();
        const stalledBusy = (state.phase === "collecting_following" || state.phase === "enriching")
            && state.progressAt
            && Date.now() - state.progressAt >= STALL_MS;
        if (state.phase === "paused" || state.phase === "error" || stalledBusy) {
            const enriched = (state.enrichedHandles || []).length;
            if (state.mode === "fast" && state.handles.length) {
                finishCollection("Done. Fast scan found " + state.handles.length + " accounts.");
                return;
            }
            if (state.mode !== "fast" && state.handles.length && enriched < state.handles.length) {
                state.phase = "enriching";
            } else {
                state.phase = "collecting_following";
            }
            state.message = "Resuming…";
            state.progressAt = Date.now();
            const reuseWorker = !isFixtureHost() && workerLooksAlive(state);
            if (!reuseWorker) {
                state.runId = Date.now();
            }
            saveState(state);
            renderPanel();
            if (!isFixtureHost()) {
                releasePanelTab();
                if (reuseWorker) {
                    noteActivity("Resuming in the open collector tab.");
                    return;
                }
                const opened = openListWorker(state.owner);
                if (!opened) {
                    const failed = loadState();
                    failed.phase = "error";
                    failed.message = "Could not open a background collector tab. Enable Tampermonkey and try again.";
                    saveState(failed);
                    renderPanel();
                } else {
                    noteActivity("Resume opened the background collector tab again.");
                }
                return;
            }
            runJob();
        }
    }

    const setOverride = (handle, category) => {
        const overrides = loadOverrides();
        if (!category || category === "auto") {
            delete overrides[handle];
        } else {
            overrides[handle] = category;
        }
        saveOverrides(overrides);
        const rows = loadRows().map((row) => {
            if (row.handle !== handle) {
                return row;
            }
            return applyClassification(Object.assign({}, row));
        });
        saveRows(rows);
        renderPanel();
    }

    const panelStyles = () => `
        #${PANEL_ID}{position:fixed;right:18px;bottom:18px;z-index:2147483646;width:420px;max-height:min(78vh,720px);
        display:flex;flex-direction:column;overflow:hidden;background:#11141a;color:#f4f6fb;border:1px solid #2a3140;
        border-radius:18px;font:13px/1.45 "Segoe UI",system-ui,sans-serif;box-shadow:0 18px 40px rgba(0,0,0,.45)}
        #${PANEL_ID}.ifc-collapsed{width:auto;background:transparent;border:0;box-shadow:none}
        #${PANEL_ID} .ifc-shell{display:flex;flex-direction:column;min-height:0;max-height:inherit;flex:1}
        #${PANEL_ID} header{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid #2a3140;background:#161b24}
        #${PANEL_ID} .ifc-header-actions{display:flex;gap:6px;flex-shrink:0}
        #${PANEL_ID} h2{margin:0;font-size:15px;font-weight:700;letter-spacing:.01em}
        #${PANEL_ID} .ifc-version{margin-left:6px;color:#9aa6bb;font-size:12px;font-weight:600}
        #${PANEL_ID} .ifc-body{padding:14px 16px;overflow:auto;flex:1;min-height:0}
        #${PANEL_ID} footer{display:flex;flex-wrap:wrap;gap:6px;padding:12px 16px;border-top:1px solid #2a3140;background:#161b24}
        #${PANEL_ID} button,#${PANEL_ID} select,#${PANEL_ID} input{font:inherit}
        #${PANEL_ID} button{margin:0;padding:7px 10px;border:0;border-radius:999px;background:#4f8cff;color:#fff;cursor:pointer}
        #${PANEL_ID} button.secondary{background:#262d3a;color:#f4f6fb}
        #${PANEL_ID} button:disabled{opacity:.55;cursor:default}
        #${PANEL_ID} input,#${PANEL_ID} select{background:#0d1016;color:#f4f6fb;border:1px solid #3a4354;border-radius:10px;padding:6px 8px}
        #${PANEL_ID} input{width:100%;box-sizing:border-box;margin-top:4px}
        #${PANEL_ID} .ifc-status{margin:0 0 8px;color:#f4f6fb;font-weight:600}
        #${PANEL_ID} .ifc-log,#${PANEL_ID} .ifc-verbose{margin:0 0 10px;padding:8px 10px;background:#0d1016;border:1px solid #2a3140;border-radius:12px;color:#c9d2e3;font-size:12px;white-space:pre-wrap;overflow:auto}
        #${PANEL_ID} .ifc-log{max-height:96px}
        #${PANEL_ID} .ifc-verbose-wrap{position:relative;margin:0 0 10px}
        #${PANEL_ID} .ifc-verbose-wrap[hidden]{display:none}
        #${PANEL_ID} .ifc-verbose{max-height:140px;margin:0;padding:8px 58px 8px 10px;font-size:11px}
        #${PANEL_ID} .ifc-verbose-download,#${PANEL_ID} .ifc-verbose-copy{position:absolute;top:6px;width:24px;height:24px;padding:0;border-radius:8px;background:#262d3a;color:#f4f6fb;display:flex;align-items:center;justify-content:center}
        #${PANEL_ID} .ifc-verbose-download{right:34px}
        #${PANEL_ID} .ifc-verbose-copy{right:6px}
        #${PANEL_ID} .ifc-verbose-download svg,#${PANEL_ID} .ifc-verbose-copy svg,#${PANEL_ID} .ifc-playpause svg,#${PANEL_ID} .ifc-done-btn svg{width:14px;height:14px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
        #${PANEL_ID} .ifc-verbose-copy.ifc-copied{background:#1f6b45}
        #${PANEL_ID} .ifc-verbose-copy.ifc-copy-failed{background:#7a2e2e}
        #${PANEL_ID} .ifc-ring{position:relative;width:76px;height:76px;padding:0;border:1px solid #2a3140;border-radius:50%;background:#11141a;color:#f4f6fb;box-shadow:0 14px 32px rgba(0,0,0,.45);cursor:pointer}
        #${PANEL_ID} .ifc-ring svg{width:76px;height:76px;transform:rotate(-90deg)}
        #${PANEL_ID} .ifc-ring circle{fill:none;stroke-width:3.5}
        #${PANEL_ID} .ifc-ring .ifc-ring-bg{stroke:#2a3140}
        #${PANEL_ID} .ifc-ring .ifc-ring-fg{stroke:#4f8cff;stroke-linecap:round}
        #${PANEL_ID} .ifc-ring span{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:13px;font-weight:700}
        #${PANEL_ID} .ifc-progress-row{display:flex;align-items:center;gap:8px;margin:0 0 10px}
        #${PANEL_ID} .ifc-progress{flex:1;height:8px;background:#262d3a;border-radius:99px;overflow:hidden;margin:0}
        #${PANEL_ID} .ifc-progress>span{display:block;height:100%;background:linear-gradient(90deg,#4f8cff,#7aa7ff);width:0}
        #${PANEL_ID} .ifc-playpause{width:28px;height:28px;padding:0;border-radius:50%;background:#262d3a;color:#f4f6fb;display:flex;align-items:center;justify-content:center;flex-shrink:0}
        #${PANEL_ID} .ifc-playpause[hidden]{display:none}
        #${PANEL_ID} .ifc-done{display:flex;align-items:center;gap:8px;margin:0 0 10px}
        #${PANEL_ID} .ifc-done[hidden]{display:none}
        #${PANEL_ID} .ifc-done p{margin:0;flex:1;font-weight:600}
        #${PANEL_ID} .ifc-done-btn{width:32px;height:32px;padding:0;border-radius:10px;background:#262d3a;color:#f4f6fb;display:flex;align-items:center;justify-content:center}
        #${PANEL_ID} .ifc-done-btn[hidden]{display:none}
        #${PANEL_ID} .ifc-done-btn svg{width:18px;height:18px}
        #${PANEL_ID} .ifc-download{position:relative;margin-left:auto}
        #${PANEL_ID} .ifc-download[hidden]{display:none}
        #${PANEL_ID} .ifc-download-menu{position:absolute;right:0;bottom:calc(100% + 6px);min-width:88px;padding:6px;background:#161b24;border:1px solid #2a3140;border-radius:12px;box-shadow:0 10px 24px rgba(0,0,0,.4);display:flex;flex-direction:column;gap:4px;z-index:2}
        #${PANEL_ID} .ifc-download-menu[hidden]{display:none}
        #${PANEL_ID} .ifc-download-menu button{width:100%;border-radius:8px;background:#262d3a;color:#f4f6fb;text-align:left}
        #${PANEL_ID} .ifc-summary{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 10px}
        #${PANEL_ID} .ifc-chip{background:#1c2330;border-radius:999px;padding:3px 8px;color:#d5dbe8;font-size:12px}
        #${PANEL_ID} .ifc-list{max-height:240px;overflow:auto;border:1px solid #2a3140;border-radius:12px}
        #${PANEL_ID} table{width:100%;border-collapse:collapse}
        #${PANEL_ID} th{position:sticky;top:0;background:#1a2130;color:#9aa6bb;font-weight:600;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
        #${PANEL_ID} td,#${PANEL_ID} th{border-bottom:1px solid #2a3140;padding:8px;text-align:left;vertical-align:top}
        #${PANEL_ID} .ifc-handle{color:#9cc2ff}
        #${PANEL_ID} .ifc-note{color:#9aa6bb;font-size:12px}
        #${PANEL_ID} .ifc-empty{color:#6d778a}
    `

    const ensureStyles = () => {
        let style = root.document.getElementById("ifc-style");
        if (!style) {
            style = root.document.createElement("style");
            style.id = "ifc-style";
            root.document.documentElement.appendChild(style);
        }
        style.textContent = panelStyles();
    }

    const formatVerboseLine = (entry) => {
        if (!entry) {
            return "";
        }
        if (entry.kind === "network") {
            const slot = entry.slot == null ? "-" : Number(entry.slot) + 1;
            const status = entry.status == null ? "-" : entry.status;
            const ms = entry.ms == null ? "-" : `${entry.ms}ms`;
            return `${entry.time || ""} tab ${slot} ${entry.method || "GET"} ${status} ${ms} ${entry.type || "request"} ${entry.url || ""}`;
        }
        return `${entry.time || ""} step ${entry.text || ""}`;
    }

    const escapeHtml = (value) => String(value || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    const panelMetrics = () => {
        const state = loadState();
        const rows = sortRows(loadRows());
        const fixtureOwner = pageRoot().documentElement.getAttribute("data-ifc-owner");
        const signedIn = fixtureOwner || usernameFromPageScripts() || signedInUsername || detectOwnUsername();
        const owner = fixtureOwner || signedIn || state.owner;
        const busy = state.phase === "collecting_following" || state.phase === "enriching";
        const progressTotal = Number(state.progressTotal) || 0;
        const progressCurrent = Number(state.progressCurrent) || 0;
        const progressWidth = state.phase === "done" && (state.handles || []).length
            ? 100
            : (progressTotal
                ? Math.max(0, Math.min(100, Math.round((progressCurrent / progressTotal) * 100)))
                : (busy ? 8 : 0));
        return {
            state,
            rows,
            owner,
            busy,
            progressTotal,
            progressCurrent,
            progressWidth,
            namedCount: rows.filter((row) => row.name).length,
            locatedCount: rows.filter((row) => row.location).length,
            labeledCount: rows.filter((row) => row.category && row.category !== "unknown").length,
            heartbeatAge: state.heartbeatAt ? Math.max(0, Math.round((Date.now() - state.heartbeatAt) / 1000)) : null,
            progressAge: state.progressAt ? Math.max(0, Math.round((Date.now() - state.progressAt) / 1000)) : null,
            activeHandles: Object.keys(loadClaims()),
            ui: loadUi(),
        };
    }

    const bindPanel = (panel) => {
        if (panel.dataset.bound === "1") {
            return;
        }
        panel.dataset.bound = "1";
        const importInput = panel.querySelector("[data-ifc-action='import-file']");
        if (importInput) {
            importInput.addEventListener("change", () => {
                const file = importInput.files && importInput.files[0];
                if (file) {
                    importOfficialExport(file);
                }
            });
        }
        panel.addEventListener("click", (event) => {
            const button = event.target.closest("[data-ifc-action]");
            const menu = panel.querySelector(".ifc-download-menu");
            if (!button || !panel.contains(button)) {
                if (menu) {
                    menu.hidden = true;
                    downloadMenuOpen = false;
                }
                return;
            }
            const action = button.getAttribute("data-ifc-action");
            if (action !== "download-toggle" && menu) {
                menu.hidden = true;
                downloadMenuOpen = false;
            }
            if (action === "expand") {
                const next = loadUi();
                next.collapsed = false;
                saveUi(next);
                renderPanel();
                return;
            }
            if (action === "toggle") {
                const next = loadUi();
                next.collapsed = true;
                saveUi(next);
                renderPanel();
                return;
            }
            if (action === "verbose") {
                const next = loadUi();
                next.verbose = !next.verbose;
                saveUi(next);
                renderPanel();
                return;
            }
            if (action === "start") {
                startCollection("full");
                return;
            }
            if (action === "fast") {
                startCollection("fast");
                return;
            }
            if (action === "import") {
                const input = panel.querySelector("[data-ifc-action='import-file']");
                if (input) {
                    input.value = "";
                    input.click();
                }
                return;
            }
            if (action === "pause") {
                pauseCollection();
                return;
            }
            if (action === "resume") {
                resumeCollection();
                return;
            }
            if (action === "pause-toggle") {
                const current = loadState();
                const running = current.phase === "collecting_following" || current.phase === "enriching";
                const stalled = running && current.progressAt && Date.now() - current.progressAt >= STALL_MS;
                if (running && !stalled) {
                    pauseCollection();
                } else {
                    resumeCollection();
                }
                return;
            }
            if (action === "download-toggle") {
                downloadMenuOpen = !downloadMenuOpen;
                if (menu) {
                    menu.hidden = !downloadMenuOpen;
                }
                return;
            }
            if (action === "json") {
                downloadFile(
                    `instagram-following-${exportStamp()}.json`,
                    JSON.stringify({ owner: loadState().owner, accounts: sortRows(loadRows()) }, null, 2),
                    "application/json"
                );
                return;
            }
            if (action === "csv") {
                downloadFile(`instagram-following-${exportStamp()}.csv`, toCsv(loadRows()), "text/csv");
                return;
            }
            if (action === "verbose-export") {
                downloadFile(
                    `instagram-following-verbose-${exportStamp()}.json`,
                    JSON.stringify({ owner: loadState().owner, entries: loadVerbose() }, null, 2),
                    "application/json"
                );
                return;
            }
            if (action === "verbose-copy") {
                copyVerboseLog(button);
            }
        });
        panel.addEventListener("change", (event) => {
            const select = event.target.closest("select[data-ifc-handle]");
            if (select) {
                setOverride(select.getAttribute("data-ifc-handle"), select.value);
            }
        });
    }

    const rowTableHtml = (rows) => rows.map((row) => {
        const options = CATEGORIES.map((category) => {
            const selected = row.category === category ? " selected" : "";
            return `<option value="${category}"${selected}>${category}</option>`;
        }).join("");
        return `<tr><td><div class="ifc-handle">@${escapeHtml(row.handle)}</div><div>${
            row.name ? escapeHtml(row.name) : `<span class="ifc-empty">No display name</span>`
        }</div><div class="ifc-note">${escapeHtml(row.location || "No location")}</div></td><td><select data-ifc-handle="${
            escapeHtml(row.handle)
        }">${options}</select></td></tr>`;
    }).join("");

    const renderPanel = () => {
        ensureStyles();
        let panel = root.document.getElementById(PANEL_ID);
        if (!panel) {
            panel = root.document.createElement("div");
            panel.id = PANEL_ID;
            root.document.body.appendChild(panel);
        }
        bindPanel(panel);
        const metrics = panelMetrics();
        const {
            state, rows, owner, busy, progressTotal, progressCurrent, progressWidth,
            namedCount, locatedCount, labeledCount, heartbeatAge, progressAge, activeHandles, ui,
        } = metrics;
        const stalled = busy && progressAge != null && progressAge >= Math.round(STALL_MS / 1000);
        const ringLength = 97.4;
        const ringOffset = ringLength * (1 - progressWidth / 100);

        if (ui.collapsed) {
            panel.classList.add("ifc-collapsed");
            panel.innerHTML = `
                <button type="button" class="ifc-ring" data-ifc-action="expand" title="Show collector" aria-label="Show collector, ${progressWidth} percent">
                    <svg viewBox="0 0 36 36" aria-hidden="true">
                        <circle class="ifc-ring-bg" cx="18" cy="18" r="15.5"></circle>
                        <circle class="ifc-ring-fg" cx="18" cy="18" r="15.5" stroke-dasharray="${ringLength}" stroke-dashoffset="${ringOffset}"></circle>
                    </svg>
                    <span>${progressWidth}%</span>
                </button>`;
            return;
        }

        panel.classList.remove("ifc-collapsed");
        if (!panel.querySelector(".ifc-shell") || !panel.querySelector(".ifc-playpause") || !panel.querySelector(".ifc-done") || !panel.querySelector("[data-ifc-action='download-toggle']") || !panel.querySelector("[data-ifc-action='import']")) {
            panel.innerHTML = `
                <div class="ifc-shell">
                    <header>
                        <h2>Following collector <span class="ifc-version">${SCRIPT_VERSION}</span></h2>
                        <div class="ifc-header-actions">
                            <button type="button" class="secondary" data-ifc-action="verbose">Verbose</button>
                            <button type="button" class="secondary" data-ifc-action="toggle">Hide</button>
                        </div>
                    </header>
                    <div class="ifc-body">
                        <p class="ifc-status"></p>
                        <div class="ifc-progress-row">
                            <div class="ifc-progress" aria-hidden="true"><span></span></div>
                            <button type="button" class="ifc-playpause" data-ifc-action="pause-toggle" hidden></button>
                        </div>
                        <div class="ifc-done" hidden>
                            <p>Done.</p>
                        </div>
                        <p class="ifc-note ifc-meta"></p>
                        <div class="ifc-log" hidden></div>
                        <div class="ifc-verbose-wrap" hidden>
                            <button type="button" class="ifc-verbose-download" data-ifc-action="verbose-export" title="Download verbose log" aria-label="Download verbose log">
                                <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <path d="M12 4v10"></path>
                                    <path d="M8 10l4 4 4-4"></path>
                                    <path d="M5 19h14"></path>
                                </svg>
                            </button>
                            <button type="button" class="ifc-verbose-copy" data-ifc-action="verbose-copy" title="Copy verbose log" aria-label="Copy verbose log">
                                <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <rect x="9" y="9" width="11" height="11" rx="2"></rect>
                                    <path d="M5 15V5a2 2 0 0 1 2-2h10"></path>
                                </svg>
                            </button>
                            <div class="ifc-verbose"></div>
                        </div>
                        <div class="ifc-owner"></div>
                        <div class="ifc-results"></div>
                    </div>
                    <footer class="ifc-actions">
                        <button type="button" data-ifc-action="start">Collect following</button>
                        <button type="button" class="secondary" data-ifc-action="fast">Fast scan</button>
                        <button type="button" class="secondary" data-ifc-action="import">Import export</button>
                        <input type="file" data-ifc-action="import-file" accept=".json,.html,.htm,application/json,text/html" hidden>
                        <div class="ifc-download" hidden>
                            <button type="button" class="ifc-done-btn" data-ifc-action="download-toggle" title="Download" aria-label="Download">
                                <svg viewBox="0 0 24 24" aria-hidden="true">
                                    <path d="M12 4v10"></path>
                                    <path d="M8 10l4 4 4-4"></path>
                                    <path d="M5 19h14"></path>
                                </svg>
                            </button>
                            <div class="ifc-download-menu" hidden>
                                <button type="button" data-ifc-action="csv">CSV</button>
                                <button type="button" data-ifc-action="json">JSON</button>
                            </div>
                        </div>
                    </footer>
                </div>`;
        }

        panel.querySelector("[data-ifc-action='verbose']").textContent = ui.verbose ? "Verbose on" : "Verbose";
        const versionNode = panel.querySelector(".ifc-version");
        if (versionNode) {
            versionNode.textContent = SCRIPT_VERSION;
        }
        panel.querySelector("[data-ifc-action='start']").disabled = busy;
        panel.querySelector("[data-ifc-action='fast']").disabled = busy;
        const importButton = panel.querySelector("[data-ifc-action='import']");
        if (importButton) {
            importButton.disabled = busy;
        }
        panel.querySelector(".ifc-status").textContent = state.message || "Ready.";
        panel.querySelector(".ifc-progress > span").style.width = `${progressWidth}%`;
        const playPause = panel.querySelector(".ifc-playpause");
        const canPause = busy && !stalled;
        const canResume = state.phase === "paused" || state.phase === "error" || stalled;
        playPause.hidden = !(canPause || canResume);
        playPause.setAttribute("aria-label", canPause ? "Pause" : "Resume");
        playPause.title = canPause ? "Pause" : "Resume";
        playPause.innerHTML = canPause
            ? `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14"></path></svg>`
            : `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5l12 7-12 7z" fill="currentColor" stroke="none"></path></svg>`;
        const canDownload = rows.length > 0 && !busy;
        const doneBox = panel.querySelector(".ifc-done");
        doneBox.hidden = !(state.phase === "done" || canDownload);
        const downloadWrap = panel.querySelector(".ifc-download");
        const downloadMenu = panel.querySelector(".ifc-download-menu");
        if (downloadWrap) {
            downloadWrap.hidden = !canDownload && state.phase !== "done";
        }
        if (downloadMenu) {
            if (downloadWrap && downloadWrap.hidden) {
                downloadMenuOpen = false;
            }
            downloadMenu.hidden = !downloadMenuOpen;
        }
        const meta = [];
        if (busy || (state.log && state.log.length)) {
            if (heartbeatAge == null) {
                meta.push("This page is waiting for the hidden collector tab to start.");
            } else {
                meta.push(`Last update ${heartbeatAge}s ago.`);
            }
            if (activeHandles.length) {
                meta.push(`Reading ${activeHandles.map((handle) => `@${handle}`).join(", ")}.`);
            }
            if (stalled) {
                const countLabel = progressTotal
                    ? `${progressCurrent}/${progressTotal}`
                    : "no following count yet";
                meta.push(`Stuck at ${countLabel}. The hidden tab has not reported progress. Confirm Tampermonkey is enabled, then click Resume.`);
            }
        }
        panel.querySelector(".ifc-meta").textContent = meta.join(" ");
        const logBox = panel.querySelector(".ifc-log");
        const logLines = (state.log || []).slice(-8).join("\n");
        logBox.hidden = !logLines;
        logBox.textContent = logLines;
        logBox.scrollTop = logBox.scrollHeight;
        const verboseWrap = panel.querySelector(".ifc-verbose-wrap");
        const verboseBox = panel.querySelector(".ifc-verbose");
        if (verboseWrap) {
            verboseWrap.hidden = !ui.verbose;
        }
        verboseBox.textContent = ui.verbose
            ? (loadVerbose().slice(-40).map(formatVerboseLine).join("\n") || "Verbose log is empty. Start collection to record steps and requests.")
            : "";
        verboseBox.scrollTop = verboseBox.scrollHeight;
        const ownerBox = panel.querySelector(".ifc-owner");
        const ownerHtml = owner
            ? `<p class="ifc-note">Signed in as @${escapeHtml(owner)}</p><input id="ifc-owner" type="hidden" value="${escapeHtml(owner)}">`
            : `<label>Your username<input id="ifc-owner" value="" ${busy ? "disabled" : ""}></label>`;
        if (ownerBox.dataset.html !== ownerHtml) {
            ownerBox.innerHTML = ownerHtml;
            ownerBox.dataset.html = ownerHtml;
        }
        const body = panel.querySelector(".ifc-body");
        const list = panel.querySelector(".ifc-list");
        const bodyScroll = body ? body.scrollTop : 0;
        const listScroll = list ? list.scrollTop : 0;
        const results = panel.querySelector(".ifc-results");
        const resultsHtml = rows.length
            ? `<div class="ifc-summary">
                    <span class="ifc-chip">${rows.length} accounts</span>
                    <span class="ifc-chip">${namedCount} named</span>
                    <span class="ifc-chip">${labeledCount} categorized</span>
                    <span class="ifc-chip">${locatedCount} with location</span>
               </div>
               <div class="ifc-list"><table><thead><tr><th>Account</th><th>Category</th></tr></thead><tbody>${rowTableHtml(rows)}</tbody></table></div>`
            : `<p class="ifc-note">Collect your following list to see handles, names, categories, and locations here.</p>`;
        if (results.dataset.html !== resultsHtml) {
            results.innerHTML = resultsHtml;
            results.dataset.html = resultsHtml;
            const nextList = panel.querySelector(".ifc-list");
            if (nextList) {
                nextList.scrollTop = listScroll;
            }
            if (body) {
                body.scrollTop = bodyScroll;
            }
        }
    }

    const verboseLogText = () => loadVerbose().map(formatVerboseLine).join("\n");

    const copyVerboseLog = async (button) => {
        const text = verboseLogText();
        let copied = false;
        try {
            if (typeof GM_setClipboard === "function") {
                GM_setClipboard(text, "text");
                copied = true;
            }
        } catch (err) {
            copied = false;
        }
        if (!copied) {
            try {
                const clipboard = pageWindow().navigator && pageWindow().navigator.clipboard;
                if (clipboard && clipboard.writeText) {
                    await clipboard.writeText(text);
                    copied = true;
                }
            } catch (err) {
                copied = false;
            }
        }
        if (!copied) {
            const area = root.document.createElement("textarea");
            area.value = text;
            area.setAttribute("readonly", "");
            area.style.position = "fixed";
            area.style.left = "-9999px";
            root.document.body.appendChild(area);
            area.select();
            try {
                copied = root.document.execCommand("copy");
            } catch (err) {
                copied = false;
            }
            area.remove();
        }
        if (!copied) {
            const verboseBox = root.document.querySelector("#" + PANEL_ID + " .ifc-verbose");
            if (verboseBox) {
                const range = root.document.createRange();
                range.selectNodeContents(verboseBox);
                const selection = pageWindow().getSelection();
                if (selection) {
                    selection.removeAllRanges();
                    selection.addRange(range);
                }
            }
        }
        if (button) {
            const previousLabel = button.getAttribute("aria-label") || "Copy verbose log";
            button.classList.toggle("ifc-copied", copied);
            button.classList.toggle("ifc-copy-failed", !copied);
            button.setAttribute("aria-label", copied ? "Copied" : "Copy failed");
            button.title = copied ? "Copied" : "Copy failed";
            root.setTimeout(() => {
                button.classList.remove("ifc-copied", "ifc-copy-failed");
                button.setAttribute("aria-label", previousLabel);
                button.title = previousLabel;
            }, 1200);
        }
    }

    const pageLooksLikeWorker = () => {
        try {
            const win = pageWindow();
            const marker = String(win.location.search || "") + String(win.location.hash || "");
            if (/(?:^|[?#&])ifc_worker=1(?:&|$)/.test(marker)) {
                return true;
            }
            return win.sessionStorage.getItem(WORKER_KEY) === "1";
        } catch (err) {
            return false;
        }
    }

    const notifyFollowingSentinels = (dialog) => {
        const notify = pageWindow().__ifcNotifyDialog;
        if (typeof notify === "function") {
            notify(dialog);
        }
    }

    const installWorkerPageSupport = () => {
        if (isFixtureHost() || !pageLooksLikeWorker()) {
            return;
        }
        const win = pageWindow();
        if (win.__ifcWorkerSupport) {
            return;
        }
        win.__ifcWorkerSupport = true;
        try {
            Object.defineProperty(win.document, "hidden", { configurable: true, get: () => false });
            Object.defineProperty(win.document, "visibilityState", { configurable: true, get: () => "visible" });
            win.document.hasFocus = () => true;
        } catch (err) {
            // Instagram can still paginate from scroll events if the spoof fails.
        }
        const originalRaf = typeof win.requestAnimationFrame === "function"
            ? win.requestAnimationFrame.bind(win)
            : null;
        if (originalRaf) {
            win.requestAnimationFrame = (callback) => {
                return win.setTimeout(() => callback(Date.now()), 16);
            };
        }
        const OriginalObserver = win.IntersectionObserver;
        if (typeof OriginalObserver !== "function") {
            return;
        }
        const records = [];
        const WrappedObserver = function (callback, options) {
            const observer = new OriginalObserver(callback, options);
            const record = { callback, observer, targets: new Set() };
            records.push(record);
            const observe = observer.observe.bind(observer);
            const unobserve = observer.unobserve.bind(observer);
            const disconnect = observer.disconnect.bind(observer);
            observer.observe = (target) => {
                record.targets.add(target);
                return observe(target);
            };
            observer.unobserve = (target) => {
                record.targets.delete(target);
                return unobserve(target);
            };
            observer.disconnect = () => {
                record.targets.clear();
                return disconnect();
            };
            return observer;
        };
        WrappedObserver.prototype = OriginalObserver.prototype;
        win.IntersectionObserver = WrappedObserver;
        win.__ifcNotifyDialog = (dialog) => {
            if (!dialog) {
                return;
            }
            for (const record of records) {
                const entries = [];
                for (const target of record.targets) {
                    if (!dialog.contains(target)) {
                        continue;
                    }
                    const rect = target.getBoundingClientRect();
                    entries.push({
                        time: Date.now(),
                        target,
                        isIntersecting: true,
                        intersectionRatio: 1,
                        boundingClientRect: rect,
                        intersectionRect: rect,
                        rootBounds: null,
                    });
                }
                if (entries.length) {
                    record.callback(entries, record.observer);
                }
            }
        };
    }

    const boot = () => {
        if (!root.document.body) {
            root.document.addEventListener("DOMContentLoaded", boot);
            return;
        }
        resetFixtureLeak();
        isWorkerTab();
        installNetworkProbe();
        renderPanel();
        fillOwnerField();
        const bootState = loadState();
        if (isCurrentWorker() && (bootState.phase === "collecting_following" || bootState.phase === "enriching")) {
            noteActivity(bootState.phase === "collecting_following"
                ? "Collector tab started. Opening your following list."
                : "Collector tab started. Reading profiles.");
            runJob();
        }
        let usernameChecks = 0;
        root.setInterval(() => {
            if (!pageRoot().getElementById(PANEL_ID)) {
                renderPanel();
            }
            if (!signedInUsername && usernameChecks < 20) {
                usernameChecks += 1;
                fillOwnerField();
            }
            const state = loadState();
            if (completeFastScanIfReady()) {
                if (!isCurrentWorker()) {
                    closeWorkerTabs();
                }
                renderPanel();
                return;
            }
            if (!isCurrentWorker()) {
                if (state.phase === "done" || state.phase === "idle" || state.phase === "error") {
                    closeWorkerTabs();
                }
                renderPanel();
                return;
            }
            if (state.phase === "collecting_following" || state.phase === "enriching" || state.phase === "paused") {
                const beat = loadState();
                beat.heartbeatAt = Date.now();
                saveState(beat);
            }
            if (state.phase === "enriching") {
                maybeOpenProfileWorkers();
            }
            if (!isFixtureHost() && (state.phase === "done" || state.phase === "idle" || state.phase === "error")) {
                renderPanel();
                try {
                    pageWindow().close();
                } catch (err) {
                    // The browser may keep a tab that it did not open from script.
                }
                return;
            }
            if (state.phase === "collecting_following" || state.phase === "enriching") {
                const slot = workerSlot();
                if (slot >= 0) {
                    rememberWorkerSlot(slot);
                }
                if (state.owner && pathHandle() !== state.owner && state.phase === "collecting_following" && slot === 0) {
                    navigateTo(`/${state.owner}/`);
                    return;
                }
            }
            if ((state.phase === "collecting_following" || state.phase === "enriching") && !jobLock) {
                runJob();
            }
        }, 1000);
        root.addEventListener("ifc:navigate", () => {
            renderPanel();
            if (isCurrentWorker()) {
                runJob();
            }
        });
        root.addEventListener("popstate", () => {
            renderPanel();
            if (isCurrentWorker()) {
                runJob();
            }
        });
    }

    installWorkerPageSupport();
    boot();
})(typeof window !== "undefined" ? window : globalThis);
