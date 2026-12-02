// ==UserScript==
// @name         Canadian Tire Price Radar
// @namespace    ct-price-radar
// @version      1.1.1
// @updateURL    https://raw.githubusercontent.com/hoolies/UserScripts/main/ct-price-radar/canadian-tire-price-radar.user.js
// @downloadURL  https://raw.githubusercontent.com/hoolies/UserScripts/main/ct-price-radar/canadian-tire-price-radar.user.js
// @description  On a Canadian Tire product page, show Lowvyn price history and compare prices at stores within a radius of your home store.
// @match        https://www.canadiantire.ca/*
// @match        https://canadiantire.ca/*
// @connect      api.lowvyn.com
// @connect      api.zippopotam.us
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @run-at       document-start
// @noframes
// ==/UserScript==
//
// Install: open the raw URL below. Tampermonkey installs it and checks that URL for updates.
// A newer copy is installed only when @version here is higher than the installed copy.
// https://raw.githubusercontent.com/hoolies/UserScripts/main/ct-price-radar/canadian-tire-price-radar.user.js
// Open a product page. Set your home store (or click "Use page store") and the radius.

(function () {
    'use strict';

    // Nearest stores inside the radius, capped so one click cannot fan out without limit.
    const MAX_STORES = 40;
    const STORE_PAUSE_MS = 250;
    const STORE_CONCURRENCY = 2;
    const RADIUS_DEFAULT = 25;
    const RADIUS_MAX = 400;
    const KEY_FALLBACK = 'c01ef3612328420c9f5cd9277e815a0e';

    const page = typeof unsafeWindow === 'undefined' ? window : unsafeWindow;

    let apiKey = GM_getValue('apimKey', '') || KEY_FALLBACK;
    let keyFromPage = Boolean(GM_getValue('apimKey', ''));
    let seenStoreId = GM_getValue('seenStoreId', '');
    let suppressCount = 0;
    let runToken = 0;
    let panelReady = false;
    let activeProduct = '';
    let familyCacheKey = '';
    let familyCache = null;
    let lowvynCache = null;
    let lowvynCacheKey = '';
    let lowvynRpc = 0;
    let homeOffer = null;
    let pinnedSku = '';
    let storeRows = null;
    let historyStats = null;
    let statusText = '';

    function sleep(ms) {
        return new Promise(function (resolve) {
            setTimeout(resolve, ms);
        });
    }

    function normStoreId(raw) {
        const digits = String(raw || '').replace(/\D/g, '');
        if (!digits) return '';
        const n = parseInt(digits, 10);
        if (!Number.isFinite(n) || n <= 0) return '';
        return String(n);
    }

    function rememberKey(value, fromPage) {
        const key = String(value || '').trim();
        if (!/^[a-f0-9]{32}$/i.test(key)) return;
        apiKey = key;
        if (fromPage) {
            keyFromPage = true;
            GM_setValue('apimKey', key);
        }
    }

    function rememberStore(raw) {
        if (suppressCount > 0) return;
        const id = normStoreId(raw);
        if (!id) return;
        seenStoreId = id;
        GM_setValue('seenStoreId', id);
        updateDetected();
    }

    function headerGet(headers, name) {
        if (!headers) return '';
        const want = name.toLowerCase();
        try {
            if (typeof headers.get === 'function') {
                return headers.get(name) || headers.get(want) || '';
            }
        } catch (err) {
            /* Header views from another realm can throw. */
        }
        if (Array.isArray(headers)) {
            const hit = headers.find(function (pair) {
                return String(pair[0]).toLowerCase() === want;
            });
            return hit ? String(hit[1]) : '';
        }
        if (typeof headers === 'object') {
            const keys = Object.keys(headers);
            for (let i = 0; i < keys.length; i += 1) {
                if (keys[i].toLowerCase() === want) return String(headers[keys[i]]);
            }
        }
        return '';
    }

    function noteUrl(url) {
        if (suppressCount > 0 || !url) return;
        let parsed;
        try {
            parsed = new URL(String(url), page.location.href);
        } catch (err) {
            return;
        }
        const id = parsed.searchParams.get('storeId')
            || parsed.searchParams.get('store')
            || parsed.searchParams.get('baseStoreId');
        if (id && /^\d+$/.test(id)) rememberStore(id);
    }

    function noteRequest(input, init) {
        if (suppressCount > 0) return;
        const url = typeof input === 'string' ? input : input && input.url;
        noteUrl(url);
        const headers = (init && init.headers) || (input && input.headers);
        const key = headerGet(headers, 'ocp-apim-subscription-key');
        if (key) rememberKey(key, true);
        const storeHeader = headerGet(headers, 'storeid') || headerGet(headers, 'store-id');
        if (storeHeader) rememberStore(storeHeader);
    }

    function installHooks() {
        if (page.__ctprHooked) return;
        page.__ctprHooked = true;
        const nativeFetch = page.fetch;
        if (typeof nativeFetch === 'function') {
            page.fetch = function (input, init) {
                try {
                    noteRequest(input, init);
                } catch (err) {
                    /* Never break the storefront. */
                }
                return nativeFetch.apply(this, arguments);
            };
        }
        const proto = page.XMLHttpRequest && page.XMLHttpRequest.prototype;
        if (!proto || proto.__ctprHooked) return;
        const nativeOpen = proto.open;
        const nativeSet = proto.setRequestHeader;
        proto.open = function (method, url) {
            this.__ctprUrl = url;
            try {
                noteUrl(url);
            } catch (err) {
                /* ignore */
            }
            return nativeOpen.apply(this, arguments);
        };
        proto.setRequestHeader = function (name, value) {
            try {
                if (suppressCount === 0) {
                    if (String(name).toLowerCase() === 'ocp-apim-subscription-key') rememberKey(value, true);
                    if (/^store-?id$/i.test(String(name))) rememberStore(value);
                }
            } catch (err) {
                /* ignore */
            }
            return nativeSet.apply(this, arguments);
        };
        proto.__ctprHooked = true;
    }

    function qs(params) {
        const search = new URLSearchParams();
        Object.keys(params || {}).forEach(function (key) {
            const value = params[key];
            if (value != null && value !== '') search.set(key, String(value));
        });
        return search.toString();
    }

    function ctLang() {
        return page.location.pathname.indexOf('/fr') === 0 ? 'fr_CA' : 'en_CA';
    }

    function uiLocale() {
        return page.location.pathname.indexOf('/fr') === 0 ? 'fr-CA' : 'en-CA';
    }

    function money(value) {
        if (value == null || !Number.isFinite(Number(value))) return '—';
        return new Intl.NumberFormat(uiLocale(), {
            style: 'currency',
            currency: 'CAD',
        }).format(Number(value));
    }

    function formatDate(iso) {
        const calendar = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
        const time = calendar
            ? new Date(Number(calendar[1]), Number(calendar[2]) - 1, Number(calendar[3])).getTime()
            : Date.parse(iso);
        if (!Number.isFinite(time)) return '';
        return new Date(time).toLocaleDateString(uiLocale(), {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
        });
    }

    function gmRequest(options) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: options.method || 'GET',
                url: options.url,
                headers: options.headers,
                data: options.data,
                timeout: 20000,
                onload: function (res) {
                    if (res.status < 200 || res.status >= 300) {
                        const error = new Error('HTTP ' + res.status);
                        error.status = res.status;
                        reject(error);
                        return;
                    }
                    resolve(res.responseText);
                },
                onerror: function () {
                    reject(new Error('Network error'));
                },
                ontimeout: function () {
                    reject(new Error('Timed out'));
                },
            });
        });
    }

    function gmText(url) {
        return gmRequest({ method: 'GET', url: url });
    }

    async function gmJson(url) {
        const text = await gmText(url);
        return JSON.parse(text);
    }

    async function ctFetch(path, params, body) {
        const query = qs(params);
        const url = 'https://www.canadiantire.ca' + path + (query ? '?' + query : '');
        const headers = {
            Accept: 'application/json, text/plain, */*',
            'ocp-apim-subscription-key': apiKey,
            basesiteid: 'CTR',
            bannerid: 'CTR',
            'service-client': 'ctr/web',
            'service-version': 'v1',
        };
        const init = {
            method: body ? 'POST' : 'GET',
            credentials: 'include',
            headers: headers,
        };
        if (body) {
            headers['Content-Type'] = 'application/json';
            init.body = JSON.stringify(body);
        }
        suppressCount += 1;
        let res;
        try {
            res = await page.fetch.call(page, url, init);
        } finally {
            suppressCount -= 1;
        }
        const text = await res.text();
        let data = null;
        try {
            data = JSON.parse(text);
        } catch (err) {
            data = null;
        }
        if (!res.ok) {
            const error = new Error('Canadian Tire HTTP ' + res.status);
            error.status = res.status;
            throw error;
        }
        if (data == null) throw new Error('Canadian Tire returned a non-JSON response');
        return data;
    }

    function productFromLocation() {
        const path = page.location.pathname;
        const match = path.match(/(\d{7})p(?:\.html)?$/i) || path.match(/(\d{7})p/i);
        if (!match || path.indexOf('/pdp/') === -1) return null;
        const base = match[1];
        const params = new URL(page.location.href).searchParams;
        const variant = normSku(params.get('sku') || params.get('variant') || '');
        return {
            base: base,
            pCode: base.toLowerCase() + 'p',
            code: base.toUpperCase() + 'P',
            variant: variant,
        };
    }

    function normSku(raw) {
        const digits = String(raw || '').replace(/\D/g, '');
        if (digits.length < 7) return '';
        return digits.slice(0, 7);
    }

    function moneyValue(value) {
        if (value == null || value === '') return null;
        if (typeof value === 'number') return Number.isFinite(value) ? value : null;
        if (typeof value === 'object') return moneyValue(value.value);
        const n = Number(String(value).replace(/[^0-9.]/g, ''));
        return Number.isFinite(n) ? n : null;
    }

    function extractOffer(data) {
        if (!data) return null;
        let node = data;
        if (Array.isArray(node)) node = node[0];
        if (node && Array.isArray(node.skus) && node.skus.length) node = node.skus[0];
        else if (node && Array.isArray(node.products) && node.products.length) node = node.products[0];
        if (!node || typeof node !== 'object') return null;
        const availability = node.fulfillment && node.fulfillment.availability;
        const message = Array.isArray(node.priceMessage) ? node.priceMessage[0] : null;
        return {
            sku: normSku(node.code || node.sku || ''),
            price: moneyValue(node.currentPrice),
            was: moneyValue(node.originalPrice),
            onSale: Boolean(node.isOnSale) || (
                moneyValue(node.originalPrice) != null
                && moneyValue(node.currentPrice) != null
                && moneyValue(node.originalPrice) > moneyValue(node.currentPrice)
            ),
            message: (message && (message.label || message)) || '',
            until: node.priceValidUntil || '',
            stock: availability && availability.quantity != null ? Number(availability.quantity) : null,
            shelf: node.storeShelfLocation
                || (availability && availability.storeShelfLocation)
                || '',
            badges: Array.isArray(node.badges) ? node.badges.map(String) : [],
        };
    }

    async function fetchOffer(pCode, sku, storeId) {
        const v2 = await ctFetch(
            '/api/v1/product/api/v2/product/sku/PriceAvailability',
            { lang: ctLang(), storeId: storeId, cache: 'true', pCode: pCode },
            { skus: [{ code: sku, lowStockThreshold: 0 }] },
        ).catch(function (err) {
            if (err && (err.status === 404 || err.status === 400 || err.status === 405)) return null;
            throw err;
        });
        const fromV2 = extractOffer(v2);
        if (fromV2 && fromV2.price != null) return fromV2;
        const v1 = await ctFetch(
            '/api/v1/product/api/v1/product/product/PriceAvailability',
            { lang: ctLang(), storeId: storeId },
            { products: [{ code: pCode.toUpperCase() }], skus: [{ code: sku }] },
        );
        const fromV1 = extractOffer(v1);
        return fromV1 || fromV2;
    }

    async function fetchFamily(product, storeId) {
        const key = product.pCode + ':' + storeId;
        if (familyCache && familyCacheKey === key) return familyCache;
        const data = await ctFetch(
            '/api/v1/product/api/v2/product/productFamily/' + encodeURIComponent(product.pCode),
            { baseStoreId: 'CTR', lang: ctLang(), storeId: storeId, light: 'true' },
        );
        familyCache = data;
        familyCacheKey = key;
        return data;
    }

    function skuChoices(family, product) {
        const skus = family && Array.isArray(family.skus) ? family.skus : [];
        const choices = skus.map(function (sku) {
            return {
                code: normSku(sku.code),
                label: sku.formattedCode || sku.code || '',
                name: sku.name || '',
            };
        }).filter(function (sku) {
            return sku.code;
        });
        if (!choices.length) {
            choices.push({ code: product.base, label: product.base, name: '' });
        }
        return choices;
    }

    function selectedSku(product, choices) {
        const wanted = product.variant;
        if (wanted) {
            const hit = choices.find(function (choice) { return choice.code === wanted; });
            if (hit) return hit.code;
        }
        const same = choices.find(function (choice) { return choice.code === product.base; });
        return (same || choices[0]).code;
    }

    function mapStore(raw) {
        if (!raw || typeof raw !== 'object') return null;
        const address = raw.address || {};
        const region = address.region || {};
        const geo = raw.geoPoint || raw.geo || {};
        const lat = Number(geo.latitude);
        const lng = Number(geo.longitude);
        const distance = raw.distanceKm == null ? null : Number(raw.distanceKm);
        return {
            id: normStoreId(raw.id || raw.storeId),
            name: raw.displayName || raw.name || '',
            line: address.line1 || '',
            town: address.town || '',
            province: region.isocodeShort || region.name || '',
            postalCode: address.postalCode || '',
            phone: address.phone || '',
            lat: Number.isFinite(lat) ? lat : null,
            lng: Number.isFinite(lng) ? lng : null,
            distanceKm: Number.isFinite(distance) ? distance : null,
            url: raw.url || '',
        };
    }

    function asStore(data) {
        if (!data) return null;
        if (Array.isArray(data)) return mapStore(data[0]);
        if (Array.isArray(data.stores)) return mapStore(data.stores[0]);
        if (data.store) return mapStore(data.store);
        return mapStore(data);
    }

    async function fetchStoreRecord(storeId) {
        const paths = [
            '/api/v1/store/store/' + encodeURIComponent(storeId),
            '/api/v1/store/v2/stores/' + encodeURIComponent(storeId),
        ];
        let lastError = null;
        for (let i = 0; i < paths.length; i += 1) {
            try {
                const data = await ctFetch(paths[i], { lang: ctLang(), language: ctLang(), banner: 'CTR' });
                const store = asStore(data);
                if (store && store.id) return store;
            } catch (err) {
                lastError = err;
            }
        }
        if (lastError) throw lastError;
        throw new Error('No details for store ' + storeId);
    }

    async function fetchNearby(origin) {
        const data = await ctFetch('/api/v1/store/v2/stores', {
            maxCount: 50,
            type: 'CTR_STORE',
            latitude: origin.lat,
            longitude: origin.lng,
            language: ctLang(),
            banner: 'CTR',
        });
        const list = Array.isArray(data) ? data : (data && data.stores) || [];
        return list.map(mapStore).filter(function (store) {
            return store && store.id;
        });
    }

    function haversineKm(aLat, aLng, bLat, bLng) {
        const toRad = function (deg) { return deg * Math.PI / 180; };
        const dLat = toRad(bLat - aLat);
        const dLng = toRad(bLng - aLng);
        const h = Math.sin(dLat / 2) ** 2
            + Math.cos(toRad(aLat)) * Math.cos(toRad(bLat)) * Math.sin(dLng / 2) ** 2;
        return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(h)));
    }

    async function geocodePostal(postal) {
        const compact = String(postal || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (compact.length < 3) throw new Error('Enter a postal code');
        const data = await gmJson('https://api.zippopotam.us/ca/' + encodeURIComponent(compact.slice(0, 3)));
        const place = data && data.places && data.places[0];
        const lat = place ? Number(place.latitude) : NaN;
        const lng = place ? Number(place.longitude) : NaN;
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new Error('Could not locate that postal code');
        return { lat: lat, lng: lng, approximate: true };
    }

    function savedRadius() {
        const n = Number(GM_getValue('radiusKm', RADIUS_DEFAULT));
        if (!Number.isFinite(n) || n <= 0) return RADIUS_DEFAULT;
        return Math.min(RADIUS_MAX, n);
    }

    function readSettings() {
        const storeInput = document.getElementById('ctpr-store');
        const radiusInput = document.getElementById('ctpr-radius');
        const postalInput = document.getElementById('ctpr-postal');
        const autoInput = document.getElementById('ctpr-auto');
        const storeId = normStoreId(storeInput ? storeInput.value : GM_getValue('homeStoreId', ''));
        let radius = Number(radiusInput ? radiusInput.value : savedRadius());
        if (!Number.isFinite(radius) || radius <= 0) radius = RADIUS_DEFAULT;
        radius = Math.min(RADIUS_MAX, radius);
        return {
            storeId: storeId,
            radius: radius,
            postal: postalInput ? postalInput.value.trim() : '',
            auto: autoInput ? autoInput.checked : Boolean(GM_getValue('autoCompare', false)),
        };
    }

    function saveSettings() {
        const settings = readSettings();
        if (settings.storeId) GM_setValue('homeStoreId', settings.storeId);
        GM_setValue('radiusKm', settings.radius);
        GM_setValue('autoCompare', settings.auto);
        return settings;
    }

    async function waitForPageKey() {
        const start = Date.now();
        while (!keyFromPage && Date.now() - start < 2500) {
            await sleep(200);
        }
    }

    function summarizeHistory(points) {
        const clean = (points || []).filter(function (point) {
            return point && Number.isFinite(Number(point.price)) && point.date;
        }).map(function (point) {
            return { date: point.date, price: Number(point.price) };
        }).sort(function (a, b) {
            return Date.parse(a.date) - Date.parse(b.date);
        });
        if (!clean.length) return null;
        let low = clean[0];
        let high = clean[0];
        clean.forEach(function (point) {
            if (point.price < low.price) low = point;
            if (point.price > high.price) high = point;
        });
        return {
            points: clean,
            low: low,
            high: high,
            last: clean[clean.length - 1],
        };
    }

    function parseSseJson(text) {
        const lines = String(text || '').split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i -= 1) {
            if (lines[i].indexOf('data:') === 0) return JSON.parse(lines[i].slice(5).trim());
        }
        return JSON.parse(text);
    }

    async function lowvynCall(name, args) {
        lowvynRpc += 1;
        const text = await gmRequest({
            method: 'POST',
            url: 'https://api.lowvyn.com/mcp',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                'MCP-Protocol-Version': '2025-03-26',
            },
            data: JSON.stringify({
                jsonrpc: '2.0',
                id: lowvynRpc,
                method: 'tools/call',
                params: { name: name, arguments: args },
            }),
        });
        const message = parseSseJson(text);
        if (message.error) throw new Error(message.error.message || 'Lowvyn request failed');
        const result = message.result || {};
        if (result.isError) {
            const block = (result.content || [])[0];
            throw new Error((block && block.text) || 'Lowvyn request failed');
        }
        if (result.structuredContent) return result.structuredContent;
        const block = (result.content || [])[0];
        if (block && block.text) return JSON.parse(block.text);
        throw new Error('Lowvyn returned an empty response');
    }

    function historyLookupUrl(product) {
        let url;
        try {
            url = new URL(page.location.href);
        } catch (err) {
            return 'https://www.canadiantire.ca/en/pdp/' + product.pCode + '.html';
        }
        const sku = currentSku(product);
        if (sku) url.searchParams.set('sku', sku);
        url.hash = '';
        return url.toString();
    }

    async function loadLowvyn(product) {
        const url = historyLookupUrl(product);
        if (lowvynCache && lowvynCacheKey === url) return lowvynCache;
        const results = await Promise.all([
            lowvynCall('get_price_history', { idOrUrl: url, days: 365 }),
            lowvynCall('get_product', { idOrUrl: url }).catch(function () {
                return null;
            }),
        ]);
        const history = results[0];
        const details = results[1];
        if (historyLookupUrl(product) !== url) return lowvynCache;
        const points = history && Array.isArray(history.points) ? history.points : [];
        lowvynCache = {
            found: Boolean(history && history.found && points.length),
            points: points,
            title: (details && details.title) || '',
            explanation: (details && details.dealExplanation) || '',
            canonicalUrl: (history && history.found && history.canonicalUrl)
                || (details && details.found && details.canonicalUrl)
                || '',
            checkUrl: (history && history.checkUrl) || (details && details.checkUrl) || '',
            watchUrl: (details && details.watchUrl) || '',
        };
        lowvynCacheKey = url;
        return lowvynCache;
    }

    function setStatus(text) {
        statusText = text || '';
        const el = document.getElementById('ctpr-status');
        if (el) el.textContent = statusText;
    }

    function clear(el) {
        while (el.firstChild) el.removeChild(el.firstChild);
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }

    function sparkline(points) {
        const width = 320;
        const height = 52;
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
        svg.setAttribute('class', 'ctpr-spark');
        svg.setAttribute('role', 'img');
        svg.setAttribute('aria-label', 'Price history');
        const prices = points.map(function (point) { return point.price; });
        const min = Math.min.apply(null, prices);
        const max = Math.max.apply(null, prices);
        const span = max - min || 1;
        const coords = prices.map(function (price, index) {
            const x = 2 + (index * (width - 4)) / Math.max(prices.length - 1, 1);
            const y = 4 + (1 - (price - min) / span) * (height - 8);
            return x.toFixed(1) + ',' + y.toFixed(1);
        }).join(' ');
        const line = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
        line.setAttribute('points', coords);
        svg.appendChild(line);
        return svg;
    }

    function currentSku(product) {
        const select = document.getElementById('ctpr-sku');
        if (select && select.value) return select.value;
        return pinnedSku || product.variant || product.base;
    }

    function externalLink(className, text, href) {
        const link = el('a', className, text);
        link.href = href;
        link.target = '_blank';
        link.rel = 'noreferrer';
        return link;
    }

    function renderHistory(product) {
        const root = document.getElementById('ctpr-history');
        if (!root) return;
        clear(root);
        const payload = lowvynCache;
        root.appendChild(el('h2', 'ctpr-h', 'Price history'));
        const links = el('p', 'ctpr-links');
        const chartHref = (payload && payload.canonicalUrl)
            || (payload && payload.checkUrl)
            || ('https://lowvyn.com/check-deal?url=' + encodeURIComponent(historyLookupUrl(product)));
        links.appendChild(externalLink(
            'ctpr-chart',
            payload && payload.canonicalUrl ? 'Open the Lowvyn chart' : 'Track this on Lowvyn',
            chartHref,
        ));
        if (payload && payload.watchUrl && payload.found) {
            links.appendChild(document.createTextNode(' · '));
            links.appendChild(externalLink('', 'Email when it drops', payload.watchUrl));
        }
        root.appendChild(links);

        if (!historyStats) {
            root.appendChild(el('p', 'ctpr-muted', 'Lowvyn has no saved history for this product.'));
            return;
        }
        const stats = historyStats;
        root.appendChild(sparkline(stats.points));
        const list = el('ul', 'ctpr-stats');
        list.appendChild(el('li', '', 'Lowest ' + money(stats.low.price) + ' on ' + formatDate(stats.low.date)));
        list.appendChild(el('li', '', 'Highest ' + money(stats.high.price) + ' on ' + formatDate(stats.high.date)));
        list.appendChild(el('li', '', 'Last recorded ' + money(stats.last.price) + ' on ' + formatDate(stats.last.date)));
        root.appendChild(list);
        root.appendChild(el(
            'p',
            'ctpr-note',
            'Lowvyn records the Toronto store (store 64). Your store can differ.',
        ));
        if (payload && payload.explanation) {
            root.appendChild(el('p', 'ctpr-verdict', payload.explanation));
        }

        if (homeOffer && homeOffer.price != null) {
            const delta = homeOffer.price - stats.low.price;
            let sentence;
            if (Math.abs(delta) < 0.005) {
                sentence = 'Your store matches the lowest price Lowvyn recorded, ' + money(homeOffer.price) + '.';
            } else if (delta > 0) {
                sentence = 'Your store is ' + money(homeOffer.price) + ', which is '
                    + money(delta) + ' above the lowest price Lowvyn recorded.';
            } else {
                sentence = 'Your store is ' + money(homeOffer.price) + ', which is '
                    + money(Math.abs(delta)) + ' under the lowest price Lowvyn recorded.';
            }
            root.appendChild(el('p', 'ctpr-verdict', sentence));
        }

        const recent = stats.points.slice(-8).reverse();
        const log = el('ul', 'ctpr-log');
        recent.forEach(function (point) {
            log.appendChild(el('li', '', formatDate(point.date) + '  ' + money(point.price)));
        });
        root.appendChild(log);
    }

    function storeHref(store) {
        if (!store.url) return '';
        if (/^https?:/i.test(store.url)) return store.url;
        return 'https://www.canadiantire.ca' + (store.url.charAt(0) === '/' ? store.url : '/' + store.url);
    }

    function renderResults(homeId) {
        const root = document.getElementById('ctpr-results');
        if (!root) return;
        clear(root);
        if (!storeRows) return;
        if (!storeRows.length) {
            root.appendChild(el('p', 'ctpr-muted', 'No stores came back inside that radius.'));
            return;
        }
        const priced = storeRows.filter(function (row) { return row.offer && row.offer.price != null; });
        const inStock = priced.filter(function (row) {
            return row.offer.stock == null || row.offer.stock > 0;
        });
        const byPrice = function (a, b) { return a.offer.price - b.offer.price; };
        const cheapest = inStock.slice().sort(byPrice)[0] || priced.slice().sort(byPrice)[0];
        const homeRow = storeRows.find(function (row) { return row.store.id === homeId; });
        if (cheapest && cheapest.offer) {
            let summary = 'Lowest ' + (inStock.length ? 'in stock' : 'price') + ': '
                + money(cheapest.offer.price) + ' at ' + (cheapest.store.name || ('Store ' + cheapest.store.id));
            if (cheapest.store.distanceKm != null) {
                summary += ' (' + cheapest.store.distanceKm.toFixed(1) + ' km)';
            }
            if (homeRow && homeRow.offer && homeRow.offer.price != null) {
                const save = homeRow.offer.price - cheapest.offer.price;
                if (save > 0.009 && cheapest.store.id !== homeId) {
                    summary += '. That is ' + money(save) + ' less than your store.';
                } else if (cheapest.store.id === homeId) {
                    summary = 'Your store has the lowest price inside this radius ('
                        + money(homeRow.offer.price) + ').';
                }
            }
            root.appendChild(el('p', 'ctpr-verdict', summary));
        }

        const ordered = storeRows.slice().sort(function (a, b) {
            const ap = a.offer && a.offer.price != null ? a.offer.price : Infinity;
            const bp = b.offer && b.offer.price != null ? b.offer.price : Infinity;
            const aStock = a.offer && a.offer.stock === 0 ? 1 : 0;
            const bStock = b.offer && b.offer.stock === 0 ? 1 : 0;
            if (aStock !== bStock) return aStock - bStock;
            if (ap !== bp) return ap - bp;
            return (a.store.distanceKm == null ? Infinity : a.store.distanceKm)
                - (b.store.distanceKm == null ? Infinity : b.store.distanceKm);
        });

        ordered.forEach(function (row) {
            const card = el('article', 'ctpr-card');
            if (row.store.id === homeId) card.classList.add('is-home');
            if (cheapest && row.store.id === cheapest.store.id && row.offer && row.offer.price != null) {
                card.classList.add('is-low');
            }
            const top = el('div', 'ctpr-card-top');
            const title = el('strong', '', row.store.name || ('Store ' + row.store.id));
            top.appendChild(title);
            const bits = [];
            if (row.store.id === homeId) bits.push('Home');
            if (cheapest && row.store.id === cheapest.store.id) bits.push('Lowest');
            if (row.store.distanceKm != null) bits.push(row.store.distanceKm.toFixed(1) + ' km');
            top.appendChild(el('span', 'ctpr-distance', bits.join(' · ')));
            card.appendChild(top);

            const where = [row.store.line, row.store.town, row.store.province].filter(Boolean).join(', ');
            if (where) card.appendChild(el('div', 'ctpr-muted', where));

            const offer = row.offer;
            const priceLine = el('div', 'ctpr-price');
            if (!offer || offer.price == null) {
                priceLine.textContent = row.error || 'No price returned';
            } else {
                priceLine.appendChild(el('span', 'ctpr-now', money(offer.price)));
                if (offer.was != null && offer.was > offer.price) {
                    priceLine.appendChild(el('s', 'ctpr-was', money(offer.was)));
                    const pct = Math.round((1 - offer.price / offer.was) * 100);
                    if (pct > 0) priceLine.appendChild(el('span', 'ctpr-off', pct + '% off'));
                }
            }
            card.appendChild(priceLine);

            const meta = [];
            if (offer) {
                if (offer.stock === 0) meta.push('Out of stock');
                else if (offer.stock > 0) meta.push(offer.stock + ' in stock');
                if (offer.message) meta.push(String(offer.message));
                if (offer.until) meta.push('Until ' + formatDate(offer.until));
                if (offer.shelf) meta.push(String(offer.shelf));
                if (homeRow && homeRow.offer && homeRow.offer.price != null && offer.price != null
                    && row.store.id !== homeId) {
                    const gap = homeRow.offer.price - offer.price;
                    if (gap > 0.009) meta.push(money(gap) + ' less than home');
                    else if (gap < -0.009) meta.push(money(Math.abs(gap)) + ' more than home');
                }
            }
            if (meta.length) card.appendChild(el('div', 'ctpr-meta', meta.join(' · ')));
            const href = storeHref(row.store);
            if (href) {
                const link = el('a', 'ctpr-store-link', 'Store page');
                link.href = href;
                link.target = '_blank';
                link.rel = 'noreferrer';
                card.appendChild(link);
            }
            root.appendChild(card);
        });
    }

    function ensureSkuSelect(choices, sku) {
        const host = document.getElementById('ctpr-sku-host');
        if (!host) return;
        const previous = document.getElementById('ctpr-sku');
        const keep = previous && choices.some(function (choice) { return choice.code === previous.value; })
            ? previous.value
            : '';
        clear(host);
        const useSku = keep || sku;
        pinnedSku = useSku;
        if (choices.length < 2) return;
        const label = el('label', 'ctpr-field', 'Variant');
        const select = document.createElement('select');
        select.id = 'ctpr-sku';
        choices.forEach(function (choice) {
            const option = document.createElement('option');
            option.value = choice.code;
            option.textContent = choice.label + (choice.name ? ' — ' + choice.name : '');
            if (choice.code === useSku) option.selected = true;
            select.appendChild(option);
        });
        select.addEventListener('change', function () {
            const product = productFromLocation();
            if (!product) return;
            homeOffer = null;
            storeRows = null;
            refreshHistory(product).catch(function (err) {
                setStatus(err.message || String(err));
            });
            const settings = readSettings();
            if (settings.storeId) {
                refreshHome(product, settings).catch(function (err) {
                    setStatus(err.message || String(err));
                });
            }
        });
        label.appendChild(select);
        host.appendChild(label);
    }

    function applyHistory(product) {
        historyStats = lowvynCache && lowvynCache.found
            ? summarizeHistory(lowvynCache.points)
            : null;
        const title = document.getElementById('ctpr-product');
        if (title) {
            title.textContent = (lowvynCache && lowvynCache.title)
                || (familyCache && familyCache.name)
                || ('Product ' + product.code);
        }
        renderHistory(product);
    }

    async function refreshHistory(product) {
        const url = historyLookupUrl(product);
        await loadLowvyn(product);
        if (historyLookupUrl(product) !== url) return;
        applyHistory(product);
    }

    function updateDetected() {
        const node = document.getElementById('ctpr-detected');
        if (!node) return;
        node.textContent = seenStoreId
            ? 'This page is priced for store ' + seenStoreId + '.'
            : 'Open the product and wait for the price to load, then use that store.';
    }

    async function originFor(settings) {
        try {
            const record = await fetchStoreRecord(settings.storeId);
            if (record && record.lat != null && record.lng != null) {
                return { store: record, lat: record.lat, lng: record.lng, approximate: false };
            }
        } catch (err) {
            if (!settings.postal) throw err;
        }
        if (!settings.postal) {
            throw new Error('Could not locate store ' + settings.storeId + '. Add a postal code and try again.');
        }
        const geo = await geocodePostal(settings.postal);
        return {
            store: { id: settings.storeId, name: 'Store ' + settings.storeId, distanceKm: 0 },
            lat: geo.lat,
            lng: geo.lng,
            approximate: true,
        };
    }

    async function mapPool(items, worker) {
        const results = new Array(items.length);
        let cursor = 0;
        async function run() {
            while (cursor < items.length) {
                const index = cursor;
                cursor += 1;
                results[index] = await worker(items[index], index);
                await sleep(STORE_PAUSE_MS);
            }
        }
        const workers = [];
        const count = Math.min(STORE_CONCURRENCY, items.length);
        for (let i = 0; i < count; i += 1) workers.push(run());
        await Promise.all(workers);
        return results;
    }

    async function refreshHome(product, settings) {
        const token = runToken;
        await waitForPageKey();
        if (token !== runToken) return;
        let choices = [{ code: product.base, label: product.base, name: '' }];
        try {
            const family = await fetchFamily(product, settings.storeId);
            choices = skuChoices(family, product);
        } catch (err) {
            /* The price call can still use the code in the URL. */
        }
        if (token !== runToken) return;
        ensureSkuSelect(choices, selectedSku(product, choices));
        const useSku = currentSku(product);
        homeOffer = await fetchOffer(product.pCode, useSku, settings.storeId);
        if (token !== runToken) return;
        applyHistory(product);
    }

    async function compare(product) {
        const settings = saveSettings();
        if (!settings.storeId) {
            setStatus('Enter your home store number first.');
            return;
        }
        const token = ++runToken;
        const button = document.getElementById('ctpr-go');
        if (button) button.disabled = true;
        storeRows = null;
        renderResults(settings.storeId);
        setStatus('Finding stores…');
        try {
            await waitForPageKey();
            if (token !== runToken) return;
            const origin = await originFor(settings);
            if (token !== runToken) return;
            if (origin.approximate) {
                setStatus('Store coordinates were unavailable. Searching around the postal code instead…');
            }
            let nearby = await fetchNearby(origin);
            nearby.forEach(function (store) {
                if (store.distanceKm == null && store.lat != null && store.lng != null) {
                    store.distanceKm = haversineKm(origin.lat, origin.lng, store.lat, store.lng);
                }
                if (store.id === settings.storeId) store.distanceKm = 0;
            });
            const home = nearby.find(function (store) { return store.id === settings.storeId; });
            if (!home) {
                nearby.unshift(Object.assign({}, origin.store, {
                    id: settings.storeId,
                    distanceKm: 0,
                    lat: origin.lat,
                    lng: origin.lng,
                }));
            }
            const inside = nearby.filter(function (store) {
                return store.distanceKm != null && store.distanceKm <= settings.radius + 0.05;
            }).sort(function (a, b) {
                return a.distanceKm - b.distanceKm;
            });
            const skipped = Math.max(0, inside.length - MAX_STORES);
            const chosen = inside.slice(0, MAX_STORES);
            if (!chosen.length) {
                const nearest = nearby.slice().sort(function (a, b) {
                    return (a.distanceKm == null ? Infinity : a.distanceKm)
                        - (b.distanceKm == null ? Infinity : b.distanceKm);
                })[0];
                storeRows = [];
                renderResults(settings.storeId);
                setStatus(nearest && nearest.distanceKm != null
                    ? 'No store inside ' + settings.radius + ' km. Nearest is '
                        + nearest.distanceKm.toFixed(1) + ' km away.'
                    : 'No stores inside ' + settings.radius + ' km.');
                return;
            }
            let choices = [{ code: product.base, label: product.base, name: '' }];
            try {
                const family = await fetchFamily(product, settings.storeId);
                choices = skuChoices(family, product);
            } catch (err) {
                /* continue with the URL code */
            }
            if (token !== runToken) return;
            ensureSkuSelect(choices, selectedSku(product, choices));
            const sku = currentSku(product);
            setStatus('Checking 0 of ' + chosen.length + '…');
            let done = 0;
            const rows = await mapPool(chosen, async function (store) {
                if (token !== runToken) return null;
                let offer = null;
                let error = '';
                try {
                    offer = await fetchOffer(product.pCode, sku, store.id);
                } catch (err) {
                    error = err.message || 'Price request failed';
                }
                done += 1;
                if (token === runToken) setStatus('Checking ' + done + ' of ' + chosen.length + '…');
                return { store: store, offer: offer, error: error };
            });
            if (token !== runToken) return;
            storeRows = rows.filter(Boolean);
            const homeRow = storeRows.find(function (row) { return row.store.id === settings.storeId; });
            if (homeRow && homeRow.offer) homeOffer = homeRow.offer;
            renderHistory(product);
            renderResults(settings.storeId);
            let extra = skipped
                ? ' Checked the nearest ' + chosen.length + ' of ' + inside.length + ' stores inside the radius.'
                : '';
            if (nearby.length >= 50) {
                const farthest = nearby.slice().sort(function (a, b) {
                    return (a.distanceKm == null ? -1 : a.distanceKm) - (b.distanceKm == null ? -1 : b.distanceKm);
                }).pop();
                if (farthest && farthest.distanceKm != null && farthest.distanceKm <= settings.radius) {
                    extra += ' The store list stopped at the 50 nearest.';
                }
            }
            const approx = origin.approximate ? ' Distances use the postal code area, not the store door.' : '';
            setStatus('Compared ' + storeRows.length + ' stores within ' + settings.radius + ' km.' + extra + approx);
        } catch (err) {
            if (token !== runToken) return;
            const status = err && err.status;
            if (status === 401) {
                setStatus('Canadian Tire rejected the API key. Reload the product page, then compare again.');
            } else if (status === 403) {
                setStatus('Canadian Tire blocked the request. Reload the page, let the product finish loading, then compare again.');
            } else {
                setStatus(err.message || String(err));
            }
        } finally {
            if (button && token === runToken) button.disabled = false;
        }
    }

    function showPanel(on) {
        const panel = document.getElementById('ctpr');
        if (!panel) return;
        if (on) panel.removeAttribute('hidden');
        else panel.setAttribute('hidden', '');
    }

    async function handleRoute() {
        const product = productFromLocation();
        if (!product) {
            activeProduct = '';
            showPanel(false);
            return;
        }
        showPanel(true);
        if (product.base === activeProduct && lowvynCache && lowvynCacheKey === historyLookupUrl(product)) {
            applyHistory(product);
            return;
        }
        activeProduct = product.base;
        pinnedSku = '';
        const skuHost = document.getElementById('ctpr-sku-host');
        if (skuHost) clear(skuHost);
        homeOffer = null;
        storeRows = null;
        historyStats = null;
        lowvynCache = null;
        lowvynCacheKey = '';
        familyCache = null;
        const token = ++runToken;
        setStatus('');
        renderResults('');
        const title = document.getElementById('ctpr-product');
        if (title) title.textContent = 'Product ' + product.code;
        const historyRoot = document.getElementById('ctpr-history');
        if (historyRoot) {
            clear(historyRoot);
            historyRoot.appendChild(el('p', 'ctpr-muted', 'Loading price history…'));
        }
        try {
            await loadLowvyn(product);
            if (token !== runToken) return;
            applyHistory(product);
        } catch (err) {
            if (token !== runToken) return;
            historyStats = null;
            lowvynCache = null;
            lowvynCacheKey = '';
            const root = document.getElementById('ctpr-history');
            if (root) {
                clear(root);
                root.appendChild(el('h2', 'ctpr-h', 'Price history'));
                const detail = err && err.status === 429
                    ? 'Lowvyn rate limit reached. Try again in a minute.'
                    : 'Lowvyn history is unavailable for this product (' + (err.message || 'error') + ').';
                root.appendChild(el('p', 'ctpr-muted', detail));
                root.appendChild(externalLink(
                    'ctpr-chart',
                    'Open Lowvyn',
                    'https://lowvyn.com/check-deal?url=' + encodeURIComponent(historyLookupUrl(product)),
                ));
            }
        }
        const settings = readSettings();
        if (token !== runToken) return;
        if (settings.storeId) {
            try {
                await refreshHome(product, settings);
            } catch (err) {
                if (token === runToken) setStatus(err.message || String(err));
            }
        }
        if (token !== runToken) return;
        if (settings.auto && settings.storeId) await compare(product);
    }

    function scheduleRoute() {
        clearTimeout(scheduleRoute.timer);
        scheduleRoute.timer = setTimeout(handleRoute, 300);
    }

    function mount() {
        if (document.getElementById('ctpr')) {
            panelReady = true;
            return;
        }
        const style = [
            '#ctpr{position:fixed;top:12px;right:12px;z-index:2147483646;width:min(360px,calc(100vw - 24px));max-height:calc(100vh - 24px);display:flex;flex-direction:column;background:#fff;color:#1a1a1a;border:1px solid #d9d9d9;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.18);font:13px/1.4 system-ui,sans-serif}',
            '#ctpr[hidden]{display:none !important}',
            '#ctpr *{box-sizing:border-box}',
            '#ctpr .ctpr-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;background:#c8102e;color:#fff;border-radius:10px 10px 0 0}',
            '#ctpr .ctpr-head button{background:transparent;color:#fff;border:0;font:inherit;cursor:pointer}',
            '#ctpr .ctpr-body{overflow:auto;padding:10px;display:flex;flex-direction:column;gap:10px}',
            '#ctpr.is-min .ctpr-body{display:none}',
            '#ctpr.is-min{width:auto}',
            '#ctpr h2{margin:0 0 6px;font-size:13px}',
            '#ctpr p{margin:0}',
            '#ctpr .ctpr-product{font-weight:600}',
            '#ctpr .ctpr-muted{color:#555}',
            '#ctpr .ctpr-note{color:#6a4b00;background:#fff6df;padding:6px 8px;border-radius:6px}',
            '#ctpr .ctpr-verdict{background:#f4f7f4;padding:6px 8px;border-radius:6px}',
            '#ctpr .ctpr-spark{width:100%;height:52px;background:#fafafa;border-radius:6px}',
            '#ctpr .ctpr-spark polyline{fill:none;stroke:#c8102e;stroke-width:2}',
            '#ctpr ul{margin:6px 0 0;padding-left:18px}',
            '#ctpr a{color:#9d0018}',
            '#ctpr .ctpr-controls{display:flex;flex-wrap:wrap;gap:8px;align-items:end}',
            '#ctpr label{display:flex;flex-direction:column;gap:2px;font-size:12px}',
            '#ctpr input,#ctpr select{font:inherit;padding:4px 6px;border:1px solid #ccc;border-radius:4px;background:#fff;color:#1a1a1a}',
            '#ctpr .ctpr-store{width:6em}#ctpr .ctpr-radius{width:5em}#ctpr .ctpr-postal{width:8em}',
            '#ctpr button.ctpr-go,#ctpr button.ctpr-use{font:inherit;border-radius:4px;padding:6px 10px;cursor:pointer}',
            '#ctpr button.ctpr-go{background:#c8102e;color:#fff;border:0}',
            '#ctpr button.ctpr-go:disabled{opacity:.6;cursor:wait}',
            '#ctpr button.ctpr-use{background:#f3f3f3;color:#222;border:1px solid #ccc}',
            '#ctpr .ctpr-check{flex-direction:row;align-items:center;gap:6px}',
            '#ctpr .ctpr-card{border:1px solid #e6e6e6;border-radius:8px;padding:8px;margin-top:8px}',
            '#ctpr .ctpr-card.is-low{border-color:#1b7f3a;background:#f3faf4}',
            '#ctpr .ctpr-card.is-home{box-shadow:inset 3px 0 0 #c8102e}',
            '#ctpr .ctpr-card-top{display:flex;justify-content:space-between;gap:8px}',
            '#ctpr .ctpr-price{margin-top:4px;display:flex;gap:8px;align-items:baseline}',
            '#ctpr .ctpr-now{font-size:16px;font-weight:700}',
            '#ctpr .ctpr-was{color:#666}',
            '#ctpr .ctpr-off{color:#1b7f3a;font-weight:600}',
            '#ctpr .ctpr-meta{color:#333;margin-top:2px}',
        ].join('');
        if (typeof GM_addStyle === 'function') GM_addStyle(style);
        else {
            const tag = document.createElement('style');
            tag.textContent = style;
            document.documentElement.appendChild(tag);
        }

        const panel = el('aside');
        panel.id = 'ctpr';
        panel.setAttribute('hidden', '');
        const head = el('div', 'ctpr-head');
        head.appendChild(el('span', '', 'Price radar'));
        const min = el('button', '', 'Hide');
        min.type = 'button';
        min.setAttribute('aria-label', 'Collapse price radar');
        min.addEventListener('click', function () {
            panel.classList.toggle('is-min');
            const collapsed = panel.classList.contains('is-min');
            min.textContent = collapsed ? 'Show' : 'Hide';
            GM_setValue('collapsed', collapsed);
        });
        head.appendChild(min);
        panel.appendChild(head);

        const body = el('div', 'ctpr-body');
        body.appendChild(el('p', 'ctpr-product'));
        body.id = 'ctpr-body';
        const productName = body.firstChild;
        productName.id = 'ctpr-product';

        const history = el('section');
        history.id = 'ctpr-history';
        body.appendChild(history);

        const controls = el('div', 'ctpr-controls');
        const storeLabel = el('label', 'ctpr-field', 'Home store');
        const storeInput = document.createElement('input');
        storeInput.id = 'ctpr-store';
        storeInput.className = 'ctpr-store';
        storeInput.inputMode = 'numeric';
        storeInput.placeholder = '364';
        storeInput.value = GM_getValue('homeStoreId', '');
        storeLabel.appendChild(storeInput);
        controls.appendChild(storeLabel);

        const useBtn = el('button', 'ctpr-use', 'Use page store');
        useBtn.type = 'button';
        useBtn.addEventListener('click', function () {
            if (!seenStoreId) {
                setStatus('This page has not reported a store yet. Pick your store in the site header, reload, then try again.');
                return;
            }
            storeInput.value = seenStoreId;
            saveSettings();
            setStatus('Home store set to ' + seenStoreId + '.');
        });
        controls.appendChild(useBtn);

        const radiusLabel = el('label', 'ctpr-field', 'Radius (km)');
        const radiusInput = document.createElement('input');
        radiusInput.id = 'ctpr-radius';
        radiusInput.className = 'ctpr-radius';
        radiusInput.type = 'number';
        radiusInput.min = '1';
        radiusInput.max = String(RADIUS_MAX);
        radiusInput.step = '1';
        radiusInput.value = String(savedRadius());
        radiusLabel.appendChild(radiusInput);
        controls.appendChild(radiusLabel);

        const postalLabel = el('label', 'ctpr-field', 'Postal code');
        const postalInput = document.createElement('input');
        postalInput.id = 'ctpr-postal';
        postalInput.className = 'ctpr-postal';
        postalInput.placeholder = 'A1A 1A1';
        postalInput.autocomplete = 'postal-code';
        postalInput.title = 'Used only when the store number has no map location. The radius is then measured from that postal-code area.';
        postalLabel.appendChild(postalInput);
        controls.appendChild(postalLabel);

        const autoLabel = el('label', 'ctpr-check');
        const auto = document.createElement('input');
        auto.id = 'ctpr-auto';
        auto.type = 'checkbox';
        auto.checked = Boolean(GM_getValue('autoCompare', false));
        autoLabel.appendChild(auto);
        autoLabel.appendChild(document.createTextNode(' Compare when a product opens'));
        controls.appendChild(autoLabel);

        const go = el('button', 'ctpr-go', 'Compare nearby stores');
        go.id = 'ctpr-go';
        go.type = 'button';
        go.addEventListener('click', function () {
            const product = productFromLocation();
            if (!product) return;
            compare(product);
        });
        controls.appendChild(go);
        body.appendChild(controls);
        body.appendChild(el('p', 'ctpr-muted'));
        body.lastChild.id = 'ctpr-detected';
        const skuHost = el('div');
        skuHost.id = 'ctpr-sku-host';
        body.appendChild(skuHost);
        const status = el('p', 'ctpr-muted');
        status.id = 'ctpr-status';
        body.appendChild(status);
        const results = el('section');
        results.id = 'ctpr-results';
        body.appendChild(results);
        panel.appendChild(body);
        document.documentElement.appendChild(panel);
        if (GM_getValue('collapsed', false)) {
            panel.classList.add('is-min');
            min.textContent = 'Show';
        }
        updateDetected();
        panelReady = true;
        storeInput.addEventListener('change', saveSettings);
        radiusInput.addEventListener('change', saveSettings);
        auto.addEventListener('change', saveSettings);
    }

    function boot() {
        mount();
        scheduleRoute();
        const nativePush = page.history.pushState;
        const nativeReplace = page.history.replaceState;
        page.history.pushState = function () {
            const result = nativePush.apply(this, arguments);
            scheduleRoute();
            return result;
        };
        page.history.replaceState = function () {
            const result = nativeReplace.apply(this, arguments);
            scheduleRoute();
            return result;
        };
        page.addEventListener('popstate', scheduleRoute);
        GM_registerMenuCommand('Canadian Tire: compare this product', function () {
            const product = productFromLocation();
            if (!product) {
                showPanel(true);
                setStatus('Open a product page first.');
                return;
            }
            const panel = document.getElementById('ctpr');
            if (panel) panel.classList.remove('is-min');
            compare(product);
        });
    }

    try {
        installHooks();
    } catch (err) {
        /* The page still works if the hook cannot be installed. */
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
}());
