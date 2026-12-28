/**
 * @module buildScripts/util/contributorThroughput
 * @summary Enforces the canonical contributor pace limits (`1` new ticket/repo/24h, `3` new tickets/org/24h,
 * `3` outstanding open PRs across the organization at any time) and `2`-refusal/repository silence rule.
 *
 * @description Shared by `.github/workflows/claim-responder.yml` and `.github/workflows/merge-comment.yml`.
 *
 * - **Independent flow and stock limits:**
 *   - *Flow (rolling 24h):* An accepted bot claim OR a new external pull request (any repository, state
 *     `open`/`closed`/`merged`, or `draft`, keyed strictly on `created_at`) consumes one 24-hour slot (`1` per
 *     repository, `3` across all public `neomjs` repositories).
 *   - *Stock (any age):* At most `3` outstanding open pull requests (including drafts) plus unfulfilled valid
 *     reservations across all public `neomjs` repositories at any time.
 *   - *1-to-1 conversion:* Opening a pull request linked to an issue the contributor already claimed converts that
 *     reservation once and spends no second flow or stock slot.
 * - **Exemptions:** Edits, pushes, review responses, and reopens of an existing pull request never spend a slot.
 *   Tickets assigned manually by a human maintainer never spend a slot. Withdrawing an unfulfilled claim gives the
 *   day back. Pre-cut claims and pull requests stay intact (never retroactively closed or unassigned).
 * - **Refusal silencing & wake wire:** After two bot refusals to the same external account in one repository within
 *   24 hours, further refused claims in that repository stay silent. Over-limit pull requests stay open with one
 *   concise notice carrying a `github-actions[bot]`-authored `neo-claim:v1` `kind: "throughput"` marker (exact
 *   `reviewAfter` UTC for flow holds, `null` for stock holds) so `holders()` skips waiting PRs and Brain open-work
 *   wakes share the same single source of truth.
 * - **Fail-closed visibility:** Runs under each repository's standard `GITHUB_TOKEN`. Visibility covers public
 *   `neomjs` repositories plus the running repository itself; other private org repositories are invisible. Unknown,
 *   truncated, or failed reads fail closed (`status: 'unknown'`, `allowed: false`).
 *
 * Neither `claimResponse.mjs` nor `contributorStanding.mjs` imports this module so external consumers that check out
 * only those two files (`neomjs/pages`) stay isolated.
 */

import {
    REPO_PATTERN,
    claimRecords,
    closeTargets,
    curatedLabel,
    isClaimReply,
    isPositiveInt,
    isWithdrawal,
    isWithdrawalReply,
    isWorkflowBotComment,
    lower,
    parseStrictIsoMs,
    refusedClaim,
    replyFooter,
    replyMarker,
    sortByCreation
} from './claimResponse.mjs';

/**
 * Maximum new tickets (accepted bot claims or new external pull requests) an external account may consume in one
 * repository within a rolling 24-hour window.
 * @member {Number} MAX_TICKETS_PER_REPO_24H
 */
export const MAX_TICKETS_PER_REPO_24H = 1;

/**
 * Maximum new tickets an external account may consume across all public organization repositories within a rolling
 * 24-hour window.
 * @member {Number} MAX_TICKETS_PER_ORG_24H
 */
export const MAX_TICKETS_PER_ORG_24H = 3;

/**
 * Maximum outstanding open pull requests (including drafts and unfulfilled valid reservations) an external account may
 * hold across all public organization repositories at any time, independent of creation age.
 * @member {Number} MAX_OUTSTANDING_OPEN_PRS_ORG
 */
export const MAX_OUTSTANDING_OPEN_PRS_ORG = 3;

/**
 * Maximum bot claim refusals posted to one external account inside one repository per rolling 24 hours before further
 * refused claims in that repository stay silent.
 * @member {Number} MAX_REFUSALS_PER_REPO_24H
 */
export const MAX_REFUSALS_PER_REPO_24H = 2;

/**
 * Rolling throughput window duration in hours.
 * @member {Number} THROUGHPUT_WINDOW_HOURS
 */
export const THROUGHPUT_WINDOW_HOURS = 24;

/**
 * Rolling throughput window duration in milliseconds.
 * @member {Number} THROUGHPUT_WINDOW_MS
 */
export const THROUGHPUT_WINDOW_MS = THROUGHPUT_WINDOW_HOURS * 60 * 60 * 1000;

const
    MAX_SEARCH_PAGES = 10,
    GRAPHQL_BATCH    = 20,
    UNCURATED_PREFIX = '<!-- claim-responder:uncurated:@',
    REPO_URL_SEGMENT = /\/repos\/([^/\s]+\/[^/\s]+)$/i;

/**
 * @summary Reports whether an error is GitHub Search rejecting an unsearchable author with HTTP 422.
 * Inlined here so this module imports only `claimResponse.mjs` and never couples to `contributorStanding.mjs`.
 * @param {Error|Object|null|undefined} error
 * @returns {Boolean}
 * @private
 */
function isUnsearchableUserError(error) {
    if (Number(error?.status ?? error?.response?.status) !== 422) return false;
    if (String(error?.message || '').toLowerCase().includes('cannot be searched')) return true;
    const errors = error?.response?.data?.errors;
    return Array.isArray(errors) && errors.some(entry =>
        entry?.resource === 'Search' &&
        entry?.field === 'q' &&
        entry?.code === 'invalid' &&
        String(entry?.message || '').toLowerCase().includes('cannot be searched')
    )
}

/**
 * @summary Formats epoch milliseconds as an exact second-precision UTC ISO-8601 timestamp (`Z`) for GitHub Search.
 * @param {Number} ms Epoch milliseconds
 * @returns {String}
 * @private
 */
function searchStamp(ms) {
    return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

/**
 * @summary Normalizes an `owner/repo` slug from a string, `{nameWithOwner}`, or GitHub REST `repository_url`.
 * @param {String|Object|null|undefined} value
 * @returns {String|null}
 * @private
 */
function normalizeRepo(value) {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (REPO_PATTERN.test(trimmed)) return trimmed;
        const match = REPO_URL_SEGMENT.exec(trimmed);
        return match && REPO_PATTERN.test(match[1]) ? match[1] : null
    }
    if (value && typeof value === 'object') {
        return normalizeRepo(value.nameWithOwner || value.full_name || value.repository_url)
    }
    return null
}

/**
 * @summary Builds the versioned throughput-notice marker appended to over-limit pull-request notices for deduplication,
 * `holders()` skipping, and Brain open-work wake deferral (`reviewAfter` UTC string for flow holds, `null` for stock
 * holds).
 * @param {Object} options
 * @param {String} options.repo Repository `owner/name`
 * @param {Number} options.pr Pull request number
 * @param {String|null} [options.reviewAfter=null] Exact ISO-8601 UTC review-after time, or `null` when stock-limited
 * @param {String|null} [options.scope=null] Optional cap scope (`repo`, `org`, `repo-and-org`, `stock`, `flow-and-stock`)
 * @returns {String}
 */
export function throughputMarker({repo, pr, reviewAfter = null, scope = null}) {
    if (typeof repo !== 'string' || !REPO_PATTERN.test(repo)) throw new Error(`Invalid repository: ${repo}`);
    if (!isPositiveInt(pr)) throw new Error(`Invalid pull request number: ${pr}`);

    let normalizedReviewAfter = null;
    if (reviewAfter !== null && reviewAfter !== undefined) {
        const ms = parseStrictIsoMs(reviewAfter);
        if (!Number.isFinite(ms)) throw new Error(`Invalid reviewAfter timestamp: ${reviewAfter}`);
        normalizedReviewAfter = new Date(ms).toISOString()
    }

    const payload = {kind: 'throughput', repo, pr, reviewAfter: normalizedReviewAfter};
    if (typeof scope === 'string' && scope) payload.scope = scope;

    return `<!-- neo-claim:v1 ${JSON.stringify(payload)} -->`
}

/**
 * @summary Parses the latest workflow-bot (`github-actions[bot]`) throughput hold notice for `repo#prNumber`, ignoring
 * contributor-authored spoofs and malformed markers.
 * @param {Object[]} prComments Pull request comments
 * @param {String} repo `owner/name`
 * @param {Number} prNumber Pull request number
 * @returns {{commentId: Number, pr: Number, repo: String, reviewAfter: String|null, scope: String|null}|null}
 */
export function parseThroughputNotice(prComments, repo, prNumber) {
    const repoLower = lower(repo);
    const rec       = claimRecords(prComments).findLast(record =>
        record.kind === 'throughput' && lower(record.repo) === repoLower && record.pr === prNumber
    );
    if (!rec) return null;
    return {
        commentId  : rec.commentId,
        pr         : rec.pr,
        repo       : rec.repo,
        reviewAfter: rec.reviewAfter ?? null,
        scope      : typeof rec.scope === 'string' ? rec.scope : null
    }
}

/**
 * @summary Reports whether a workflow-bot comment is a claim refusal addressed to `login` (curated refusal or
 * uncurated `/claim` refusal).
 * @param {Object} comment REST or normalized GraphQL comment
 * @param {String} login External contributor login
 * @returns {Boolean}
 */
export function isRefusalBotComment(comment, login) {
    if (!isWorkflowBotComment(comment) || typeof comment.body !== 'string') return false;
    const loginLower = lower(login);
    if (!loginLower) return false;

    return refusedClaim(comment, loginLower) || comment.body.toLowerCase().includes(`${UNCURATED_PREFIX}${loginLower} -->`)
}

/**
 * @summary Canonical ticket key for an issue (`issue:owner/repo#N`).
 * @param {String} repo `owner/name`
 * @param {Number} issueNumber Positive issue number
 * @returns {String}
 * @private
 */
function issueKey(repo, issueNumber) {
    return `issue:${lower(repo)}#${issueNumber}`
}

/**
 * @summary Canonical PR identity key (`pr:owner/repo#N`).
 * @param {String} repo `owner/name`
 * @param {Number} prNumber Positive PR number
 * @returns {String}
 * @private
 */
function prKey(repo, prNumber) {
    return `pr:${lower(repo)}#${prNumber}`
}

/**
 * @summary Computes the earliest epoch ms at which `entries.length` drops strictly below `limit`, or `-Infinity` if
 * already below `limit`, or `null` if untimed reservations alone fill `limit`.
 * @param {Object[]} entries Deduplicated ticket entries `{timestampMs, untimed}`
 * @param {Number} limit Positive ceiling
 * @param {Number} windowMs Rolling window duration in ms
 * @returns {Number|null}
 * @private
 */
function computeNextEligibleMs(entries, limit, windowMs) {
    const
        untimedCount = entries.filter(entry => entry.untimed).length,
        timed        = entries.filter(entry => !entry.untimed).sort((a, b) => a.timestampMs - b.timestampMs),
        keep         = (limit - 1) - untimedCount;

    if (keep < 0) return null;
    if (timed.length <= keep) return -Infinity;

    const dropCount = timed.length - keep;
    return timed[dropCount - 1].timestampMs + windowMs
}

/**
 * @summary Combines two optional eligibility timestamps (`-Infinity` = already open, `null` = requires release).
 * @param {Number|null} a
 * @param {Number|null} b
 * @returns {Number|null}
 * @private
 */
function combineNextEligibleMs(a, b) {
    if (a === null || b === null) return null;
    return Math.max(a, b)
}

/**
 * @summary Converts a finite epoch ms timestamp to ISO-8601 UTC, or `null` otherwise.
 * @param {Number|null} ms
 * @returns {String|null}
 * @private
 */
function toIsoOrNull(ms) {
    return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

/**
 * @summary Maps a limit hit combination to `{reason, scope}` labels.
 * @param {{org: Boolean, repo: Boolean, stock: Boolean}} flags
 * @returns {{reason: String, scope: String|null}}
 * @private
 */
function classifyCapHit({org, repo, stock}) {
    const flow = repo || org;
    if (flow && stock) return {reason: 'flow-and-stock-cap', scope: 'flow-and-stock'};
    if (stock) return {reason: 'stock-cap', scope: 'stock'};
    if (repo && org) return {reason: 'repo-and-org-cap', scope: 'repo-and-org'};
    if (repo) return {reason: 'repo-cap', scope: 'repo'};
    if (org) return {reason: 'org-cap', scope: 'org'};
    return {reason: 'within-cap', scope: null}
}

/**
 * @summary Evaluates an external contributor's independent rolling 24-hour flow limits (`maxPerRepo`, `maxPerOrg`),
 * org-wide outstanding open-PR stock limit (`maxOutstandingOrg`), and repository refusal silence state.
 *
 * - **`mode: 'claim'`:** checks whether taking one additional ticket in `repository` stays within `maxPerRepo` (`1`),
 *   `maxPerOrg` (`3`), and `maxOutstandingOrg` (`3` open PRs of any age + unfulfilled valid reservations, with 1-to-1
 *   reservation-to-PR conversion). Stock-capped refusals always emit `nextEligibleAt: null` (never promise a time
 *   until existing open work drains).
 * - **`mode: 'pr'`:** checks whether `triggeringPr` exceeds any flow or stock limit after deduplicating by PR
 *   identity and converting any existing claimed ticket once. Reopens/edits of pull requests opened `>= 24h` ago and
 *   pull requests targeting manually maintainer-assigned issues are exempt.
 * - **Fail-closed:** incomplete or malformed inputs return `status: 'unknown'`, `allowed: false`.
 *
 * @param {Object} options
 * @param {String|Number} options.at Evaluation timestamp (ISO-8601 UTC or epoch ms)
 * @param {Boolean} [options.complete=true] False when upstream search or GraphQL reads were incomplete
 * @param {Object|null} [options.excludeOpenPr=null] Optional `{repository, number}` excluded from open stock (e.g. just-merged PR)
 * @param {Object[]} [options.manualAssignedIssues=[]] `{repository, issueNumber}` assigned manually by a human maintainer
 * @param {Number} [options.maxOutstandingOrg=MAX_OUTSTANDING_OPEN_PRS_ORG]
 * @param {Number} [options.maxPerOrg=MAX_TICKETS_PER_ORG_24H]
 * @param {Number} [options.maxPerRepo=MAX_TICKETS_PER_REPO_24H]
 * @param {Number} [options.maxRefusalsPerRepo=MAX_REFUSALS_PER_REPO_24H]
 * @param {'claim'|'pr'} [options.mode='claim']
 * @param {Object[]} [options.openPrs=[]] Currently open org PRs of any age `{repository, number, createdAt?, linkedIssueNumbers?, id?, isDraft?, state?}`
 * @param {Object[]} [options.recentClaims=[]] Accepted bot claims `{repository, issueNumber, effectiveAt, withdrawn?}`
 * @param {Object[]} [options.recentPrs=[]] Org PRs `{repository, number, createdAt, linkedIssueNumbers?, id?, state?, isDraft?}`
 * @param {Number} [options.refusalsInRepo24h=0] Bot refusals to this contributor in `repository` inside the last 24h
 * @param {String} options.repository Target `owner/name`
 * @param {Number|null} [options.targetIssueNumber=null] Issue currently being claimed (excluded from prior reservations)
 * @param {Object|null} [options.triggeringPr=null] Triggering PR `{repository, number, createdAt, linkedIssueNumbers?, id?, state?}`
 * @param {Object[]} [options.unfulfilledReservations=[]] Open bot-claimed curated issues without an open/merged PR `{repository, issueNumber, effectiveAt?}`
 * @param {String|null} [options.unknownReason=null] Explicit reason when `complete === false`
 * @param {Number} [options.windowHours=THROUGHPUT_WINDOW_HOURS]
 * @returns {Object}
 */
export function evaluateContributorThroughput({
    at,
    complete                = true,
    excludeOpenPr           = null,
    manualAssignedIssues    = [],
    maxOutstandingOrg       = MAX_OUTSTANDING_OPEN_PRS_ORG,
    maxPerOrg               = MAX_TICKETS_PER_ORG_24H,
    maxPerRepo              = MAX_TICKETS_PER_REPO_24H,
    maxRefusalsPerRepo      = MAX_REFUSALS_PER_REPO_24H,
    mode                    = 'claim',
    openPrs                 = [],
    recentClaims            = [],
    recentPrs               = [],
    refusalsInRepo24h       = 0,
    repository              = '',
    targetIssueNumber       = null,
    triggeringPr            = null,
    unfulfilledReservations = [],
    unknownReason           = null,
    windowHours             = THROUGHPUT_WINDOW_HOURS
} = {}) {
    const
        atMs             = parseStrictIsoMs(at),
        repoSlug         = normalizeRepo(repository),
        repoLower        = lower(repoSlug),
        windowMs         = windowHours * 60 * 60 * 1000,
        validRefusals    = Number.isSafeInteger(refusalsInRepo24h) && refusalsInRepo24h >= 0,
        safeRefusals     = validRefusals ? refusalsInRepo24h : 0,
        refusalsSilenced = safeRefusals >= maxRefusalsPerRepo;

    const failUnknown = reason => ({
        allowed           : false,
        atCeiling         : false,
        claimAllowed      : false,
        exempt            : false,
        maxOutstandingOrg,
        maxPerOrg,
        maxPerRepo,
        maxRefusalsPerRepo,
        nextEligibleAt    : null,
        orgAtCap          : false,
        orgCount          : null,
        orgNextEligibleAt : null,
        outstandingCount  : null,
        overLimit         : false,
        reason,
        refusalsInRepo24h : safeRefusals,
        refusalsSilenced,
        repoAtCap         : false,
        repoCount         : null,
        repoNextEligibleAt: null,
        reviewEligibleAt  : null,
        scope             : null,
        status            : 'unknown',
        stockAtCap        : false,
        stockOver         : false,
        unknown           : true
    });

    if (!Number.isFinite(atMs) || !repoSlug || !isPositiveInt(maxPerRepo) || !isPositiveInt(maxPerOrg) ||
        !isPositiveInt(maxOutstandingOrg) || !Number.isFinite(windowMs) || windowMs <= 0 || !validRefusals) {
        return failUnknown(unknownReason || 'invalid-throughput-inputs')
    }
    if (complete !== true || !Array.isArray(recentPrs) || !Array.isArray(openPrs) || !Array.isArray(recentClaims) ||
        !Array.isArray(unfulfilledReservations) || !Array.isArray(manualAssignedIssues)) {
        return failUnknown(unknownReason || 'incomplete-throughput-history')
    }

    const
        windowStartMs = atMs - windowMs,
        manualSet     = new Set(),
        excludedKey   = excludeOpenPr && normalizeRepo(excludeOpenPr.repository) && isPositiveInt(excludeOpenPr.number)
            ? prKey(normalizeRepo(excludeOpenPr.repository), excludeOpenPr.number)
            : null;

    for (const entry of manualAssignedIssues) {
        const entryRepo = normalizeRepo(entry?.repository);
        if (!entryRepo || !isPositiveInt(entry?.issueNumber)) return failUnknown('malformed-manual-assignment');
        manualSet.add(issueKey(entryRepo, entry.issueNumber))
    }

    const tickets        = new Map();
    const outstandingMap = new Map();

    const addTicket = ({key, repo, source, timestampMs, untimed}) => {
        const existing = tickets.get(key);
        if (!existing) {
            tickets.set(key, {key, repoLower: lower(repo), source, timestampMs, untimed});
            return
        }
        if (existing.untimed && !untimed) {
            tickets.set(key, {key, repoLower: lower(repo), source: existing.source, timestampMs, untimed: false});
            return
        }
        if (!existing.untimed && !untimed && timestampMs < existing.timestampMs) {
            existing.timestampMs = timestampMs
        }
    };

    for (const claim of recentClaims) {
        const
            claimRepo = normalizeRepo(claim?.repository),
            claimMs   = parseStrictIsoMs(claim?.effectiveAt);
        if (!claimRepo || !isPositiveInt(claim?.issueNumber) || !Number.isFinite(claimMs)) {
            return failUnknown('malformed-claim-record')
        }
        if (claim.withdrawn === true) continue;
        const key = issueKey(claimRepo, claim.issueNumber);
        if (manualSet.has(key)) continue;
        if (claimMs > windowStartMs && claimMs <= atMs) {
            addTicket({key, repo: claimRepo, source: 'claim', timestampMs: claimMs, untimed: false})
        }
    }

    for (const reservation of unfulfilledReservations) {
        const resRepo = normalizeRepo(reservation?.repository);
        if (!resRepo || !isPositiveInt(reservation?.issueNumber)) {
            return failUnknown('malformed-reservation-record')
        }
        if (mode === 'claim' && isPositiveInt(targetIssueNumber) &&
            lower(resRepo) === repoLower && reservation.issueNumber === targetIssueNumber) {
            continue
        }
        const key = issueKey(resRepo, reservation.issueNumber);
        if (manualSet.has(key)) continue;

        if (!outstandingMap.has(key)) {
            outstandingMap.set(key, {key, repoLower: lower(resRepo), source: 'reservation'})
        }
        if (tickets.has(key)) continue;

        const resMs = reservation.effectiveAt !== undefined && reservation.effectiveAt !== null
            ? parseStrictIsoMs(reservation.effectiveAt)
            : NaN;
        if (Number.isFinite(resMs) && resMs > windowStartMs && resMs <= atMs) {
            addTicket({key, repo: resRepo, source: 'reservation', timestampMs: resMs, untimed: false})
        } else {
            addTicket({key, repo: resRepo, source: 'reservation', timestampMs: -Infinity, untimed: true})
        }
    }

    // Deduplicate PRs across recentPrs, openPrs, and triggeringPr by canonical PR identity and numeric id.
    const
        prByKey     = new Map(),
        openPrByKey = new Map(),
        prKeyById   = new Map();

    const recordPr = (rawPr, {isOpenList = false, isTrigger = false} = {}) => {
        const
            prRepo    = normalizeRepo(rawPr?.repository) || (isTrigger ? repoSlug : null),
            prNum     = rawPr?.number,
            rawTs     = rawPr?.createdAt ?? rawPr?.created_at,
            createdMs = rawTs === undefined ? NaN : parseStrictIsoMs(rawTs);
        if (!prRepo || !isPositiveInt(prNum) || (!isOpenList && !Number.isFinite(createdMs)) ||
            (rawTs !== undefined && !Number.isFinite(createdMs))) {
            return false
        }
        const
            canonicalKey = prKey(prRepo, prNum),
            idKey        = isPositiveInt(rawPr?.id) ? prKeyById.get(rawPr.id) : null,
            key          = idKey || canonicalKey,
            stateUpper   = String(rawPr?.state ?? '').toUpperCase(),
            linked       = Array.isArray(rawPr.linkedIssueNumbers)
                ? rawPr.linkedIssueNumbers.filter(isPositiveInt)
                : typeof rawPr.body === 'string'
                    ? closeTargets(rawPr.body, prRepo)
                    : [];

        if (isPositiveInt(rawPr?.id)) prKeyById.set(rawPr.id, key);
        const mergeInto = map => {
            const existing = map.get(key);
            if (!existing) {
                map.set(key, {
                    createdMs         : Number.isFinite(createdMs) ? createdMs : -Infinity,
                    linkedIssueNumbers: [...new Set(linked)],
                    number            : prNum,
                    repo              : prRepo
                })
            } else {
                if (Number.isFinite(createdMs)) {
                    existing.createdMs = Number.isFinite(existing.createdMs) && existing.createdMs > -Infinity
                        ? Math.min(existing.createdMs, createdMs)
                        : createdMs
                }
                existing.linkedIssueNumbers = [...new Set([...existing.linkedIssueNumbers, ...linked])]
            }
        };

        if (!isOpenList || Number.isFinite(createdMs)) mergeInto(prByKey);
        const countsAsOpen = (isOpenList && (stateUpper === '' || stateUpper === 'OPEN')) ||
            (!isOpenList && stateUpper === 'OPEN') ||
            (isTrigger && (stateUpper === '' || stateUpper === 'OPEN'));
        if (countsAsOpen && key !== excludedKey) mergeInto(openPrByKey);
        return true
    };

    for (const rawPr of recentPrs) {
        if (!recordPr(rawPr)) return failUnknown('malformed-pr-record')
    }
    for (const rawPr of openPrs) {
        if (!recordPr(rawPr, {isOpenList: true})) return failUnknown('malformed-pr-record')
    }
    if (triggeringPr && !recordPr(triggeringPr, {isTrigger: true})) {
        return failUnknown('malformed-pr-record')
    }

    let triggeringTicketKey = null, triggeringExemptReason = null;

    if (mode === 'pr') {
        if (!triggeringPr) return failUnknown('missing-triggering-pr');
        const
            trigRepo = normalizeRepo(triggeringPr.repository) || repoSlug,
            trigRec  = prByKey.get(prKey(trigRepo, triggeringPr.number));
        if (!trigRec || !Number.isFinite(trigRec.createdMs) || trigRec.createdMs === -Infinity) {
            return failUnknown('malformed-pr-record')
        }
        if (trigRec.createdMs <= windowStartMs) {
            triggeringExemptReason = 'outside-rolling-window'
        } else if (trigRec.linkedIssueNumbers.length > 0 &&
            trigRec.linkedIssueNumbers.every(num => manualSet.has(issueKey(trigRec.repo, num)))) {
            triggeringExemptReason = 'manual-maintainer-assignment'
        }
    }

    // Populate rolling 24h flow entries (all states created within window, 1-to-1 claim conversion)
    const sortedFlowPrs = [...prByKey.values()].sort((a, b) => a.createdMs - b.createdMs || a.number - b.number);
    for (const pr of sortedFlowPrs) {
        if (pr.createdMs <= windowStartMs || pr.createdMs > atMs) continue;
        if (pr.linkedIssueNumbers.length > 0 &&
            pr.linkedIssueNumbers.every(num => manualSet.has(issueKey(pr.repo, num)))) {
            continue
        }

        const prIdentity      = prKey(pr.repo, pr.number);
        const matchedIssueNum = pr.linkedIssueNumbers.find(num => {
            const existing = tickets.get(issueKey(pr.repo, num));
            return existing && (!existing.convertedByPr || existing.convertedByPr === prIdentity)
        });
        const key = matchedIssueNum !== undefined ? issueKey(pr.repo, matchedIssueNum) : prIdentity;

        if (mode === 'pr' && triggeringPr &&
            lower(pr.repo) === lower(normalizeRepo(triggeringPr.repository) || repoSlug) &&
            pr.number === triggeringPr.number) {
            triggeringTicketKey = key
        }

        if (matchedIssueNum !== undefined) {
            tickets.get(key).convertedByPr = prIdentity
        } else if (!tickets.has(key)) {
            addTicket({key, repo: pr.repo, source: 'pr', timestampMs: pr.createdMs, untimed: false})
        }
    }

    // Populate independent org-wide stock entries (currently open PRs of any age + unfulfilled reservations, 1-to-1 conversion)
    const sortedOpenPrs = [...openPrByKey.values()].sort((a, b) => a.createdMs - b.createdMs || a.number - b.number);
    for (const pr of sortedOpenPrs) {
        if (pr.createdMs > atMs) continue;
        if (pr.linkedIssueNumbers.length > 0 &&
            pr.linkedIssueNumbers.every(num => manualSet.has(issueKey(pr.repo, num)))) {
            continue
        }

        const prIdentity      = prKey(pr.repo, pr.number);
        const matchedIssueNum = pr.linkedIssueNumbers.find(num => {
            const existing = outstandingMap.get(issueKey(pr.repo, num));
            return existing && (!existing.convertedByPr || existing.convertedByPr === prIdentity)
        });
        if (matchedIssueNum !== undefined) {
            outstandingMap.get(issueKey(pr.repo, matchedIssueNum)).convertedByPr = prIdentity
        } else if (!outstandingMap.has(prIdentity)) {
            outstandingMap.set(prIdentity, {key: prIdentity, repoLower: lower(pr.repo), source: 'open-pr'})
        }
    }

    const
        orgEntries       = [...tickets.values()],
        repoEntries      = orgEntries.filter(entry => entry.repoLower === repoLower),
        outstandingCount = outstandingMap.size,
        repoAtCap        = repoEntries.length >= maxPerRepo,
        orgAtCap         = orgEntries.length >= maxPerOrg,
        stockAtCap       = outstandingCount >= maxOutstandingOrg,
        atCeiling        = repoAtCap || orgAtCap || stockAtCap,
        repoNextMs       = repoAtCap ? computeNextEligibleMs(repoEntries, maxPerRepo, windowMs) : -Infinity,
        orgNextMs        = orgAtCap ? computeNextEligibleMs(orgEntries, maxPerOrg, windowMs) : -Infinity,
        // Never emit a time-based promise when stock is at ceiling; existing open PRs/reservations must drain first.
        combinedNextMs   = stockAtCap ? null : (repoAtCap || orgAtCap) ? combineNextEligibleMs(repoNextMs, orgNextMs) : -Infinity,
        claimAllowed     = !atCeiling;

    const baseResult = {
        atCeiling,
        claimAllowed,
        maxOutstandingOrg,
        maxPerOrg,
        maxPerRepo,
        maxRefusalsPerRepo,
        nextEligibleAt    : toIsoOrNull(combinedNextMs),
        orgAtCap,
        orgCount          : orgEntries.length,
        orgNextEligibleAt : toIsoOrNull(orgNextMs),
        outstandingCount,
        refusalsInRepo24h : safeRefusals,
        refusalsSilenced,
        repoAtCap,
        repoCount         : repoEntries.length,
        repoNextEligibleAt: toIsoOrNull(repoNextMs),
        status            : 'ok',
        stockAtCap,
        unknown           : false
    };

    if (mode === 'claim') {
        const {reason, scope} = classifyCapHit({org: orgAtCap, repo: repoAtCap, stock: stockAtCap});
        return {
            ...baseResult,
            allowed         : claimAllowed,
            exempt          : false,
            overLimit       : false,
            reason,
            reviewEligibleAt: null,
            scope,
            stockOver       : false
        }
    }

    if (triggeringExemptReason) {
        return {
            ...baseResult,
            allowed         : true,
            exempt          : true,
            overLimit       : false,
            reason          : triggeringExemptReason,
            reviewEligibleAt: null,
            scope           : null,
            stockOver       : false
        }
    }

    const
        repoOver  = repoEntries.length > maxPerRepo,
        orgOver   = orgEntries.length > maxPerOrg,
        stockOver = outstandingCount > maxOutstandingOrg,
        overLimit = repoOver || orgOver || stockOver;

    let reviewEligibleMs = null;
    if (overLimit && !stockOver) {
        const
            priorOrg  = orgEntries.filter(entry => entry.key !== triggeringTicketKey),
            priorRepo = repoEntries.filter(entry => entry.key !== triggeringTicketKey),
            pRepoMs   = repoOver ? computeNextEligibleMs(priorRepo, maxPerRepo, windowMs) : -Infinity,
            pOrgMs    = orgOver ? computeNextEligibleMs(priorOrg, maxPerOrg, windowMs) : -Infinity;
        reviewEligibleMs = combineNextEligibleMs(pRepoMs, pOrgMs)
    }

    const {reason, scope} = classifyCapHit({org: orgOver, repo: repoOver, stock: stockOver});
    return {
        ...baseResult,
        allowed         : !overLimit,
        exempt          : false,
        overLimit,
        reason,
        reviewEligibleAt: overLimit && !stockOver ? toIsoOrNull(reviewEligibleMs) : null,
        scope,
        stockOver
    }
}

/**
 * @summary Renders the polite refusal reply for a claim blocked by the contributor pace limits or unknown history.
 * Omits all invitations to take more curated starts, never promises a timestamp on a stock-capped refusal, and
 * preserves `<!-- claim-refused:<commentId> -->`.
 * @param {Object} options
 * @param {String} options.claimant External contributor login
 * @param {Number} [options.commentId] Triggering claim comment ID
 * @param {Number} [options.maxOutstandingOrg=MAX_OUTSTANDING_OPEN_PRS_ORG]
 * @param {Number} [options.maxPerOrg=MAX_TICKETS_PER_ORG_24H]
 * @param {Number} [options.maxPerRepo=MAX_TICKETS_PER_REPO_24H]
 * @param {String|null} [options.nextEligibleAt=null] Earliest next eligible UTC ISO timestamp (null when stock-capped)
 * @param {Boolean} [options.orgAtCap=false]
 * @param {Boolean} [options.repoAtCap=false]
 * @param {String} options.repoUrl Repository URL (`https://github.com/owner/repo`)
 * @param {Boolean} [options.stockAtCap=false]
 * @param {Boolean} [options.unknown=false] True when history could not be verified
 * @returns {String}
 */
export function renderClaimThroughputRefusal({
    claimant,
    commentId,
    maxOutstandingOrg = MAX_OUTSTANDING_OPEN_PRS_ORG,
    maxPerOrg         = MAX_TICKETS_PER_ORG_24H,
    maxPerRepo        = MAX_TICKETS_PER_REPO_24H,
    nextEligibleAt    = null,
    orgAtCap          = false,
    repoAtCap         = false,
    repoUrl,
    stockAtCap        = false,
    unknown           = false
}) {
    const
        footer  = replyFooter(repoUrl, replyMarker(claimant)),
        refusal = Number.isSafeInteger(commentId) ? `${footer}\n<!-- claim-refused:${commentId} -->` : footer;

    if (unknown) {
        return [
            `Thanks, @${claimant}! The bot could not verify your rolling 24-hour and open-PR history right now, so it cannot auto-assign this issue automatically. Please wait for a maintainer to review and assign, or comment \`/claim\` again once GitHub search recovers.`,
            '',
            refusal
        ].join('\n')
    }

    if (stockAtCap) {
        return [
            `Thanks, @${claimant}! External contributors can hold at most ${maxOutstandingOrg} open pull requests (including active reservations) across \`neomjs\` at a time, plus ${maxPerRepo} new ticket per repository and ${maxPerOrg} across \`neomjs\` per rolling 24 hours. Please finish, merge, or \`/unclaim\` existing open work before claiming another ticket.`,
            '',
            refusal
        ].join('\n')
    }

    const
        scope = repoAtCap && !orgAtCap
            ? ' — you have already used today\'s slot in this repository'
            : orgAtCap && !repoAtCap
                ? ' — you have reached the organization-wide 24-hour limit'
                : '',
        when  = nextEligibleAt
            ? `Your next eligible slot opens after \`${nextEligibleAt}\`.`
            : 'Please finish or `/unclaim` an existing open reservation before claiming another ticket.';

    return [
        `Thanks, @${claimant}! External contributors can take ${maxPerRepo} new ticket per repository and ${maxPerOrg} across \`neomjs\` per rolling 24 hours (and at most ${maxOutstandingOrg} open pull requests across \`neomjs\` at a time)${scope}. ${when}`,
        '',
        refusal
    ].join('\n')
}

/**
 * @summary Renders the concise notice posted on a pull request opened over the flow or stock limit.
 * Never closes or implies closure of the pull request, omits curated-start invitations, states that someone else can
 * take the ticket while it waits, never promises a timestamp on a stock hold, and carries the structured
 * {@link throughputMarker}.
 * @param {Object} options
 * @param {String} options.author Pull request author login
 * @param {Number} [options.maxOutstandingOrg=MAX_OUTSTANDING_OPEN_PRS_ORG]
 * @param {Number} [options.maxPerOrg=MAX_TICKETS_PER_ORG_24H]
 * @param {Number} [options.maxPerRepo=MAX_TICKETS_PER_REPO_24H]
 * @param {Number} options.prNumber Pull request number
 * @param {String} options.repo Repository `owner/name`
 * @param {String} options.repoUrl Repository URL (`https://github.com/owner/repo`)
 * @param {String|null} [options.reviewEligibleAt=null] Exact UTC time when maintainers will look at this PR (null on stock hold)
 * @param {String|null} [options.scope=null] Cap scope (`repo`, `org`, `repo-and-org`, `stock`, `flow-and-stock`)
 * @param {Boolean} [options.stockOver=false]
 * @returns {String}
 */
export function renderPrThroughputNotice({
    author,
    maxOutstandingOrg = MAX_OUTSTANDING_OPEN_PRS_ORG,
    maxPerOrg         = MAX_TICKETS_PER_ORG_24H,
    maxPerRepo        = MAX_TICKETS_PER_REPO_24H,
    prNumber,
    repo,
    repoUrl,
    reviewEligibleAt  = null,
    scope             = null,
    stockOver         = false
}) {
    const
        effectiveReviewAfter = stockOver ? null : reviewEligibleAt,
        marker               = throughputMarker({pr: prNumber, repo, reviewAfter: effectiveReviewAfter, scope}),
        when                 = stockOver
            ? `maintainers will hold review until your existing open pull requests drain below ${maxOutstandingOrg}`
            : effectiveReviewAfter
                ? `maintainers will look at it after \`${effectiveReviewAfter}\``
                : 'maintainers will look at it once an existing reservation finishes or is released';

    return [
        `Thanks for opening #${prNumber}, @${author} — this pull request stays open, and under our contributor limits (${maxPerRepo} new ticket per repository and ${maxPerOrg} across \`neomjs\` per rolling 24 hours, max ${maxOutstandingOrg} open PRs at a time), ${when}. Until then, someone else can take the ticket.`,
        '',
        replyFooter(repoUrl, marker, {kind: 'notice'})
    ].join('\n')
}

/**
 * @summary Renders the concise pace-limit note replacing `Next, if you want one` in a merge comment when the author
 * has reached a flow or stock limit (zero curated-start invitations, no timestamp promise on stock ceiling).
 * @param {Object} options
 * @param {Number} [options.maxOutstandingOrg=MAX_OUTSTANDING_OPEN_PRS_ORG]
 * @param {Number} [options.maxPerOrg=MAX_TICKETS_PER_ORG_24H]
 * @param {Number} [options.maxPerRepo=MAX_TICKETS_PER_REPO_24H]
 * @param {String|null} [options.nextEligibleAt=null]
 * @param {Boolean} [options.stockAtCap=false]
 * @returns {String}
 */
export function renderMergeThroughputNote({
    maxOutstandingOrg = MAX_OUTSTANDING_OPEN_PRS_ORG,
    maxPerOrg         = MAX_TICKETS_PER_ORG_24H,
    maxPerRepo        = MAX_TICKETS_PER_REPO_24H,
    nextEligibleAt    = null,
    stockAtCap        = false
} = {}) {
    if (stockAtCap) {
        return `**Contributor pace limit:** You currently have ${maxOutstandingOrg} or more open pull requests across \`neomjs\`. Finish existing open work before taking another ticket.`
    }
    return nextEligibleAt
        ? `**Contributor pace limit:** You have used your current rolling 24-hour ticket slot (${maxPerRepo} per repository, ${maxPerOrg} across \`neomjs\`, max ${maxOutstandingOrg} open PRs at a time). Your next eligible slot opens after \`${nextEligibleAt}\`.`
        : `**Contributor pace limit:** External contributors can take ${maxPerRepo} new ticket per repository and ${maxPerOrg} across \`neomjs\` per rolling 24 hours, with at most ${maxOutstandingOrg} open pull requests at a time.`
}

/**
 * @summary Reports whether a pull request already carries a workflow-bot throughput notice marker for `repo#prNumber`.
 * @param {Object[]} prComments Pull request comments
 * @param {String} repo `owner/name`
 * @param {Number} prNumber Pull request number
 * @returns {Boolean}
 */
export function hasThroughputNotice(prComments, repo, prNumber) {
    return parseThroughputNotice(prComments, repo, prNumber) !== null
}

/**
 * @summary Paginates a GitHub Search query completely with strict `incomplete_results === false` verification.
 * @param {Object} options
 * @returns {Promise<{complete: Boolean, items: Object[], reason?: String}>}
 * @private
 */
async function paginateSearchStrict({github, maxPages = MAX_SEARCH_PAGES, perPage = 100, q}) {
    const items = [];
    for (let page = 1; page <= maxPages; page++) {
        const {data} = await github.rest.search.issuesAndPullRequests(
            page === 1 ? {per_page: perPage, q} : {page, per_page: perPage, q}
        );
        if (!data || typeof data !== 'object' || data.incomplete_results !== false ||
            !Array.isArray(data.items) || !Number.isSafeInteger(data.total_count) || data.total_count < 0) {
            return {complete: false, items: [], reason: 'incomplete-search-results'}
        }
        items.push(...data.items);
        if (items.length >= data.total_count) return {complete: true, items};
        if (data.items.length === 0 || page >= maxPages) {
            return {complete: false, items, reason: 'search-pagination-truncated'}
        }
    }
    return {complete: false, items, reason: 'search-pagination-truncated'}
}

/**
 * @summary Reads pull requests authored by `login` in one repository via strongly-consistent REST APIs, falling back
 * to `pulls.list` on HTTP 410 (issues disabled). Supports both rolling-window (`state: 'all'`, `sinceIso`) and
 * age-independent open-PR (`state: 'open'`) reads.
 * @param {Object} options
 * @returns {Promise<Object[]>}
 * @private
 */
async function listRepoPrs({github, login, owner, repo, sinceIso = null, state = 'all', windowStartMs = -Infinity}) {
    const
        repoFull   = `${owner}/${repo}`,
        loginLower = lower(login),
        found      = [],
        params     = {creator: login, owner, per_page: 100, repo, state, ...(sinceIso ? {since: sinceIso} : {})};
    try {
        const items = await github.paginate(github.rest.issues.listForRepo, params);
        if (!Array.isArray(items)) throw new Error(`malformed issues.listForRepo response for ${repoFull}`);
        for (const item of items) {
            if (!item?.pull_request) continue;
            const createdMs = parseStrictIsoMs(item.created_at);
            if (!Number.isFinite(createdMs) || createdMs <= windowStartMs) continue;
            found.push({
                body      : typeof item.body === 'string' ? item.body : '',
                createdAt : item.created_at,
                id        : item.id,
                isDraft   : Boolean(item.draft),
                number    : item.number,
                repository: repoFull,
                state     : item.state
            })
        }
        return found
    } catch (error) {
        if (Number(error?.status ?? error?.response?.status) === 410 && github.rest.pulls?.list) {
            const prs = await github.paginate(github.rest.pulls.list, {
                direction: 'desc', owner, per_page: 100, repo, sort: 'created', state
            });
            for (const pr of Array.isArray(prs) ? prs : []) {
                if (lower(pr?.user?.login) !== loginLower) continue;
                const createdMs = parseStrictIsoMs(pr.created_at);
                if (!Number.isFinite(createdMs) || createdMs <= windowStartMs) continue;
                found.push({
                    body      : typeof pr.body === 'string' ? pr.body : '',
                    createdAt : pr.created_at,
                    id        : pr.id,
                    isDraft   : Boolean(pr.draft),
                    number    : pr.number,
                    repository: repoFull,
                    state     : pr.state
                })
            }
            return found
        }
        throw error
    }
}

/**
 * @summary Builds a batched GraphQL query inspecting claimed/commented issues for bot acceptances, bot refusals,
 * assignment actor provenance, and linked open/merged PRs.
 * @param {Number[]} numbers Positive issue numbers
 * @returns {String}
 */
export function buildThroughputIssuesQuery(numbers) {
    const selections = numbers.map((num, idx) => {
        if (!isPositiveInt(num)) throw new TypeError(`Invalid issue number: ${num}`);
        return `i${idx}: issue(number: ${num}) { number state labels(first: 20) { pageInfo { hasNextPage } nodes { name } } ` +
            'assignees(first: 10) { pageInfo { hasNextPage } nodes { login } } ' +
            'closedByPullRequestsReferences(first: 20, includeClosedPrs: true) { pageInfo { hasNextPage } nodes { number state merged createdAt author { login } repository { nameWithOwner } } } ' +
            'comments(last: 50) { pageInfo { hasPreviousPage } nodes { databaseId body createdAt author { __typename login } } } ' +
            'timelineItems(last: 30, itemTypes: [ASSIGNED_EVENT, UNASSIGNED_EVENT]) { pageInfo { hasPreviousPage } nodes { __typename ... on AssignedEvent { createdAt actor { __typename login } assignee { ... on User { login } } } ... on UnassignedEvent { createdAt assignee { ... on User { login } } } } } }'
    });
    return `query ContributorThroughputIssues($owner: String!, $repo: String!) { repository(owner: $owner, name: $repo) { ${selections.join(' ')} } }`
}

/**
 * @summary Normalizes a GraphQL actor into REST `{login, type}` form (`github-actions` -> `github-actions[bot]`).
 * @param {Object|null|undefined} actor
 * @returns {{login: String, type: String}|null}
 * @private
 */
function normalizeGraphqlActor(actor) {
    if (!actor || typeof actor !== 'object' || typeof actor.login !== 'string') return null;
    const isBot = actor.__typename === 'Bot';
    const login = isBot && !actor.login.endsWith('[bot]') ? `${actor.login}[bot]` : actor.login;
    return {login, type: isBot ? 'Bot' : (actor.__typename || 'User')}
}

/**
 * @summary Read-only Octokit collector resolving an external contributor's rolling 24-hour org-wide PRs, currently
 * open org-wide PRs of any age, bot-accepted claims (excluding withdrawn claims), unfulfilled reservations, manual
 * maintainer assignments, and per-repository refusal count, then evaluating via {@link evaluateContributorThroughput}.
 * Fails closed (`status: 'unknown'`, `allowed: false`) on any search, fallback, or GraphQL read failure or truncation.
 * @param {Object} options
 * @param {String|Number} [options.at] Evaluation timestamp (defaults to now)
 * @param {Number} [options.concurrency=5] Max concurrent repository scans on HTTP 422 fallback
 * @param {Object[]} [options.currentRepoAssigned=null] Optional pre-fetched current-repo open assigned issues
 * @param {Object|null} [options.excludeOpenPr=null] Optional `{repository, number}` excluded from open stock (e.g. just-merged PR)
 * @param {Object} options.github Octokit client (`rest`, `paginate`, optional `graphql`)
 * @param {Boolean} [options.includeClaimActivity=true] Inspect org/repo claim, reservation, and refusal activity
 * @param {String} options.login External contributor login
 * @param {Object|null} [options.logger=null] Optional logger (`info`, `warning`)
 * @param {Number} [options.maxOutstandingOrg=MAX_OUTSTANDING_OPEN_PRS_ORG]
 * @param {Number} [options.maxPerOrg=MAX_TICKETS_PER_ORG_24H]
 * @param {Number} [options.maxPerRepo=MAX_TICKETS_PER_REPO_24H]
 * @param {Number} [options.maxRefusalsPerRepo=MAX_REFUSALS_PER_REPO_24H]
 * @param {'claim'|'pr'} [options.mode='claim']
 * @param {String} options.owner GitHub organization owner
 * @param {String} options.repo Target repository name
 * @param {Number|null} [options.targetIssueNumber=null] Issue being claimed
 * @param {Object|null} [options.triggeringPr=null] Triggering PR payload on `pull_request_target`
 * @returns {Promise<Object>}
 */
export async function resolveContributorThroughput({
    at                    = new Date().toISOString(),
    concurrency           = 5,
    currentRepoAssigned   = null,
    excludeOpenPr         = null,
    github,
    includeClaimActivity  = true,
    login,
    logger                = null,
    maxOutstandingOrg     = MAX_OUTSTANDING_OPEN_PRS_ORG,
    maxPerOrg             = MAX_TICKETS_PER_ORG_24H,
    maxPerRepo            = MAX_TICKETS_PER_REPO_24H,
    maxRefusalsPerRepo    = MAX_REFUSALS_PER_REPO_24H,
    mode                  = 'claim',
    owner,
    repo,
    targetIssueNumber     = null,
    triggeringPr          = null
} = {}) {
    const
        repository = `${owner}/${repo}`,
        repoLower  = lower(repository),
        loginLower = lower(login),
        atMs       = parseStrictIsoMs(at);

    const fail = (reason, refusals = 0) => evaluateContributorThroughput({
        at, complete: false, excludeOpenPr, maxOutstandingOrg, maxPerOrg, maxPerRepo, maxRefusalsPerRepo, mode,
        refusalsInRepo24h: refusals, repository, targetIssueNumber, triggeringPr, unknownReason: reason
    });

    if (!Number.isFinite(atMs) || !loginLower || !REPO_PATTERN.test(repository)) {
        return fail('invalid-throughput-inputs')
    }

    const
        windowStartMs = atMs - THROUGHPUT_WINDOW_MS,
        sinceIso      = searchStamp(windowStartMs),
        recentPrs     = [],
        openPrs       = [],
        issueMap      = new Map();

    const addIssueCoord = (issueRepo, number) => {
        if (!issueRepo || !isPositiveInt(number)) return;
        const rLower = lower(issueRepo);
        if (!issueMap.has(rLower)) issueMap.set(rLower, {numbers: new Set(), repository: issueRepo});
        issueMap.get(rLower).numbers.add(number)
    };

    const loadPublicRepos = async () => {
        const repos = await github.paginate(github.rest.repos.listForOrg, {org: owner, per_page: 100, type: 'public'});
        if (!Array.isArray(repos)) throw new Error(`could not list public repositories for ${owner}`);
        return repos.filter(entry => entry && entry.private !== true && typeof entry.name === 'string' && entry.name)
    };

    let   cachedPublicRepos = null;
    const getPublicRepos    = async () => cachedPublicRepos ?? (cachedPublicRepos = await loadPublicRepos());

    const runWithConcurrency = async (items, fn) => {
        let   idx     = 0;
        const workers = Math.max(1, Math.min(Number(concurrency) || 5, items.length));
        await Promise.all(Array.from({length: workers}, async () => {
            while (idx < items.length) await fn(items[idx++])
        }))
    };

    const collectSearchPrs = async ({fallbackReason, q, searchReason, state = 'all', target, useWindow = false}) => {
        try {
            const res = await paginateSearchStrict({github, q});
            if (!res.complete) return res.reason;
            for (const item of res.items) {
                const itemRepo = normalizeRepo(item?.repository_url || item?.repository);
                if (!itemRepo || !isPositiveInt(item?.number)) return 'malformed-pr-record';
                target.push({
                    body      : typeof item.body === 'string' ? item.body : '',
                    createdAt : item.created_at,
                    id        : item.id,
                    isDraft   : Boolean(item.draft),
                    number    : item.number,
                    repository: itemRepo,
                    state     : item.state
                })
            }
            return null
        } catch (error) {
            if (!isUnsearchableUserError(error)) {
                logger?.warning?.(`Could not read org PR history (${q}) for ${login}: ${error.message}`);
                return searchReason
            }
            try {
                const publicRepos = await getPublicRepos();
                await runWithConcurrency(publicRepos, async entry => {
                    const found = await listRepoPrs({
                        github, login, owner, repo: entry.name,
                        sinceIso     : useWindow ? sinceIso : null,
                        state,
                        windowStartMs: useWindow ? windowStartMs : -Infinity
                    });
                    target.push(...found)
                });
                return null
            } catch (fallbackError) {
                logger?.warning?.(`Could not scan public org repos for PR history (${login}): ${fallbackError.message}`);
                return fallbackReason
            }
        }
    };

    // 1. Org-wide public PRs opened in the rolling 24h window + all currently open org PRs of any age
    const recentSearchErr = await collectSearchPrs({
        fallbackReason: 'org-pr-fallback-failed',
        q             : `org:${owner} is:public is:pr author:${login} created:>=${sinceIso}`,
        searchReason  : 'org-pr-search-failed',
        state         : 'all',
        target        : recentPrs,
        useWindow     : true
    });
    if (recentSearchErr) return fail(recentSearchErr);

    const openSearchErr = await collectSearchPrs({
        fallbackReason: 'org-open-pr-fallback-failed',
        q             : `org:${owner} is:public is:pr is:open author:${login}`,
        searchReason  : 'org-open-pr-search-failed',
        state         : 'open',
        target        : openPrs,
        useWindow     : false
    });
    if (openSearchErr) return fail(openSearchErr);

    // 2. Strongly-consistent current-repo PRs (recent 24h + all open, eliminates Search lag & covers private caller)
    if (typeof github.paginate === 'function' && github.rest?.issues?.listForRepo) {
        try {
            const [localRecent, localOpen] = await Promise.all([
                listRepoPrs({github, login, owner, repo, sinceIso, state: 'all', windowStartMs}),
                listRepoPrs({github, login, owner, repo, state: 'open'})
            ]);
            recentPrs.push(...localRecent);
            openPrs.push(...localOpen)
        } catch (error) {
            logger?.warning?.(`Could not read current-repo PR history for ${login}: ${error.message}`);
            return fail('local-pr-read-failed')
        }
    }

    const
        recentClaims            = [],
        unfulfilledReservations = [],
        manualAssignedIssues    = [];
    let refusalsInRepo24h = 0;

    // 3. Optional claim, reservation, manual-assignment, and refusal-silence activity
    if (includeClaimActivity) {
        // 3a. Current-repo open assigned issues (strongly consistent)
        if (Array.isArray(currentRepoAssigned)) {
            for (const item of currentRepoAssigned) {
                if (item && !item.pull_request && isPositiveInt(item.number)) addIssueCoord(repository, item.number)
            }
        }
        if (triggeringPr) {
            const trigTargets = Array.isArray(triggeringPr.linkedIssueNumbers)
                ? triggeringPr.linkedIssueNumbers
                : closeTargets(triggeringPr.body || '', repository);
            for (const num of trigTargets) addIssueCoord(repository, num)
        }

        // 3b. Org-wide public open assigned issues
        try {
            const res = await paginateSearchStrict({
                github,
                q: `org:${owner} is:public is:issue is:open assignee:${login}`
            });
            if (!res.complete) return fail(res.reason);
            for (const item of res.items) {
                const itemRepo = normalizeRepo(item?.repository_url || item?.repository);
                if (!itemRepo || !isPositiveInt(item?.number)) return fail('malformed-assigned-issue');
                addIssueCoord(itemRepo, item.number)
            }
        } catch (error) {
            if (!isUnsearchableUserError(error)) {
                logger?.warning?.(`Could not read org-wide assigned issues for ${login}: ${error.message}`);
                return fail('org-assigned-search-failed')
            }
            try {
                const publicRepos = await getPublicRepos();
                await runWithConcurrency(publicRepos, async entry => {
                    try {
                        const assigned = await github.paginate(github.rest.issues.listForRepo, {
                            assignee: login, owner, per_page: 100, repo: entry.name, state: 'open'
                        });
                        for (const item of Array.isArray(assigned) ? assigned : []) {
                            if (!item?.pull_request && isPositiveInt(item?.number)) addIssueCoord(`${owner}/${entry.name}`, item.number)
                        }
                    } catch (repoErr) {
                        if (Number(repoErr?.status ?? repoErr?.response?.status) !== 410) throw repoErr
                    }
                })
            } catch (fallbackError) {
                logger?.warning?.(`Could not scan org assigned issues (${login}): ${fallbackError.message}`);
                return fail('org-assigned-fallback-failed')
            }
        }

        // 3c. Recent commented issues (bot-accepted claims within 24h + per-repo bot refusals within 24h)
        try {
            const res = await paginateSearchStrict({
                github,
                q: `org:${owner} is:public is:issue commenter:${login} updated:>=${sinceIso}`
            });
            if (!res.complete) return fail(res.reason);
            for (const item of res.items) {
                const itemRepo = normalizeRepo(item?.repository_url || item?.repository);
                if (!itemRepo || !isPositiveInt(item?.number)) return fail('malformed-commented-issue');
                addIssueCoord(itemRepo, item.number)
            }
        } catch (error) {
            if (!isUnsearchableUserError(error)) {
                logger?.warning?.(`Could not read recent commented issues for ${login}: ${error.message}`);
                return fail('org-commented-search-failed')
            }
            try {
                const publicRepos = await getPublicRepos();
                await runWithConcurrency(publicRepos, async entry => {
                    try {
                        const updated = await github.paginate(github.rest.issues.listForRepo, {
                            mentioned: login, owner, per_page: 100, repo: entry.name, since: sinceIso, state: 'all'
                        });
                        for (const item of Array.isArray(updated) ? updated : []) {
                            if (!item?.pull_request && isPositiveInt(item?.number)) addIssueCoord(`${owner}/${entry.name}`, item.number)
                        }
                    } catch (repoErr) {
                        if (Number(repoErr?.status ?? repoErr?.response?.status) !== 410) throw repoErr
                    }
                })
            } catch (fallbackError) {
                logger?.warning?.(`Could not scan recent commented issues (${login}): ${fallbackError.message}`);
                return fail('org-commented-fallback-failed')
            }
        }

        // 3d. Batched GraphQL inspection of touched issues (inspect current repo first so early refusal/cap signals resolve fast)
        if (issueMap.size > 0) {
            if (typeof github.graphql !== 'function') return fail('graphql-unavailable');

            const orderedRepos = [...issueMap.values()].sort((a, b) =>
                lower(a.repository) === repoLower ? -1 : lower(b.repository) === repoLower ? 1 : a.repository.localeCompare(b.repository)
            );
            const prByRepoNum = new Map();
            for (const pr of [...recentPrs, ...openPrs]) {
                const key = prKey(pr.repository, pr.number);
                if (!prByRepoNum.has(key)) prByRepoNum.set(key, []);
                prByRepoNum.get(key).push(pr)
            }

            let earlyStop = false;
            for (const {numbers: numSet, repository: entryRepo} of orderedRepos) {
                if (earlyStop) break;
                const
                    [entryOwner, entryName] = entryRepo.split('/'),
                    entryRepoLower          = lower(entryRepo),
                    isCurrentRepo           = entryRepoLower === repoLower,
                    numbers                 = [...numSet].sort((a, b) => b - a);

                for (let offset = 0; offset < numbers.length; offset += GRAPHQL_BATCH) {
                    const batch = numbers.slice(offset, offset + GRAPHQL_BATCH);
                    let res;
                    try {
                        res = await github.graphql(buildThroughputIssuesQuery(batch), {owner: entryOwner, repo: entryName})
                    } catch (error) {
                        logger?.warning?.(`Could not inspect throughput issue history for ${entryRepo}: ${error.message}`);
                        return fail('graphql-issue-read-failed', refusalsInRepo24h)
                    }
                    const repoNode = res?.repository;
                    if (!repoNode || typeof repoNode !== 'object') return fail('graphql-issue-read-incomplete', refusalsInRepo24h);

                    for (let idx = 0; idx < batch.length; idx++) {
                        const node = repoNode[`i${idx}`];
                        if (!node || typeof node !== 'object' || node.number !== batch[idx]) {
                            return fail('graphql-issue-read-incomplete', refusalsInRepo24h)
                        }
                        if (node.labels?.pageInfo?.hasNextPage === true ||
                            node.assignees?.pageInfo?.hasNextPage === true ||
                            node.closedByPullRequestsReferences?.pageInfo?.hasNextPage === true ||
                            node.comments?.pageInfo?.hasPreviousPage === true ||
                            node.timelineItems?.pageInfo?.hasPreviousPage === true) {
                            return fail('graphql-issue-history-truncated', refusalsInRepo24h)
                        }

                        const
                            labels    = (node.labels?.nodes || []).map(l => ({name: l?.name})),
                            isCurated = Boolean(curatedLabel({labels})),
                            isOpen    = String(node.state || '').toUpperCase() === 'OPEN',
                            assigned  = (node.assignees?.nodes || []).some(a => lower(a?.login) === loginLower),
                            comments  = sortByCreation((node.comments?.nodes || []).filter(Boolean).map(c => ({
                                body      : c.body,
                                created_at: c.createdAt,
                                id        : c.databaseId,
                                user      : normalizeGraphqlActor(c.author)
                            }))),
                            timeline  = sortByCreation((node.timelineItems?.nodes || []).filter(Boolean).map(ev => ({
                                actor     : normalizeGraphqlActor(ev.actor),
                                assignee  : ev.assignee,
                                created_at: ev.createdAt,
                                event     : ev.__typename === 'AssignedEvent' ? 'assigned' : 'unassigned'
                            })));

                        // Count bot refusals in the current repository within rolling 24h
                        if (isCurrentRepo) {
                            for (const c of comments) {
                                const cMs = parseStrictIsoMs(c.created_at);
                                if (Number.isFinite(cMs) && cMs > windowStartMs && cMs <= atMs && isRefusalBotComment(c, loginLower)) {
                                    refusalsInRepo24h++
                                }
                            }
                        }

                        // Detect bot claim acceptance vs manual human maintainer assignment
                        const
                            claimRecs    = claimRecords(comments).filter(r => r.kind === 'claim' && lower(r.login) === loginLower),
                            botAccepts   = comments.filter(c => isClaimReply(c, loginLower) && !refusedClaim(c, loginLower)),
                            assignEvents = timeline.filter(ev => ev.event === 'assigned' && lower(ev.assignee?.login) === loginLower),
                            latestAssign = assignEvents.at(-1) || null,
                            botAssignEvs = assignEvents.filter(ev => ev.actor?.type === 'Bot' && ev.actor.login === 'github-actions[bot]'),
                            manualAssign = assigned && latestAssign?.actor?.type === 'User' && botAccepts.length === 0 && claimRecs.length === 0;

                        if (manualAssign) {
                            manualAssignedIssues.push({issueNumber: node.number, repository: entryRepo});
                            continue
                        }

                        // Record bot-accepted claims inside rolling 24h unless cleanly withdrawn without re-assignment
                        const acceptTimes = [
                            ...claimRecs.map(r => parseStrictIsoMs(r.effectiveAt)),
                            ...botAccepts.map(c => parseStrictIsoMs(c.created_at)),
                            ...botAssignEvs.map(ev => parseStrictIsoMs(ev.created_at))
                        ].filter(ms => Number.isFinite(ms) && ms > windowStartMs && ms <= atMs);

                        const latestAcceptMs = acceptTimes.length > 0 ? Math.max(...acceptTimes) : -Infinity;
                        const withdrawnClaim = acceptTimes.length > 0 && !assigned && comments.some(c => {
                            const cMs = parseStrictIsoMs(c.created_at);
                            if (!Number.isFinite(cMs) || cMs < latestAcceptMs || cMs > atMs) return false;
                            return isWithdrawalReply(c, loginLower) || (lower(c.user?.login) === loginLower && isWithdrawal(c.body))
                        }) && !assignEvents.some(ev => {
                            const evMs = parseStrictIsoMs(ev.created_at);
                            return Number.isFinite(evMs) && evMs > latestAcceptMs && evMs <= atMs
                        });

                        if (acceptTimes.length > 0 && !withdrawnClaim) {
                            recentClaims.push({
                                effectiveAt: new Date(Math.min(...acceptTimes)).toISOString(),
                                issueNumber: node.number,
                                repository : entryRepo
                            })
                        }

                        // Record linked PRs from GraphQL back onto recentPrs and openPrs (covers sidebar ConnectedEvent links too)
                        const linkedNodes    = (node.closedByPullRequestsReferences?.nodes || []).filter(Boolean);
                        let   hasFulfilledPr = false;
                        for (const linkedPr of linkedNodes) {
                            const linkedRepo = normalizeRepo(linkedPr.repository);
                            if (!linkedRepo || lower(linkedRepo) !== entryRepoLower) continue;
                            if (lower(linkedPr.author?.login) !== loginLower) continue;
                            const st = String(linkedPr.state || '').toUpperCase();
                            if (st === 'OPEN' || st === 'MERGED' || linkedPr.merged === true) {
                                hasFulfilledPr = true
                            }
                            for (const existingPr of prByRepoNum.get(prKey(linkedRepo, linkedPr.number)) || []) {
                                existingPr.linkedIssueNumbers = [...new Set([...(existingPr.linkedIssueNumbers || []), node.number])]
                            }
                        }

                        // Open bot-claimed curated assignment with no open/merged linked PR = unfulfilled reservation
                        if (isOpen && isCurated && assigned && !hasFulfilledPr) {
                            const assignMs = latestAssign ? parseStrictIsoMs(latestAssign.created_at) : NaN;
                            unfulfilledReservations.push({
                                ...(Number.isFinite(assignMs) ? {effectiveAt: new Date(assignMs).toISOString()} : {}),
                                issueNumber: node.number,
                                repository : entryRepo
                            })
                        }
                    }

                    // Early exit on burst once already silenced and current-repo cap is provably filled (claim mode)
                    if (mode === 'claim' && isCurrentRepo && refusalsInRepo24h >= maxRefusalsPerRepo) {
                        const probe = evaluateContributorThroughput({
                            at, complete: true, excludeOpenPr, manualAssignedIssues, maxOutstandingOrg, maxPerOrg,
                            maxPerRepo, maxRefusalsPerRepo, mode: 'claim', openPrs, recentClaims, recentPrs,
                            refusalsInRepo24h, repository, targetIssueNumber, unfulfilledReservations
                        });
                        if (!probe.allowed) { earlyStop = true; break }
                    }
                }
            }
        }
    }

    return evaluateContributorThroughput({
        at,
        complete: true,
        excludeOpenPr,
        manualAssignedIssues,
        maxOutstandingOrg,
        maxPerOrg,
        maxPerRepo,
        maxRefusalsPerRepo,
        mode,
        openPrs,
        recentClaims,
        recentPrs,
        refusalsInRepo24h,
        repository,
        targetIssueNumber,
        triggeringPr,
        unfulfilledReservations
    })
}
