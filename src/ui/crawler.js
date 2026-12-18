import { Mode, getValidQueueIds, getQueueId } from '../mode.js';
import Utils from '../generalUtils.js';

/**
 * Global champion data crawl engine.
 *
 * Performs a controlled BFS over the ARAM/Mayhem player network, collecting
 * unique games and accumulating champion-level statistics.
 *
 * Entry points:
 *   startCrawl(myPuuid, sgpServer, rsoToken, targetPatch, onProgress)
 *   cancelCrawl()
 *   isCrawlRunning()
 *
 * onProgress is called with:
 *   { phase, totalGames, visitedPlayers, queueSize, message, error? }
 *   phase: 'running' | 'done' | 'cancelled' | 'error'
 */

import {
    VALID_QUEUE_IDS,
    BLACKLIST_ITEM_IDS,
    CRAWL_BATCH_SIZE,
    BOOT_IDS,
} from '../config.js';
import { getSettings } from './settings.js';
import { deriveOrderedBuild, smoothedWinRate } from '../analysis.js';
import {
    readCrawlState,
    saveCrawlState,
    commitCrawlState,
    clearCrawlState,
    readRawGlobalStats,
    clearGlobalStatsCache,
    stripGameRecordsFromStore,
    writeFinalCrawlStats,
} from '../globalCache.js';
import { toPatchLabel } from './patchFilter.js';
import { readCacheIndex } from '../cache.js';

// Game buffer - holds g[] packed game records in memory for the entire crawl.
// Written to DataStore in a single operation at crawl end together with the
// accumulator's s[] stats.  Zero writes to md-global-stats during the crawl;
// saveCrawlState() keeps crawl state in memory only - commitCrawlState()
// flushes it once at crawl end alongside the stats write.
// This eliminates the repeated 20-60 MB JSON serialisation cycles that caused
// 3.5 GB V8 heap fragmentation.

let _gameBuffer = {};
let _gameBufferCount = 0;

function _bufferGameRecord(champId, packedRec) {
    if (!_gameBuffer[champId]) _gameBuffer[champId] = [];
    _gameBuffer[champId].push(packedRec);
    _gameBufferCount++;
}

/**
 * Persist final crawl results: build complete stats from the in-memory
 * accumulator (s[]) and game buffer (g[]), write to DataStore once.
 */
function _persistFinalStats(accum, patch, mode = Mode.OFFICIAL) {
    try {
        writeFinalCrawlStats({
            champions: accum.champions,
            gameRecords: _gameBuffer,
            patch,
            totalGames: accum.totalGames,
            visitedCount: accum.visited ? accum.visited.size : 0,
            seenPatches: accum.seenPatches,
        }, mode);
    } catch (e) {
        Utils.Debug.error('[MD-Crawler] _persistFinalStats failed:', e);
    } finally {
        _gameBuffer = {};
        _gameBufferCount = 0;
    }
}

function _releaseMemory(accum, queue) {
    try {
        if (accum.processedGameIds) accum.processedGameIds.clear();
        if (accum.visited) accum.visited.clear();
        accum.champions = {};
        accum.processedGameIds = null;
        accum.visited = null;
        queue.length = 0;
    } catch (e) {}
    _gameBuffer = {};
    _gameBufferCount = 0;
}

// Module-level state

let _running    = false;
let _cancelFlag = false;

export function isCrawlRunning() { return _running; }
export function cancelCrawl() {
    _cancelFlag = true;
}

// Helpers

function delay(ms) {
    return new Promise(r => setTimeout(r, ms));
}

// RSO tokens are rotated by the client
// Refresh before that can happen and on 401 (guard).
const TOKEN_REFRESH_MS = 4 * 60 * 1000;

const FETCH_ATTEMPTS = 4;
const MAX_RETRY_AFTER_MS = 15000;
const MAX_CONSECUTIVE_FAILURES = 10;

async function refreshToken(tokenRef, force = false) {
    if (!force && Date.now() - tokenRef.fetchedAt < TOKEN_REFRESH_MS) return false;
    try {
        const ent = await Utils.LCU.get('/entitlements/v1/token');
        if (ent?.accessToken) {
            tokenRef.value = ent.accessToken;
            tokenRef.fetchedAt = Date.now();
            Utils.Debug.log('[MD-Crawler] SGP token refreshed');
            return true;
        }
    } catch (e) {
        Utils.Debug.error('[MD-Crawler] SGP token refresh failed:', e);
    }
    return false;
}

/** Fisher-Yates shuffle (in-place, returns array) */
function shuffle(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

/**
 * Fetches one batch of games for a PUUID
 * Retries 401, 429, 5xx and network errors with backoff.
 * Returns { games, failed }: failed is true only when every attempt failed,
 */
async function fetchRawBatch(puuid, sgpServer, tokenRef, startIndex, mode = Mode.OFFICIAL) {
    const tag = `q_${getQueueId(mode)}`;
    const url = `${sgpServer}/match-history-query/v1/products/lol/player/${puuid}/SUMMARY` +
                `?startIndex=${startIndex}&count=${CRAWL_BATCH_SIZE}&tag=${tag}`;

    for (let attempt = 0; attempt < FETCH_ATTEMPTS; attempt++) {
        const isLast = attempt === FETCH_ATTEMPTS - 1;
        let resp;
        try {
            resp = await fetch(url, {
                headers: { Authorization: `Bearer ${tokenRef.value}` },
            });
        } catch {
            if (!isLast) await delay(500 * 2 ** attempt);
            continue;
        }

        if (resp.status === 401) {
            Utils.Debug.warn(`[MD-Crawler] SGP 401 for ${puuid.slice(0, 8)}… - refreshing token and retrying`);
            const before = tokenRef.value;
            await refreshToken(tokenRef, true);
            if (tokenRef.value === before && !isLast) await delay(1000 * 2 ** attempt);
            continue;
        }

        if (resp.status === 429 || resp.status >= 500) {
            const retryAfter = Number(resp.headers.get('Retry-After')) * 1000;
            const wait = retryAfter > 0 ? Math.min(retryAfter, MAX_RETRY_AFTER_MS) : 1000 * 2 ** attempt;
            if (!isLast) await delay(wait);
            continue;
        }

        if (!resp.ok) {
            Utils.Debug.warn(`[MD-Crawler] SGP ${resp.status} for ${puuid.slice(0, 8)}… - skipped`);
            return { games: [], failed: false };
        }

        const data = await resp.json();
        return { games: data.games || [], failed: false };
    }

    Utils.Debug.warn(`[MD-Crawler] SGP request failed after retries for ${puuid.slice(0, 8)}…`);
    return { games: [], failed: true };
}

function isOlderPatch(label, target) {
    const [aMaj, aMin] = String(label).split('.').map(Number);
    const [bMaj, bMin] = String(target).split('.').map(Number);
    if (![aMaj, aMin, bMaj, bMin].every(Number.isFinite)) return false;
    return aMaj !== bMaj ? aMaj < bMaj : aMin < bMin;
}

/**
 * Processes a single raw game into the crawler's accumulator.
 * Returns the participant PUUIDs for queue expansion whether the game was newly accumulated (isValid)
 * and whether it is off-patch and strictly older than the target patch (olderThanTarget). Unknown or malformed versions are never reported as older.
 */
function processGame(rawGame, targetPatch, accum, mode = Mode.OFFICIAL) {
    const detail = rawGame.json;
    if (!detail) return { participants: [], isValid: false, olderThanTarget: false };
    if (!getValidQueueIds(mode).includes(detail.queueId)) return { participants: [], isValid: false, olderThanTarget: false };

    const participantPuuids = detail.participants.map(p => p.puuid).filter(Boolean);

    // Patch filter skip STATS accumulation if not on the target patch
    const gamePatch = toPatchLabel(detail.gameVersion || '');
    if (targetPatch && gamePatch !== targetPatch) {
        return { participants: participantPuuids, isValid: false, olderThanTarget: isOlderPatch(gamePatch, targetPatch) };
    }
    if (gamePatch && gamePatch !== 'Unknown') accum.seenPatches.add(gamePatch);

    // Game-level dedup
    const gameCreation = detail.gameCreation;
    if (!Number.isFinite(gameCreation)) return { participants: participantPuuids, isValid: false, olderThanTarget: false };
    if (accum.processedGameIds.has(gameCreation)) return { participants: participantPuuids, isValid: false, olderThanTarget: false };
    accum.processedGameIds.add(gameCreation);

    // Remake check
    const isRemake =
        detail.gameDuration < 180 &&
        detail.participants.some(p => p.teamEarlySurrendered);
    if (isRemake) return { participants: participantPuuids, isValid: false, olderThanTarget: false };

    accum.totalGames++;

    for (const part of detail.participants) {
        const champId = String(part.championId);
        const win = part.win;

        if (!accum.champions[champId]) {
            accum.champions[champId] = {
                s: { games: 0, wins: 0, kills: 0, deaths: 0, assists: 0, dmg: 0 },
                g: [],
            };
        }

        const cS = accum.champions[champId].s;
        cS.games++;
        if (win) cS.wins++;
        cS.kills   += part.kills   || 0;
        cS.deaths  += part.deaths  || 0;
        cS.assists += part.assists || 0;
        cS.dmg     += part.totalDamageDealtToChampions || 0;

        // Derive items
        const itemSlots = [
            part.item0, part.item1, part.item2,
            part.item3, part.item4, part.item5, part.item6,
        ];
        const orderedBuild = deriveOrderedBuild(
            itemSlots,
            part.challenges?.legendaryItemUsed,
        );
        const finalItems = itemSlots.filter(id => id && !BLACKLIST_ITEM_IDS.has(id));

        const augments = [
            part.playerAugment1, part.playerAugment2, part.playerAugment3,
            part.playerAugment4, part.playerAugment5, part.playerAugment6,
        ].filter(id => id);

        _bufferGameRecord(champId, [win ? 1 : 0, finalItems, augments, orderedBuild, gameCreation]);
    }

    return { participants: participantPuuids, isValid: true, olderThanTarget: false };
}

/**
 * Processes one PUUID: fetches up to maxBatches of games, accumulates stats, and returns new PUUIDs to enqueue.
 * failed is true when a request could not be completed, so the caller can retry the player later.
 */
async function processPlayer(puuid, sgpServer, tokenRef, targetPatch, accum, maxBatches = 1, mode = Mode.OFFICIAL) {
    const newPuuids = [];

    for (let i = 0; i < maxBatches; i++) {
        // Stop fetching for this player if we hit the global target
        if (accum.totalGames >= getSettings().crawlTargetGames) break;

        // Throttle consecutive requests for the same player to avoid bursting
        if (i > 0 && getSettings().crawlDelayMs > 0) {
            await delay(getSettings().crawlDelayMs);
        }

        const { games, failed } = await fetchRawBatch(puuid, sgpServer, tokenRef, i * CRAWL_BATCH_SIZE, mode);
        if (failed) return { newPuuids, failed: true };

        // If the API returns nothing, this player has no more games.
        if (games.length === 0) break;

        let olderCount = 0;

        for (const rawGame of games) {
            if (accum.totalGames >= getSettings().crawlTargetGames) break;

            const { participants, olderThanTarget } = processGame(rawGame, targetPatch, accum, mode);
            if (olderThanTarget) olderCount++;

            for (const p of participants) {
                if (!accum.visited.has(p)) newPuuids.push(p);
            }
        }

        // History is newest-first, so once an entire batch is older than the target patch, later batches are too.
        if (targetPatch && olderCount === games.length) break;

        // If the batch returned fewer than 20 games, we've reached the very end of their history.
        if (games.length < CRAWL_BATCH_SIZE) break;
    }
    return { newPuuids, failed: false };
}

// Main crawl loop

/**
 * Starts or resumes a global champion data crawl.
 *
 * @param {string}   myPuuid     Starting seed (current user's PUUID)
 * @param {string}   sgpServer   SGP base URL
 * @param {string}   rsoToken    Bearer token
 * @param {string}   targetPatch e.g. "15.8" or null to skip patch filter
 * @param {function} onProgress  Called with progress payloads
 */
export async function startCrawl(myPuuid, sgpServer, rsoToken, targetPatch, onProgress, mode = Mode.OFFICIAL) {
    if (_running) return;
    _running    = true;
    _cancelFlag = false;

    // Mutable token holder so periodic refresh + 401 guard can swap in a new token
    const tokenRef = { value: rsoToken, fetchedAt: Date.now() };

    const report = (phase, extra = {}) => {
        try {
            onProgress({
                phase,
                totalGames:     accum.totalGames,
                visitedPlayers: accum.visited.size,
                queueSize:      queue.length,
                ...extra,
            });
        } catch {}
    };

    // Load or init accumulator
    let resume = readCrawlState(mode);
    const isSamePatch = resume && (!targetPatch || resume.patch === targetPatch);

    // Accumulator holds the unpacked in-memory state during a crawl run
    const accum = {
        champions: {},
        processedGameIds: new Set(),
        visited: new Set(),
        totalGames: 0,
        seenPatches: new Set(),
    };

    let queue = [];
    let queueSet = new Set();
    let queueOffered = 0;
    const retryCounts = new Map();

    const crawlSnapshot = (queueSnapshot) => ({
        patch: targetPatch,
        queue: queueSnapshot,
        visited: accum.visited,
        processedGameIds: accum.processedGameIds,
        totalGames: accum.totalGames,
        seenPatches: accum.seenPatches,
        startedAt: resume?.startedAt || Date.now(),
    });

    if (resume && isSamePatch) {
        // Restore state from a previous (possibly partial) crawl
        accum.processedGameIds = resume.processedGameIds;
        accum.visited          = resume.visited;
        accum.totalGames       = resume.totalGames;
        accum.seenPatches      = new Set(resume.seenPatches || []);
        queue = resume.queue;
        queueSet = new Set(queue);

        // Handle empty queue: old broken saves or natural queue drainage
        // can leave queue=[] even when target not reached.
        // Fix: un-visit a sample of already-processed players and push them
        // back into the queue. Their games will be deduped by processedGameIds
        // (no double-counting) but their participants will be re-discovered,
        // refilling the queue for continued BFS expansion.
        if (queue.length === 0 && accum.totalGames < getSettings().crawlTargetGames && accum.visited.size > 0) {
            const visitedArr = [...accum.visited].filter(p => !String(p).startsWith('dummy-'));
            const reseedCount = Math.min(30, visitedArr.length);

            // Random sample across all visited players so the BFS can discover
            // parts of the graph whose neighbours were never fully explored.
            shuffle(visitedArr);
            const reseed = visitedArr.slice(0, reseedCount);

            reseed.forEach(p => {
                accum.visited.delete(p);
                queue.push(p);
                queueSet.add(p);
            });
            report('running', { message: `Queue was empty - re-seeding from ${reseed.length} previously visited players…` });
        } else {
            report('running', { message: `Resuming crawl (${accum.totalGames.toLocaleString()} games already collected)…` });
        }

    } else {
        // Fresh crawl - clear old state
        clearCrawlState(mode);
        queue = [myPuuid];

        try {
            const idx = readCacheIndex(mode);
            if (idx && Array.isArray(idx.puuids)) {
                for (const p of idx.puuids) {
                    if (p !== myPuuid) queue.push(p);
                }
            }
        } catch (e) {}

        queueSet = new Set(queue);
        report('running', { message: 'Starting fresh crawl…' });
    }

    queueOffered = queue.length;

    // Reservoir admission keeps the queue a roughly uniform sample of every discovered player once it reaches crawlQueueMax; dequeue picks at random.
    function enqueue(p) {
        if (!p || accum.visited.has(p) || queueSet.has(p)) return;
        const max = getSettings().crawlQueueMax;
        queueOffered++;
        if (queue.length < max) {
            queue.push(p);
            queueSet.add(p);
            return;
        }
        const j = Math.floor(Math.random() * queueOffered);
        if (j < max) {
            queueSet.delete(queue[j]);
            queue[j] = p;
            queueSet.add(p);
        }
    }

    function dequeue() {
        const i = Math.floor(Math.random() * queue.length);
        const p = queue[i];
        queue[i] = queue[queue.length - 1];
        queue.pop();
        queueSet.delete(p);
        return p;
    }

    // Seed from the raw saved blob (s[] stats, totals, game ids) without unpacking every record.
    // Stats from a different patch are never merged.
    // On a patch change the previous data stays in memory until the final write
    // which runs on every exit (done, cancelled, error) and replaces it with what this crawl collected.
    const raw = readRawGlobalStats(mode);
    const existing = raw && raw.totalGames > 0 ? raw : null;
    const patchMismatch = !!existing && !!targetPatch && (existing.patch || null) !== targetPatch;
    const resumed = !!(resume && isSamePatch);
    const carryStats = !!existing && !patchMismatch;

    if (existing) (existing.seenPatches || []).forEach(p => accum.seenPatches.add(p));

    if (carryStats) {
        for (const [champId, entry] of Object.entries(existing.champions || {})) {
            const s = entry.s || [0, 0, 0, 0, 0, 0];
            accum.champions[champId] = {
                s: { games: s[0], wins: s[1], kills: s[2], deaths: s[3], assists: s[4], dmg: s[5] },
                g: [],
            };
            if (!resumed) {
                for (const rec of entry.g || []) {
                    if (rec[4] != null) accum.processedGameIds.add(rec[4]);
                }
            }
        }

        // If we lost the crawl state but stats exist, inherit the totals to prevent crawler from zeroing out total games.
        if (!resumed) {
            accum.totalGames = existing.totalGames || 0;
            const prevVisited = existing.visitedCount || 0;
            // Pad the visited set with dummy keys to restore its `.size` property visually
            // without interfering with actual PUUID `has()` checks.
            for (let i = 0; i < prevVisited; i++) {
                accum.visited.add(`dummy-${i}`);
            }
            if (accum.processedGameIds.size > 0) {
                report('running', { message: `Indexed ${accum.processedGameIds.size.toLocaleString()} existing games for dedup.` });
            }
        }
    }

    if (resumed && !carryStats) {
        accum.totalGames = 0;
        accum.processedGameIds = new Set();
        accum.visited = new Set();
    }

    clearGlobalStatsCache(mode);

    // Strip g[] game records into the in-memory game buffer.
    // Since we do zero writes to md-global-stats during the crawl, the file stays tiny on disk.
    // Records are written back once at crawl end via _persistFinalStats.
    if (carryStats) {
        try {
            const strippedG = stripGameRecordsFromStore(mode);
            for (const [champId, records] of Object.entries(strippedG)) {
                if (!_gameBuffer[champId]) _gameBuffer[champId] = [];
                for (const rec of records) _gameBuffer[champId].push(rec);
                _gameBufferCount += records.length;
            }
        } catch (e) {
            Utils.Debug.error('[MD-Crawler] Failed to strip g[] from DataStore at crawl start:', e);
        }
    }

    // Track only new players added during this session so the cap resets on resume.
    // Without this, a resumed crawl with e.g. 601 already-visited would immediately hit the crawlMaxPlayers cap and exit without doing any work.
    let newPlayersThisSession = 0;
    let consecutiveFailures = 0;

    // Main BFS loop
    try {
        while (
            queue.length > 0 &&
            accum.totalGames < getSettings().crawlTargetGames &&
            newPlayersThisSession < getSettings().crawlMaxPlayers &&
            !_cancelFlag
        ) {
            // Concurrent batch
            const batchSize = Math.min(getSettings().crawlMaxConcurrent, queue.length);
            const batch     = [];

            for (let i = 0; i < batchSize; i++) {
                const puuid = dequeue();
                if (!puuid || accum.visited.has(puuid)) continue;
                accum.visited.add(puuid);
                newPlayersThisSession++;
                batch.push(puuid);
            }

            if (batch.length === 0) continue;

            await refreshToken(tokenRef);

            report('running', {
                message: `Processing ${batch.length} player(s)… ` +
                         `${accum.totalGames.toLocaleString()} games · ` +
                         `${accum.visited.size} players visited`,
            });

            // Fire workers concurrently but stagger their start times to prevent burst hits
            const workerResults = await Promise.allSettled(
                batch.map((puuid, index) => {
                    const digDeep = accum.visited.size <= getSettings().crawlMaxConcurrent * 2;
                    return (async () => {
                        // Stagger the startup of each concurrent worker sequentially
                        if (index > 0 && getSettings().crawlDelayMs > 0) {
                            await delay(index * getSettings().crawlDelayMs);
                        }
                        return processPlayer(puuid, sgpServer, tokenRef, targetPatch, accum, digDeep ? 5 : 1, mode);
                    })();
                })
            );

            batch.forEach((puuid, idx) => {
                const res = workerResults[idx];
                const failed = res.status === 'rejected' || res.value.failed;
                if (res.status === 'fulfilled') res.value.newPuuids.forEach(enqueue);
                if (!failed) {
                    consecutiveFailures = 0;
                    return;
                }

                consecutiveFailures++;
                const attempts = (retryCounts.get(puuid) || 0) + 1;
                retryCounts.set(puuid, attempts);
                if (attempts <= 2) {
                    accum.visited.delete(puuid);
                    newPlayersThisSession--;
                    enqueue(puuid);
                }
            });

            if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
                throw new Error(`${consecutiveFailures} consecutive player requests failed; progress saved, resume when the connection is stable`);
            }

            // Wait between requests
            if (getSettings().crawlDelayMs > 0) {
                await delay(getSettings().crawlDelayMs);
            }
        }
    } catch (e) {
        Utils.Debug.error('[MD-Crawler] Crawl error:', e);
        // Save progress before surfacing the error
        saveCrawlState(crawlSnapshot([...queue]), mode);
        commitCrawlState(mode);
        // Persist all stats (s[] + g[]) in one write.
        _persistFinalStats(accum, targetPatch, mode);
        _running = false;
        report('error', { error: e.message, message: `Crawl error: ${e.message}` });
        _releaseMemory(accum, queue);
        return;
    }

    // Write final stats (s[] + g[]) in a single operation.
    _persistFinalStats(accum, targetPatch, mode);

    const reachedTarget = accum.totalGames >= getSettings().crawlTargetGames;

    if (_cancelFlag || !reachedTarget) {
        // Cancelled OR stopped early (player cap / queue empty before reaching target).
        // Save the remaining queue so the crawl can be resumed.
        saveCrawlState(crawlSnapshot([...queue]), mode);
        commitCrawlState(mode);
        _running = false;
        if (_cancelFlag) {
            report('cancelled', { message: `Cancelled - ${accum.totalGames.toLocaleString()} games saved. Click Resume to continue.` });
        } else {
            // Stopped because per-session player cap was hit; more progress possible
            report('done', {
                message: `Session complete - ${accum.totalGames.toLocaleString()} games so far · ` +
                         `${accum.visited.size} players total. ` +
                         (queue.length > 0 ? 'Click Resume to continue.' : 'Queue exhausted.'),
            });
        }
    } else {
        // Target reached - truly done, no need to resume
        saveCrawlState(crawlSnapshot([]), mode);
        commitCrawlState(mode);
        _running = false;
        report('done', {
            message: `Complete! ${accum.totalGames.toLocaleString()} unique games · ` +
                     `${accum.visited.size} players · ` +
                     `${Object.keys(accum.champions).length} champions covered.`,
        });
    }

    _releaseMemory(accum, queue);
}
