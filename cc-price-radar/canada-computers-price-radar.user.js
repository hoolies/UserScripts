// ==UserScript==
// @name         Canada Computers Price Radar
// @namespace    cc-price-radar
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/hoolies/UserScripts/main/cc-price-radar/canada-computers-price-radar.user.js
// @downloadURL  https://raw.githubusercontent.com/hoolies/UserScripts/main/cc-price-radar/canada-computers-price-radar.user.js
// @description  On a Canada Computers product page, show Lowvyn price history and which nearby stores have that product in stock.
// @match        https://www.canadacomputers.com/*
// @match        https://canadacomputers.com/*
// @connect      api.lowvyn.com
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// ==/UserScript==
//
// Install: open the raw URL below. Tampermonkey installs it and checks that URL for updates.
// A newer copy is installed only when @version here is higher than the installed copy.
// https://raw.githubusercontent.com/hoolies/UserScripts/main/cc-price-radar/canada-computers-price-radar.user.js
// Open a product page. Set your home store (or click "Use page store") and the radius.

(function () {
    'use strict';

    const RADIUS_DEFAULT = 25;
    const RADIUS_MAX = 400;
    const LOWVYN = 'https://api.lowvyn.com/mcp';

    let historyToken = 0;
    let compareToken = 0;
    let historyPayload = null;
    let productInfo = null;
    let storeRows = null;

    function sleep(ms) {
        return new Promise(function (resolve) {
            setTimeout(resolve, ms);
        });
    }

    function cookie(name) {
        const parts = document.cookie ? document.cookie.split('; ') : [];
        const prefix = name + '=';
        for (let i = 0; i < parts.length; i += 1) {
            if (parts[i].indexOf(prefix) === 0) return decodeURIComponent(parts[i].slice(prefix.length));
        }
        return '';
    }

    function normPostal(value) {
        return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    }

    function normName(value) {
        return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    }

    function money(value) {
        if (value == null || !Number.isFinite(Number(value))) return '—';
        return new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(Number(value));
    }

    function formatDate(iso) {
        const time = Date.parse(iso);
        if (!Number.isFinite(time)) return '';
        return new Date(time).toLocaleDateString('en-CA', {
            year: 'numeric',
            month: 'short',
            day: 'numeric',
        });
    }

    function roundMoney(value) {
        const n = Number(value);
        if (!Number.isFinite(n)) return null;
        return Math.round(n * 100) / 100;
    }

    function parseQty(text) {
        const raw = String(text || '').trim();
        if (!raw) return { qty: null, plus: false, text: '' };
        const plus = raw.indexOf('+') !== -1;
        const n = parseInt(raw, 10);
        return { qty: Number.isFinite(n) ? n : null, plus: plus, text: raw };
    }

    function hasStock(store) {
        if (!store) return false;
        if (store.plus) return true;
        return store.qty != null && store.qty > 0;
    }

    function savedRadius() {
        const n = Number(GM_getValue('radiusKm', RADIUS_DEFAULT));
        if (!Number.isFinite(n) || n <= 0) return RADIUS_DEFAULT;
        return Math.min(RADIUS_MAX, n);
    }

    function productPage() {
        return document.body && document.body.id === 'product';
    }

    function productId() {
        const fromClass = (document.body.className || '').match(/product-id-(\d+)/);
        if (fromClass) return fromClass[1];
        const fromPath = location.pathname.match(/\/(\d{4,})\//);
        return fromPath ? fromPath[1] : '';
    }

    function readProductLd() {
        const scripts = document.querySelectorAll('script[type="application/ld+json"]');
        for (let i = 0; i < scripts.length; i += 1) {
            let data;
            try {
                data = JSON.parse(scripts[i].textContent);
            } catch (err) {
                continue;
            }
            const nodes = Array.isArray(data) ? data : [data];
            for (let j = 0; j < nodes.length; j += 1) {
                if (nodes[j] && nodes[j]['@type'] === 'Product') return nodes[j];
            }
        }
        return null;
    }

    function pageOffer() {
        const node = document.querySelector('#main [itemprop="price"], .product-prices [itemprop="price"]');
        const current = node ? roundMoney(String(node.textContent).replace(/[^0-9.]/g, '')) : null;
        const saveNode = document.querySelector('.product-prices .save-amount');
        let save = null;
        if (saveNode) {
            const match = saveNode.textContent.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
            if (match) save = roundMoney(match[1]);
        }
        const was = current != null && save != null ? roundMoney(current + save) : null;
        return { current: current, save: save, was: was };
    }

    function parseStores() {
        const modal = document.getElementById('checkothertores');
        const stores = [];
        if (!modal) return { online: '', stores: stores };
        const onlineBox = modal.querySelector('.online-box');
        let online = '';
        if (onlineBox) {
            const spans = onlineBox.querySelectorAll('span');
            online = spans.length ? spans[spans.length - 1].textContent.trim() : '';
        }
        const bodies = modal.querySelectorAll('.card-body');
        bodies.forEach(function (body) {
            const children = Array.prototype.slice.call(body.children);
            children.forEach(function (row, index) {
                const nameNode = row.querySelector && row.querySelector('.col-3');
                if (!nameNode) return;
                const qtyNode = row.querySelector('.shop-online-box');
                const qty = parseQty(qtyNode ? qtyNode.textContent : '');
                const button = row.querySelector('[data-whid]');
                const next = children[index + 1];
                const address = next && next.textContent ? next.textContent.replace(/\s+/g, ' ').trim() : '';
                const postalMatch = address.match(/[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d/);
                stores.push({
                    name: nameNode.textContent.replace(/\s+/g, ' ').trim(),
                    qty: qty.qty,
                    plus: qty.plus,
                    qtyText: qty.text,
                    whid: button ? button.getAttribute('data-whid') || '' : '',
                    preferred: /preferred|pr[eé]f[eé]r/i.test(row.textContent),
                    address: address,
                    postal: postalMatch ? normPostal(postalMatch[0]) : '',
                });
            });
        });
        const pageWhid = cookie('preferloc');
        if (pageWhid) {
            stores.forEach(function (store) {
                if (!store.whid && store.preferred) store.whid = pageWhid;
            });
        }
        return { online: online, stores: stores };
    }

    function storeKey(store) {
        return store.whid || store.postal || normName(store.name);
    }

    function gmPost(payload) {
        return new Promise(function (resolve, reject) {
            GM_xmlhttpRequest({
                method: 'POST',
                url: LOWVYN,
                headers: {
                    'Content-Type': 'application/json',
                    Accept: 'application/json, text/event-stream',
                },
                data: JSON.stringify(payload),
                timeout: 25000,
                onload: function (res) {
                    if (res.status < 200 || res.status >= 300) {
                        reject(new Error('Lowvyn HTTP ' + res.status));
                        return;
                    }
                    resolve(res.responseText);
                },
                onerror: function () {
                    reject(new Error('Lowvyn network error'));
                },
                ontimeout: function () {
                    reject(new Error('Lowvyn timed out'));
                },
            });
        });
    }

    function parseMcp(text) {
        const lines = String(text || '').split(/\r?\n/);
        for (let i = 0; i < lines.length; i += 1) {
            if (lines[i].indexOf('data:') !== 0) continue;
            const outer = JSON.parse(lines[i].slice(5).trim());
            if (outer.error) throw new Error(outer.error.message || 'Lowvyn request failed');
            const content = outer.result && outer.result.content && outer.result.content[0];
            if (!content || !content.text) throw new Error('Lowvyn returned an empty result');
            return JSON.parse(content.text);
        }
        throw new Error('Lowvyn returned an unreadable response');
    }

    function lowvynCall(name, args) {
        return gmPost({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: name, arguments: args },
        }).then(parseMcp);
    }

    function changePoints(points) {
        const out = [];
        (points || []).forEach(function (point) {
            const price = roundMoney(point.price);
            if (price == null || !point.date) return;
            if (!out.length || out[out.length - 1].price !== price) {
                out.push({ date: point.date, price: price });
            }
        });
        return out;
    }

    function clear(node) {
        while (node.firstChild) node.removeChild(node.firstChild);
    }

    function el(tag, className, text) {
        const node = document.createElement(tag);
        if (className) node.className = className;
        if (text != null) node.textContent = text;
        return node;
    }

    function setStatus(text) {
        const node = document.getElementById('ccpr-status');
        if (node) node.textContent = text || '';
    }

    function sparkline(points) {
        const width = 320;
        const height = 52;
        const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
        svg.setAttribute('class', 'ccpr-spark');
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

    function renderHistory() {
        const root = document.getElementById('ccpr-history');
        if (!root) return;
        clear(root);
        root.appendChild(el('h2', 'ccpr-h', 'Price history'));
        const info = historyPayload;
        if (!info || !info.found) {
            root.appendChild(el('p', 'ccpr-muted', 'Lowvyn has no saved history for this product.'));
            return;
        }
        if (info.canonicalUrl) {
            const link = el('a', '', 'Open the Lowvyn chart');
            link.href = info.canonicalUrl;
            link.target = '_blank';
            link.rel = 'noreferrer';
            root.appendChild(link);
        }
        const changes = info.changes || [];
        if (changes.length) root.appendChild(sparkline(changes));
        const list = el('ul', 'ccpr-stats');
        if (info.lowestPrice != null) list.appendChild(el('li', '', 'Lowest tracked ' + money(info.lowestPrice)));
        if (info.highestPrice != null) list.appendChild(el('li', '', 'Highest tracked ' + money(info.highestPrice)));
        if (info.currentPrice != null) list.appendChild(el('li', '', 'Last tracked ' + money(info.currentPrice)));
        root.appendChild(list);
        if (info.dealExplanation) root.appendChild(el('p', 'ccpr-verdict', info.dealExplanation));
        const offer = pageOffer();
        if (offer.current != null && info.lowestPrice != null) {
            const delta = roundMoney(offer.current - info.lowestPrice);
            let sentence = 'This page lists ' + money(offer.current) + '.';
            if (offer.was != null && offer.save) {
                sentence += ' The page shows ' + money(offer.save) + ' off ' + money(offer.was) + '.';
            }
            if (Math.abs(delta) < 0.005) sentence += ' That matches the lowest tracked price.';
            else if (delta > 0) sentence += ' That is ' + money(delta) + ' above the lowest tracked price.';
            else sentence += ' That is ' + money(Math.abs(delta)) + ' under the lowest tracked price.';
            root.appendChild(el('p', '', sentence));
        }
        const recent = changes.slice(-8).reverse();
        if (recent.length) {
            const log = el('ul', 'ccpr-log');
            recent.forEach(function (point) {
                log.appendChild(el('li', '', formatDate(point.date) + '  ' + money(point.price)));
            });
            root.appendChild(log);
        }
    }

    function fillStoreSelect(stores) {
        const select = document.getElementById('ccpr-store');
        if (!select) return;
        const saved = GM_getValue('homeStore', '');
        const pageWhid = cookie('preferloc');
        clear(select);
        const placeholder = el('option', '', 'Choose a store');
        placeholder.value = '';
        select.appendChild(placeholder);
        stores.forEach(function (store) {
            const option = document.createElement('option');
            option.value = storeKey(store);
            const stock = store.qtyText ? ' · ' + store.qtyText : '';
            option.textContent = store.name + stock;
            option.dataset.whid = store.whid || '';
            option.dataset.postal = store.postal || '';
            select.appendChild(option);
        });
        const preferred = stores.find(function (store) { return store.preferred; });
        const cookieStore = stores.find(function (store) { return store.whid && store.whid === pageWhid; });
        const choice = saved || storeKey(preferred || cookieStore || {});
        if (choice) select.value = choice;
    }

    function selectedStore(stores) {
        const select = document.getElementById('ccpr-store');
        const value = select ? select.value : GM_getValue('homeStore', '');
        return stores.find(function (store) { return storeKey(store) === value; }) || null;
    }

    function renderResults(home, online) {
        const root = document.getElementById('ccpr-results');
        if (!root) return;
        clear(root);
        if (!storeRows) return;
        const offer = pageOffer();
        const inStock = storeRows.filter(hasStock);
        const nearest = inStock.slice().sort(function (a, b) {
            return a.distanceKm - b.distanceKm;
        })[0];
        let summary = storeRows.length + ' stores within this radius.';
        if (inStock.length) {
            summary = inStock.length + ' of them have stock.';
            if (nearest) {
                summary += ' Closest is ' + nearest.name;
                if (nearest.distanceKm != null) summary += ' (' + nearest.distanceKm.toFixed(1) + ' km)';
                if (nearest.qtyText) summary += ', ' + nearest.qtyText + ' on hand';
                summary += '.';
            }
        } else {
            summary += ' None of them list stock.';
        }
        if (online) summary += ' Online: ' + online + '.';
        root.appendChild(el('p', 'ccpr-verdict', summary));
        root.appendChild(el(
            'p',
            'ccpr-note',
            'Canada Computers lists one price on this page' + (offer.current != null ? ' (' + money(offer.current) + ')' : '')
                + '. The store list is stock within your radius.',
        ));
        storeRows.forEach(function (store) {
            const card = el('article', 'ccpr-card');
            if (home && storeKey(store) === storeKey(home)) card.classList.add('is-home');
            if (nearest && storeKey(store) === storeKey(nearest)) card.classList.add('is-low');
            const top = el('div', 'ccpr-card-top');
            top.appendChild(el('strong', '', store.name));
            const bits = [];
            if (home && storeKey(store) === storeKey(home)) bits.push('Home');
            if (nearest && storeKey(store) === storeKey(nearest)) bits.push('Closest in stock');
            if (store.distanceKm != null) bits.push(store.distanceKm.toFixed(1) + ' km');
            top.appendChild(el('span', '', bits.join(' · ')));
            card.appendChild(top);
            if (store.address) card.appendChild(el('div', 'ccpr-muted', store.address));
            const line = el('div', 'ccpr-price');
            if (offer.current != null) line.appendChild(el('span', 'ccpr-now', money(offer.current)));
            line.appendChild(el('span', '', hasStock(store)
                ? (store.qtyText + ' in stock')
                : 'Out of stock'));
            card.appendChild(line);
            root.appendChild(card);
        });
    }

    async function loadHistory(url) {
        const token = historyToken;
        const [productResult, historyResult] = await Promise.all([
            lowvynCall('get_product', { idOrUrl: url }).catch(function (err) { return { found: false, error: err.message }; }),
            lowvynCall('get_price_history', { idOrUrl: url, days: 365 }).catch(function () { return { found: false, points: [] }; }),
        ]);
        if (token !== historyToken) return;
        const points = (historyResult.points || []).slice().sort(function (a, b) {
            return Date.parse(a.date) - Date.parse(b.date);
        });
        const changes = changePoints(points);
        let lowest = productResult.lowestPrice;
        let highest = productResult.highestPrice;
        if (changes.length) {
            lowest = changes.reduce(function (min, point) { return Math.min(min, point.price); }, changes[0].price);
            highest = changes.reduce(function (max, point) { return Math.max(max, point.price); }, changes[0].price);
        }
        historyPayload = {
            found: Boolean(productResult.found || changes.length),
            title: productResult.title || '',
            canonicalUrl: productResult.canonicalUrl
                || (historyResult.productId ? 'https://lowvyn.com/product-detail/' + historyResult.productId : ''),
            currentPrice: productResult.currentPrice != null ? productResult.currentPrice : (changes.length ? changes[changes.length - 1].price : null),
            lowestPrice: lowest != null ? roundMoney(lowest) : null,
            highestPrice: highest != null ? roundMoney(highest) : null,
            dealExplanation: productResult.dealExplanation || '',
            changes: changes,
        };
        const title = document.getElementById('ccpr-product');
        if (title) {
            title.textContent = historyPayload.title || (productInfo && productInfo.name) || 'This product';
        }
        renderHistory();
    }

    async function storeDistances(postal) {
        const url = '/index.php?fc=module&controller=store&module=ps_languageselector&postcode='
            + encodeURIComponent(normPostal(postal)) + '&type=1';
        const res = await fetch(url, { credentials: 'include', headers: { Accept: 'application/json' } });
        if (!res.ok) throw new Error('Store search returned HTTP ' + res.status);
        const data = await res.json();
        return data.list || [];
    }

    function mergeStores(modalStores, apiStores, radius, home) {
        const byWhid = {};
        const byPostal = {};
        const byName = {};
        apiStores.forEach(function (store) {
            if (store.whid) byWhid[store.whid] = store;
            const postal = normPostal(store.postcode);
            if (postal) byPostal[postal] = store;
            if (store.name) byName[normName(store.name)] = store;
        });
        const farthestStore = apiStores.slice().sort(function (a, b) {
            return Number(a.distance) - Number(b.distance);
        }).pop();
        const rows = modalStores.map(function (store) {
            const hit = (store.whid && byWhid[store.whid])
                || (store.postal && byPostal[store.postal])
                || byName[normName(store.name)]
                || null;
            return {
                name: store.name,
                qty: store.qty,
                plus: store.plus,
                qtyText: store.qtyText,
                whid: store.whid || (hit && hit.whid) || '',
                postal: store.postal || normPostal(hit && hit.postcode),
                address: store.address || (hit ? [hit.address1, hit.city, hit.province_name, hit.postcode].filter(Boolean).join(', ') : ''),
                distanceKm: hit && hit.distance != null ? Number(hit.distance) : null,
            };
        }).filter(function (store) {
            return store.distanceKm != null && store.distanceKm <= radius + 0.05;
        });
        if (home && !rows.some(function (store) { return storeKey(store) === storeKey(home); })) {
            rows.unshift({
                name: home.name,
                qty: home.qty,
                plus: home.plus,
                qtyText: home.qtyText,
                whid: home.whid,
                postal: home.postal,
                address: home.address,
                distanceKm: 0,
            });
        }
        rows.forEach(function (store) {
            if (home && (store.whid && store.whid === home.whid || store.postal && store.postal === home.postal)) {
                store.distanceKm = 0;
            }
        });
        rows.sort(function (a, b) {
            const as = hasStock(a) ? 0 : 1;
            const bs = hasStock(b) ? 0 : 1;
            if (as !== bs) return as - bs;
            return a.distanceKm - b.distanceKm;
        });
        return {
            rows: rows,
            apiCount: apiStores.length,
            farthest: farthestStore && farthestStore.distance != null ? Number(farthestStore.distance) : null,
        };
    }

    async function compare() {
        const parsed = parseStores();
        const select = document.getElementById('ccpr-store');
        const radiusInput = document.getElementById('ccpr-radius');
        let radius = Number(radiusInput ? radiusInput.value : savedRadius());
        if (!Number.isFinite(radius) || radius <= 0) radius = RADIUS_DEFAULT;
        radius = Math.min(RADIUS_MAX, radius);
        GM_setValue('radiusKm', radius);
        const home = selectedStore(parsed.stores);
        if (!home) {
            setStatus('Choose your home store first.');
            return;
        }
        GM_setValue('homeStore', storeKey(home));
        if (!home.postal) {
            setStatus('That store has no postal code on this page, so the radius cannot be measured.');
            return;
        }
        const token = ++compareToken;
        const button = document.getElementById('ccpr-go');
        if (button) button.disabled = true;
        setStatus('Measuring distances from ' + home.name + '…');
        try {
            const apiStores = await storeDistances(home.postal);
            if (token !== compareToken) return;
            const merged = mergeStores(parsed.stores, apiStores, radius, home);
            storeRows = merged.rows;
            renderResults(home, parsed.online);
            let extra = '';
            if (merged.apiCount && merged.farthest != null && Number(merged.farthest) <= radius) {
                extra = ' The store search returned the ' + merged.apiCount + ' nearest stores.';
            }
            setStatus('Checked stores within ' + radius + ' km of ' + home.name + '.' + extra);
        } catch (err) {
            if (token === compareToken) setStatus(err.message || String(err));
        } finally {
            if (button && token === compareToken) button.disabled = false;
        }
    }

    async function handlePage() {
        const panel = document.getElementById('ccpr');
        if (!productPage() || !productId()) {
            if (panel) panel.setAttribute('hidden', '');
            return;
        }
        panel.removeAttribute('hidden');
        const ld = readProductLd();
        productInfo = {
            id: productId(),
            name: (ld && ld.name) || document.title,
            url: location.href.split('#')[0].split('?')[0],
        };
        const title = document.getElementById('ccpr-product');
        if (title) title.textContent = productInfo.name;
        const parsed = parseStores();
        fillStoreSelect(parsed.stores);
        storeRows = null;
        renderResults(null, '');
        historyPayload = null;
        const history = document.getElementById('ccpr-history');
        if (history) {
            clear(history);
            history.appendChild(el('p', 'ccpr-muted', 'Loading price history…'));
        }
        const token = ++historyToken;
        try {
            await loadHistory(productInfo.url);
        } catch (err) {
            if (token !== historyToken) return;
            if (history) {
                clear(history);
                history.appendChild(el('p', 'ccpr-muted', err.message || 'Price history is unavailable.'));
            }
        }
        const auto = document.getElementById('ccpr-auto');
        if (auto && auto.checked && document.getElementById('ccpr-store').value) {
            await sleep(0);
            if (token === historyToken) await compare();
        }
    }

    function mount() {
        if (document.getElementById('ccpr')) return;
        const style = [
            '#ccpr{position:fixed;top:12px;right:12px;z-index:2147483646;width:min(360px,calc(100vw - 24px));max-height:calc(100vh - 24px);display:flex;flex-direction:column;background:#fff;color:#1a1a1a;border:1px solid #d9d9d9;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,.18);font:13px/1.4 system-ui,sans-serif}',
            '#ccpr[hidden]{display:none !important}',
            '#ccpr *{box-sizing:border-box}',
            '#ccpr .ccpr-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;background:#1c4ac4;color:#fff;border-radius:10px 10px 0 0}',
            '#ccpr .ccpr-head button{background:transparent;color:#fff;border:0;font:inherit;cursor:pointer}',
            '#ccpr .ccpr-body{overflow:auto;padding:10px;display:flex;flex-direction:column;gap:10px}',
            '#ccpr.is-min .ccpr-body{display:none}',
            '#ccpr.is-min{width:auto}',
            '#ccpr h2{margin:0 0 6px;font-size:13px}',
            '#ccpr p{margin:0}',
            '#ccpr .ccpr-product{font-weight:600}',
            '#ccpr .ccpr-muted{color:#555}',
            '#ccpr .ccpr-note{color:#1a3f86;background:#eef3ff;padding:6px 8px;border-radius:6px}',
            '#ccpr .ccpr-verdict{background:#f4f7f4;padding:6px 8px;border-radius:6px}',
            '#ccpr .ccpr-spark{width:100%;height:52px;background:#fafafa;border-radius:6px}',
            '#ccpr .ccpr-spark polyline{fill:none;stroke:#1c4ac4;stroke-width:2}',
            '#ccpr ul{margin:6px 0 0;padding-left:18px}',
            '#ccpr a{color:#1c4ac4}',
            '#ccpr .ccpr-controls{display:flex;flex-wrap:wrap;gap:8px;align-items:end}',
            '#ccpr label{display:flex;flex-direction:column;gap:2px;font-size:12px}',
            '#ccpr input,#ccpr select{font:inherit;padding:4px 6px;border:1px solid #ccc;border-radius:4px;background:#fff;color:#1a1a1a}',
            '#ccpr select{max-width:100%}',
            '#ccpr .ccpr-radius{width:5em}',
            '#ccpr button.ccpr-go,#ccpr button.ccpr-use{font:inherit;border-radius:4px;padding:6px 10px;cursor:pointer}',
            '#ccpr button.ccpr-go{background:#1c4ac4;color:#fff;border:0}',
            '#ccpr button.ccpr-go:disabled{opacity:.6;cursor:wait}',
            '#ccpr button.ccpr-use{background:#f3f3f3;color:#222;border:1px solid #ccc}',
            '#ccpr .ccpr-check{flex-direction:row;align-items:center;gap:6px}',
            '#ccpr .ccpr-card{border:1px solid #e6e6e6;border-radius:8px;padding:8px;margin-top:8px}',
            '#ccpr .ccpr-card.is-low{border-color:#1b7f3a;background:#f3faf4}',
            '#ccpr .ccpr-card.is-home{box-shadow:inset 3px 0 0 #1c4ac4}',
            '#ccpr .ccpr-card-top{display:flex;justify-content:space-between;gap:8px}',
            '#ccpr .ccpr-price{margin-top:4px;display:flex;gap:8px;align-items:baseline;flex-wrap:wrap}',
            '#ccpr .ccpr-now{font-size:16px;font-weight:700}',
        ].join('');
        if (typeof GM_addStyle === 'function') GM_addStyle(style);
        else {
            const tag = document.createElement('style');
            tag.textContent = style;
            document.documentElement.appendChild(tag);
        }

        const panel = el('aside');
        panel.id = 'ccpr';
        panel.setAttribute('hidden', '');
        const head = el('div', 'ccpr-head');
        head.appendChild(el('span', '', 'Price radar'));
        const min = el('button', '', 'Hide');
        min.type = 'button';
        min.addEventListener('click', function () {
            panel.classList.toggle('is-min');
            const collapsed = panel.classList.contains('is-min');
            min.textContent = collapsed ? 'Show' : 'Hide';
            GM_setValue('collapsed', collapsed);
        });
        head.appendChild(min);
        panel.appendChild(head);

        const body = el('div', 'ccpr-body');
        body.appendChild(el('p', 'ccpr-product'));
        body.firstChild.id = 'ccpr-product';
        const history = el('section');
        history.id = 'ccpr-history';
        body.appendChild(history);

        const controls = el('div', 'ccpr-controls');
        const storeLabel = el('label', '', 'Home store');
        const select = document.createElement('select');
        select.id = 'ccpr-store';
        storeLabel.appendChild(select);
        controls.appendChild(storeLabel);

        const useBtn = el('button', 'ccpr-use', 'Use page store');
        useBtn.type = 'button';
        useBtn.addEventListener('click', function () {
            const parsed = parseStores();
            const pageWhid = cookie('preferloc');
            const home = parsed.stores.find(function (store) { return store.preferred; })
                || parsed.stores.find(function (store) { return store.whid && store.whid === pageWhid; });
            if (!home) {
                setStatus('This page has not marked a preferred store. Pick one in the Canada Computers header, then try again.');
                return;
            }
            select.value = storeKey(home);
            GM_setValue('homeStore', storeKey(home));
            setStatus('Home store set to ' + home.name + '.');
        });
        controls.appendChild(useBtn);

        const radiusLabel = el('label', '', 'Radius (km)');
        const radius = document.createElement('input');
        radius.id = 'ccpr-radius';
        radius.className = 'ccpr-radius';
        radius.type = 'number';
        radius.min = '1';
        radius.max = String(RADIUS_MAX);
        radius.step = '1';
        radius.value = String(savedRadius());
        radiusLabel.appendChild(radius);
        controls.appendChild(radiusLabel);

        const autoLabel = el('label', 'ccpr-check');
        const auto = document.createElement('input');
        auto.id = 'ccpr-auto';
        auto.type = 'checkbox';
        auto.checked = Boolean(GM_getValue('autoCompare', false));
        autoLabel.appendChild(auto);
        autoLabel.appendChild(document.createTextNode(' Compare when a product opens'));
        controls.appendChild(autoLabel);

        const go = el('button', 'ccpr-go', 'Compare nearby stores');
        go.id = 'ccpr-go';
        go.type = 'button';
        go.addEventListener('click', function () {
            compare();
        });
        controls.appendChild(go);
        body.appendChild(controls);

        const status = el('p', 'ccpr-muted');
        status.id = 'ccpr-status';
        body.appendChild(status);
        const results = el('section');
        results.id = 'ccpr-results';
        body.appendChild(results);
        panel.appendChild(body);
        document.documentElement.appendChild(panel);
        if (GM_getValue('collapsed', false)) {
            panel.classList.add('is-min');
            min.textContent = 'Show';
        }
        select.addEventListener('change', function () {
            if (select.value) GM_setValue('homeStore', select.value);
        });
        radius.addEventListener('change', function () {
            GM_setValue('radiusKm', savedRadiusFromInput());
        });
        auto.addEventListener('change', function () {
            GM_setValue('autoCompare', auto.checked);
        });
    }

    function savedRadiusFromInput() {
        const radius = document.getElementById('ccpr-radius');
        let n = Number(radius ? radius.value : savedRadius());
        if (!Number.isFinite(n) || n <= 0) n = RADIUS_DEFAULT;
        return Math.min(RADIUS_MAX, n);
    }

    mount();
    handlePage();
    GM_registerMenuCommand('Canada Computers: compare this product', function () {
        const panel = document.getElementById('ccpr');
        if (!productPage()) {
            if (panel) {
                panel.removeAttribute('hidden');
                setStatus('Open a product page first.');
            }
            return;
        }
        if (panel) panel.classList.remove('is-min');
        compare();
    });
}());
