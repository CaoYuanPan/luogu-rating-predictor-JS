// ==UserScript==
// @name         洛谷等级分预测
// @namespace    https://github.com/CaoYuanPan
// @homepageURL  https://github.com/CaoYuanPan/luogu-rating-predictor-JS
// @supportURL   https://github.com/CaoYuanPan/luogu-rating-predictor-JS/issues
// @version      1.0.0
// @description  在浏览器本地近似预测当前登录用户的洛谷等级分，并重绘官方历史趋势图；自包含 SVG，不依赖第三方服务。中低排名误差可能较大，仅供参考。
// @author       a_small_OIer & Sakument_tree & Flareon
// @match        https://www.luogu.com.cn/contest/*
// @match        https://www.luogu.com.cn/user/*
// @grant        GM_xmlhttpRequest
// @connect      www.luogu.com.cn
// @connect      luogu.com.cn
// @run-at       document-end
// @license      MIT
// @noframes
// ==/UserScript==
/*
 * 洛谷等级分预测
 *
 * Copyright (c) 2026 a-small-OIer
 * Copyright (c) 2026 Flareon
 * 本项目以 MIT 许可证发布；第三方版权与许可声明见 THIRD_PARTY_NOTICES.md。
 *
 * 一个在浏览器本地计算洛谷等级分预测、并重绘官方历史趋势图的用户脚本。
 *
 * 功能：
 *   1. 个人主页 / 练习页：用自包含 SVG 重绘官方等级分趋势图；
 *   2. 已结束但未正式结算的 rated 比赛排行榜页：本地计算当前登录用户
 *      本人的预测等级分变动，并在主页以橙色虚线叠加。
 *
 * 安装：Tampermonkey / ScriptCat -> 新建脚本 -> 粘贴本文件全文 -> 保存。
 * 预测需要登录洛谷；匿名只能查看官方历史曲线。
 *
 * 数据与安全：
 *   - 只请求 www.luogu.com.cn / luogu.com.cn 的同源公开接口；
 *   - 不请求任何第三方服务或外部域名，不加载外部脚本 / 字体 / 图片；
 *   - 请求串行限速（默认 2.5 秒），结果仅保存在浏览器 localStorage；
 *   - 图表为自包含 SVG + 原生 DOM，不加载外部图表库，因此不受
 *     洛谷 CSP 对外部脚本的限制。
 *
 * 精度声明：
 *   公式来自社区对洛谷公开结算数据的反向拟合，并非官方公式。
 *   脚本不会逐人抓取整场参赛者的历史 Rating，其他选手的 APerf 使用
 *   回放校准的排名分布近似；中低排名、零历史/首场样本和样本外比赛
 *   仍可能存在较大偏差，结果仅供参考；仅预测当前登录用户本人。
 *
 * 算法参考：px_poxiao《洛谷等级分预测公式》、luogu-archive（MIT）及
 * 社区 XLG-等级分 的实现思路。本项目以 MIT 许可证发布，详见 LICENSE；
 * 第三方版权与许可声明见 THIRD_PARTY_NOTICES.md。
 */
(function () {
  'use strict';
  if (window.__LGP_FIXED_LOADED__ || (document.documentElement && document.documentElement.dataset.lgpFixedLoaded === '1')) return;
  window.__LGP_FIXED_LOADED__ = true;
  if (document.documentElement) document.documentElement.dataset.lgpFixedLoaded = '1';

/*
 * Core rating prediction math for the Luogu rating predictor.
 *
 * Pure functions only (no DOM, no network).  The model follows the
 * community-reverse-engineered Luogu / AtCoder-style formula:
 *   - 0.9^i exponential history weights, latest event first
 *   - APerf as weighted mean of historical Perf
 *   - Perf solved from rank via  sum(1 / (1 + 6^((X - A_j)/400))) = rank - 0.5
 *   - no first-contest 1.5x stretch
 *   - RPerf = min(Perf, RATEDBOUND + 400)
 *   - low-event penalty f(n) from 0.81^i weights
 *   - Rating = round(max(0, 800*log2(M_n) - f(n)))
 *   - incremental update when the old public rating is positive
 *   - separate Perf/Rating histories for zero-rated events, plus chaining of
 *     earlier unsettled contests
 */
const LGP = (function () {
  'use strict';

  const WEIGHT_DECAY = 0.9;
  const LOW_EVENT_PENALTY = 1200;
  const RANK_BASE = 6;
  const RANK_SCALE = 400;
  const PERF_MIN = -4000;
  const PERF_MAX = 6000;

  function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
  function toNumber(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }
  function roundInt(value) { return Math.round(value); }

  // ------------------------------------------------------------------
  //  Public Luogu rating formula (fit published by px_poxiao; not official)
  // ------------------------------------------------------------------
  function lowPerfPenalty(n) {
    if (!(n > 0)) return LOW_EVENT_PENALTY;
    let s09 = 0;
    let s081 = 0;
    for (let i = 1; i <= n; i++) {
      s09 += Math.pow(WEIGHT_DECAY, i);
      s081 += Math.pow(WEIGHT_DECAY * WEIGHT_DECAY, i);
    }
    const fn = Math.sqrt(s081) / s09;
    const finf = (1 - WEIGHT_DECAY) / Math.sqrt(1 - WEIGHT_DECAY * WEIGHT_DECAY);
    return LOW_EVENT_PENALTY * (fn - finf) / (1 - finf);
  }

  function ratingFromRPerfHistory(rperfsLatestFirst) {
    const n = Array.isArray(rperfsLatestFirst) ? rperfsLatestFirst.length : 0;
    if (!n) return 0;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      const w = Math.pow(WEIGHT_DECAY, i + 1);
      num += Math.pow(2, toNumber(rperfsLatestFirst[i], 0) / 800) * w;
      den += w;
    }
    return roundInt(Math.max(0, 800 * Math.log2(num / den) - lowPerfPenalty(n)));
  }

  function incrementalRating(oldRating, historyCount, rperfNew) {
    const n = Math.max(0, toNumber(historyCount, 0));
    const old = toNumber(oldRating, 0);
    const sn = WEIGHT_DECAY * (1 - Math.pow(WEIGHT_DECAY, n)) / (1 - WEIGHT_DECAY);
    const mOld = Math.pow(2, (old + lowPerfPenalty(n)) / 800);
    const mNew = (Math.pow(2, toNumber(rperfNew, 0) / 800) + mOld * sn) / (1 + sn);
    return roundInt(Math.max(0, 800 * Math.log2(mNew) - lowPerfPenalty(n + 1)));
  }

  function backOutRPerf(oldRating, eventsBefore, newRating) {
    let lo = -3000;
    let hi = 6000;
    for (let iter = 0; iter < 70; iter++) {
      const mid = (lo + hi) / 2;
      if (incrementalRating(oldRating, eventsBefore, mid) < newRating) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  }

  function zeroHistoryDefault(count) {
    if (!(count > 0)) return 0;
    if (count === 1) return 575;
    if (count === 2) return 675;
    if (count === 3) return 400;
    return 350;
  }

  function inferIncrementRPerf(oldRating, historyCount, newRating) {
    const n = Math.max(0, toNumber(historyCount, 0));
    let oldWeightSum = 0;
    for (let i = 1; i <= n; i++) oldWeightSum += Math.pow(WEIGHT_DECAY, i);
    const oldAverage = Math.pow(2, (toNumber(oldRating, 0) + lowPerfPenalty(n)) / 800);
    const newAverage = Math.pow(2, (toNumber(newRating, 0) + lowPerfPenalty(n + 1)) / 800);
    const value = newAverage * (1 + oldWeightSum) - oldAverage * oldWeightSum;
    return value > 0 ? 800 * Math.log2(value) : -10000;
  }

  // Reconstruct RPerf history from a complete public rating sequence, handling
  // zero-rated events in the same way as the calibration reference.
  // Returns RPerfs latest-first. zeroHistoryRPerf=null is the "Perf history"
  // variant; a scalar from zeroHistoryDefault(count) is the "Rating history".
  function inferCompleteRPerfs(ratingsOldestFirst, zeroHistoryRPerf) {
    const ratings = (Array.isArray(ratingsOldestFirst) ? ratingsOldestFirst : []).map((v) => Math.trunc(toNumber(v, 0)));
    if (!ratings.length) return [];
    let firstPositive = -1;
    for (let i = 0; i < ratings.length; i++) { if (ratings[i] > 0) { firstPositive = i; break; } }
    if (firstPositive === -1) {
      const boundary = zeroHistoryRPerf != null ? Number(zeroHistoryRPerf) : lowPerfPenalty(ratings.length);
      return ratings.map(() => boundary);
    }
    const firstCount = firstPositive + 1;
    const prefixValue = ratings[firstPositive] + lowPerfPenalty(firstCount);
    const oldestFirst = new Array(firstCount).fill(prefixValue);
    for (let index = firstCount; index < ratings.length; index++) {
      const oldRating = ratings[index - 1];
      const newRating = ratings[index];
      let rperf;
      if (oldRating > 0 && newRating > 0) {
        rperf = inferIncrementRPerf(oldRating, index, newRating);
      } else if (newRating > 0) {
        rperf = newRating + lowPerfPenalty(index + 1);
      } else {
        rperf = zeroHistoryRPerf != null ? Number(zeroHistoryRPerf) : lowPerfPenalty(index + 1);
      }
      oldestFirst.push(rperf);
    }
    return oldestFirst.reverse();
  }

  function inferContestCenter(contest) {
    const name = String(contest && contest.name || '');
    const threshold = toNumber(contest && contest.eloThreshold, NaN);
    const lower = name.toLowerCase();
    if ((lower.includes('div.4') || lower.includes('div4')) && Math.abs(threshold - 1200) < 1e-9) return 600;
    if ((lower.includes('div.3') || lower.includes('div3')) && Math.abs(threshold - 1600) < 1e-9) return 1000;
    if ((lower.includes('div.2') || lower.includes('div2')) && Math.abs(threshold - 2000) < 1e-9) return 1400;
    return 700;
  }

  // Conservative (pre-calibration) rank-to-APerf curve.  Used for zero-history
  // targets in the low tail, where the lower part of the distribution matters
  // most for the implied RPerf.
  function approxAPerfConservative(rank, total) {
    const t = Math.max(1, toNumber(total, 1));
    const p = (toNumber(rank, 1) - 0.5) / t;
    return 1800 * Math.exp(-3.5 * p) + 200;
  }

  // Rank-to-APerf distribution calibrated against public settled-contest
  // replays (334135 and 333459).  The top end keeps the conservative curve;
  // the middle/lower field uses 496.2 + 862.4*exp(-p), blended smoothly over
  // p in [0.03, 0.15].  This is an approximation, not official data.
  function approxAPerf(rank, total) {
    const t = Math.max(1, toNumber(total, 1));
    const p = (toNumber(rank, 1) - 0.5) / t;
    const top = 1800 * Math.exp(-3.5 * p) + 200;
    const mid = 496.2 + 862.4 * Math.exp(-1.0 * p);
    const w = clamp((p - 0.03) / 0.12, 0, 1);
    return (1 - w) * top + w * mid;
  }

  // ------------------------------------------------------------------
  //  Reconstruct a user's pre-contest state from public official Elo history.
  //  elo: Luogu user page data.elo array (normally latest first).
  //  predictedPrior: earlier unsettled contests already predicted locally.
  // ------------------------------------------------------------------
  function prepareHistory(elo, contestStart, contestId, contest, predictedPrior) {
    const list = Array.isArray(elo) ? elo.slice().filter(Boolean) : [];
    list.sort((a, b) => toNumber(a.time, 0) - toNumber(b.time, 0));
    const start = toNumber(contestStart, 0);
    const cid = toNumber(contestId, 0);
    const prior = [];
    let laterCount = 0;
    let totalHint = 0;
    for (const entry of list) {
      const time = toNumber(entry.contest && entry.contest.endTime, toNumber(entry.time, 0));
      const entryContestId = toNumber(entry.contest && entry.contest.id, 0);
      totalHint = Math.max(totalHint, toNumber(entry.userCount, 0));
      if (entryContestId === cid || time >= start) laterCount++;
      else prior.push(entry);
    }
    totalHint = Math.max(totalHint, list.length);
    const n = Math.max(prior.length, totalHint - laterCount);
    const oldRating = prior.length ? toNumber(prior[prior.length - 1].rating, 0) : 0;

    // Public rating 0 does not identify a unique RPerf, so the model keeps
    // separate Perf and Rating histories and pads hidden earlier events with
    // zeros.  The zero-history defaults are 575/675/400/350 (n=1/2/3/4+).
    const knownRatings = prior.map((entry) => toNumber(entry.rating, 0));
    const fullCount = Math.max(n, knownRatings.length);
    const paddedRatings = new Array(Math.max(0, fullCount - knownRatings.length)).fill(0).concat(knownRatings);
    const perfRperfsLatestFirst = inferCompleteRPerfs(paddedRatings, null);
    const ratingRperfsLatestFirst = inferCompleteRPerfs(paddedRatings, zeroHistoryDefault(fullCount));
    const rperfsLatestFirst = perfRperfsLatestFirst.slice();

    // Chain earlier unsettled contests that already have local predictions.
    // The caller filters out contests that are already in the official history.
    const extras = (Array.isArray(predictedPrior) ? predictedPrior : []).filter((p) => {
      return p && p.ok && p.eligible !== false && Number(p.contestId) !== cid &&
        Number(p.endTime) > 0 && Number(p.endTime) <= start && Number.isFinite(Number(p.rperf));
    }).sort((a, b) => Number(a.endTime) - Number(b.endTime));
    let chainedOldRating = oldRating;
    let chainedCount = n;
    let chained = 0;
    for (const extra of extras) {
      rperfsLatestFirst.unshift(Number(extra.rperf));
      ratingRperfsLatestFirst.unshift(Number(extra.rperf));
      chainedOldRating = Number(extra.newRating);
      chainedCount += 1;
      chained += 1;
    }
    const effectiveOldRating = chained ? chainedOldRating : oldRating;
    const effectiveCount = chained ? chainedCount : n;

    let aperf;
    if (rperfsLatestFirst.length) {
      let num = 0;
      let den = 0;
      for (let i = 0; i < rperfsLatestFirst.length; i++) {
        const w = Math.pow(WEIGHT_DECAY, i + 1);
        num += rperfsLatestFirst[i] * w;
        den += w;
      }
      aperf = num / den;
    } else if (effectiveOldRating > 0) {
      aperf = effectiveOldRating;
    } else {
      aperf = inferContestCenter(contest);
    }

    const warnings = [];
    if (effectiveOldRating === 0) warnings.push('赛前公开等级分为 0，内部实力无法唯一反推');
    const knownCount = prior.length + chained;
    if (effectiveCount > knownCount) warnings.push('部分早期等级分历史未公开，使用已知历史近似');
    if (effectiveCount > 0 && effectiveCount <= 5) warnings.push('参赛场次不超过 5 场，预测误差可能较大');
    if (!rperfsLatestFirst.length) warnings.push('没有历史等级分记录，按赛前初始实力估算');
    if (chained) warnings.push('赛前等级分包含前序比赛预测，前序比赛正式结算后预测会自动调整');

    return {
      oldRating: effectiveOldRating,
      n: effectiveCount,
      priorCount: prior.length,
      knownCount,
      chainedPredictions: chained,
      rperfsLatestFirst,
      ratingRperfsLatestFirst,
      aperf,
      warnings
    };
  }

  // ------------------------------------------------------------------
  //  Rank-model helpers
  // ------------------------------------------------------------------
  function expectedAhead(performance, strengths) {
    let total = 0;
    for (let i = 0; i < strengths.length; i++) {
      const exponent = (performance - strengths[i]) / RANK_SCALE;
      if (exponent > 60) continue;
      if (exponent < -60) { total += 1; continue; }
      total += 1 / (1 + Math.pow(RANK_BASE, exponent));
    }
    return total;
  }

  function performanceFromRank(rank, strengths) {
    const target = rank - 0.5;
    let lo = PERF_MIN;
    let hi = PERF_MAX;
    for (let iter = 0; iter < 70; iter++) {
      const mid = (lo + hi) / 2;
      if (expectedAhead(mid, strengths) > target) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  }

  // ------------------------------------------------------------------
  //  Scoreboard analysis.  rows: [{uid, name, score, runningTime}]
  //  Luogu OI-style ranking: tied scores share the average rank.
  //  Penalized rows (score < 0) are excluded from the rated pool.
  // ------------------------------------------------------------------
  function analyzeScoreboard(rows, selfUid) {
    const normalized = (Array.isArray(rows) ? rows : []).map((row) => ({
      uid: toNumber(row && row.uid, 0),
      name: String(row && row.name || ''),
      score: toNumber(row && row.score, 0),
      runningTime: toNumber(row && (row.runningTime != null ? row.runningTime : row.rt), 0)
    })).filter((row) => row.uid > 0);
    normalized.sort((a, b) => b.score - a.score || a.runningTime - b.runningTime || a.uid - b.uid);
    const eligible = normalized.filter((row) => row.score >= 0);
    const rankByUid = new Map();
    const tieInfo = new Map();
    let index = 0;
    while (index < eligible.length) {
      let end = index + 1;
      while (end < eligible.length && eligible[end].score === eligible[index].score) end++;
      const average = ((index + 1) + end) / 2;
      for (let i = index; i < end; i++) {
        rankByUid.set(eligible[i].uid, average);
        tieInfo.set(eligible[i].uid, { rank: average, groupSize: end - index, start: index + 1, end });
      }
      index = end;
    }
    const self = normalized.find((row) => row.uid === toNumber(selfUid, 0)) || null;
    return {
      sorted: normalized,
      eligible,
      rankByUid,
      tieInfo,
      self,
      total: eligible.length,
      penalizedCount: normalized.length - eligible.length
    };
  }

  function buildStrengthPool(analysis, selfUid, selfAperf, curveFn) {
    const total = Math.max(1, analysis.total);
    const curve = typeof curveFn === 'function' ? curveFn : approxAPerf;
    const pool = [];
    for (let i = 0; i < analysis.eligible.length; i++) {
      const row = analysis.eligible[i];
      if (row.uid === toNumber(selfUid, 0)) {
        pool.push(selfAperf);
      } else {
        const rank = analysis.rankByUid.get(row.uid);
        pool.push(curve(rank == null ? i + 1 : rank, total));
      }
    }
    return pool;
  }

  // ------------------------------------------------------------------
  //  Full prediction for one user in one ended, unsettled, rated contest.
  //  opts: { contest, elo, scoreboardRows, selfUid, now }
  // ------------------------------------------------------------------
  function predictContest(opts) {
    const contest = opts && opts.contest;
    const selfUid = toNumber(opts && opts.selfUid, 0);
    const now = opts && opts.now != null ? toNumber(opts.now, 0) : Math.floor(Date.now() / 1000);
    if (!contest) return { ok: false, code: 'no-contest', message: '缺少比赛信息' };
    const threshold = toNumber(contest.eloThreshold, 0);
    if (!(threshold > 0)) return { ok: false, code: 'unrated', message: '本场比赛不计等级分' };
    if (!(toNumber(contest.endTime, 0) < now)) return { ok: false, code: 'not-ended', message: '比赛尚未结束，结算后才能预测' };
    if (!(selfUid > 0)) return { ok: false, code: 'not-logged-in', message: '请先登录洛谷' };

    const base = {
      contestId: toNumber(contest.id, 0),
      contestName: String(contest.name || ''),
      startTime: toNumber(contest.startTime, 0),
      endTime: toNumber(contest.endTime, 0),
      threshold,
      uid: selfUid,
      registeredCount: toNumber(contest.totalParticipants, 0) || null,
      predictedAt: Date.now(),
      source: 'local-v1',
      eligible: true
    };
    const history = prepareHistory(opts && opts.elo, contest.startTime, contest.id, contest, opts && opts.predictedPrior);
    const warnings = history.warnings.slice();
    const meta = {
      ...base,
      oldRating: history.oldRating,
      n: history.n,
      knownHistoryCount: history.knownCount,
      aperf: history.aperf,
      rank: null,
      tieGroupSize: null,
      totalRows: null,
      perf: null,
      rperf: null,
      newRating: history.oldRating,
      delta: 0,
      warnings
    };

    if (history.oldRating >= threshold) {
      warnings.push('赛前等级分不低于本场等级分阈值');
      return { ...meta, ok: true, eligible: false, newRating: history.oldRating, delta: 0 };
    }

    const analysis = analyzeScoreboard(opts && opts.scoreboardRows, selfUid);
    if (!analysis.self) {
      return { ...meta, ok: false, code: 'not-in-scoreboard', message: '未在排行榜中找到你的提交记录（未参赛或未提交）' };
    }
    if (analysis.self.score < 0) {
      return { ...meta, ok: false, code: 'penalized', message: '该参赛记录已被处罚，不参与等级分预测' };
    }
    const rankInfo = analysis.tieInfo.get(selfUid);
    const rank = analysis.rankByUid.get(selfUid);
    if (rank == null || !rankInfo) {
      return { ...meta, ok: false, code: 'no-rank', message: '无法计算你的排名' };
    }

    // Zero-history targets in the low tail are dominated by the conservative
    // curve; everywhere else (including mid-rank zero-history users) use the
    // replay-calibrated curve.
    const selfP = (rank - 0.5) / Math.max(1, analysis.total);
    const curveFn = (history.oldRating === 0 && selfP >= 0.5) ? approxAPerfConservative : approxAPerf;
    const pool = buildStrengthPool(analysis, selfUid, history.aperf, curveFn);
    const perf = performanceFromRank(rank, pool);
    const rperf = Math.min(perf, threshold + 400);
    let newRating;
    if (history.oldRating > 0 && history.n > 0) {
      newRating = incrementalRating(history.oldRating, history.n, rperf);
    } else {
      newRating = ratingFromRPerfHistory([rperf, ...history.ratingRperfsLatestFirst]);
    }
    newRating = Math.min(newRating, threshold);
    const delta = newRating - history.oldRating;

    if (history.oldRating === 0) {
      if (history.n <= 1) {
        warnings.push('赛前公开等级分为 0 且历史不超过 1 场：首场 Perf/RPerf 无法唯一反推，按档案库零历史默认值估计；这是误差最大的边缘情况之一');
      } else {
        warnings.push('赛前公开等级分为 0：历史 RPerf 按档案库零历史默认值估计，误差可能较大');
      }
    }
    if (rperf < threshold + 400 - 1e-9) warnings.push('本场未触发 RPerf 上限，预测对排名分布近似更敏感，样本外误差可能较大');
    warnings.push('排名与对手池按榜单未处罚人数计算（未提交者不在榜单内，也不参与评级）；未剔除赛前等级分已达上限或洛谷侧未实际评级的选手；对手 APerf 采用回放校准分布近似，结果仅供参考');

    return {
      ...meta,
      ok: true,
      eligible: true,
      newRating,
      delta,
      rank,
      tieGroupSize: rankInfo.groupSize,
      totalRows: analysis.total,
      penalizedCount: analysis.penalizedCount,
      perf,
      rperf,
      warnings: Array.from(new Set(warnings))
    };
  }

  // ------------------------------------------------------------------
  //  FlatBuffers decoder for Luogu's contest scoreboard binary
  //  (application/vnd.luogu.spilopelia.contest-scoreboard).
  //  The schema is defined in Luogu's frontend chunk MOD1213; only the
  //  fields needed for ranking are read here.
  // ------------------------------------------------------------------
  function parseScoreboardBinary(input, expectedContestId) {
    let bytes;
    if (input instanceof Uint8Array) bytes = input;
    else if (ArrayBuffer.isView(input)) bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    else if (input instanceof ArrayBuffer) bytes = new Uint8Array(input);
    else if (input && typeof input === 'object' && typeof input.byteLength === 'number') {
      // Cross-realm ArrayBuffer / Uint8Array (e.g. extension or iframe realms).
      if (input.buffer && typeof input.byteOffset === 'number') bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      else bytes = new Uint8Array(input);
    } else {
      throw new Error('榜单数据格式无效');
    }

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    function readInt8(pos) { return dv.getInt8(pos); }
    function readUint8(pos) { return dv.getUint8(pos); }
    function readInt16(pos) { return dv.getInt16(pos, true); }
    function readUint16(pos) { return dv.getUint16(pos, true); }
    function readInt32(pos) { return dv.getInt32(pos, true); }
    function readUint32(pos) { return dv.getUint32(pos, true); }
    function readInt64(pos) {
      const lo = dv.getUint32(pos, true);
      const hi = dv.getInt32(pos + 4, true);
      return hi * 4294967296 + lo;
    }
    function offset(pos, fieldOffset) {
      const vtable = pos - readInt32(pos);
      return fieldOffset < readInt16(vtable) ? readInt16(vtable + fieldOffset) : 0;
    }
    function indirect(pos) { return pos + readInt32(pos); }
    function vector(pos) { return pos + readInt32(pos) + 4; }
    function vectorLen(pos) { return readInt32(pos + readInt32(pos)); }
    const decoder = new TextDecoder('utf-8');
    function stringAt(pos) {
      let p = pos + readInt32(pos);
      const len = readInt32(p);
      p += 4;
      return decoder.decode(bytes.subarray(p, p + len));
    }

    // Split frame stream: 4-byte big-endian length + FlatBuffer frame.
    const frames = [];
    let cursor = 0;
    while (cursor < bytes.length) {
      if (bytes.length - cursor < 4) throw new Error('榜单数据被截断');
      const len = dv.getUint32(cursor, false);
      cursor += 4;
      if (len < 4 || len > bytes.length - cursor) throw new Error('榜单帧长度无效');
      frames.push(bytes.subarray(cursor, cursor + len));
      cursor += len;
    }
    if (!frames.length) throw new Error('榜单为空');

    // Header frame.
    const hdv = new DataView(frames[0].buffer, frames[0].byteOffset, frames[0].byteLength);
    const headerRoot = hdv.getInt32(0, true);
    function hOffset(pos, fieldOffset) {
      const vtable = pos - hdv.getInt32(pos, true);
      return fieldOffset < hdv.getInt16(vtable, true) ? hdv.getInt16(vtable + fieldOffset, true) : 0;
    }
    const hid = hOffset(headerRoot, 4) ? Number(hdv.getBigInt64(headerRoot + hOffset(headerRoot, 4), true)) : 0;
    if (expectedContestId != null && hid && Number(expectedContestId) !== hid) {
      throw new Error('榜单比赛编号不匹配');
    }

    function parseSlice(frame, out) {
      const dv2 = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const root = dv2.getInt32(0, true);
      function off(pos, fieldOffset) {
        const vtable = pos - dv2.getInt32(pos, true);
        return fieldOffset < dv2.getInt16(vtable, true) ? dv2.getInt16(vtable + fieldOffset, true) : 0;
      }
      const rowsOff = off(root, 4);
      if (!rowsOff) return;
      const rowsBase = root + rowsOff;
      const v = rowsBase + dv2.getInt32(rowsBase, true) + 4;
      const n = dv2.getInt32(rowsBase + dv2.getInt32(rowsBase, true), true);
      for (let i = 0; i < n; i++) {
        const rowPos = v + 4 * i + dv2.getInt32(v + 4 * i, true);
        const userOff = off(rowPos, 4);
        let uid = 0;
        let name = '';
        if (userOff) {
          const userPos = rowPos + userOff + dv2.getInt32(rowPos + userOff, true);
          const uidOff = off(userPos, 4);
          if (uidOff) {
            const lo = dv2.getUint32(userPos + uidOff, true);
            const hi = dv2.getInt32(userPos + uidOff + 4, true);
            uid = hi * 4294967296 + lo;
          }
          const nameOff = off(userPos, 10);
          if (nameOff) {
            let p = userPos + nameOff + dv2.getInt32(userPos + nameOff, true);
            const len = dv2.getInt32(p, true);
            p += 4;
            name = new TextDecoder('utf-8').decode(new Uint8Array(frame.buffer, frame.byteOffset + p, len));
          }
        }
        const scoreOff = off(rowPos, 6);
        const score = scoreOff ? (() => { const p = rowPos + scoreOff; return dv2.getInt32(p + 4, true) * 4294967296 + dv2.getUint32(p, true); })() : 0;
        const rtOff = off(rowPos, 8);
        const runningTime = rtOff ? (() => { const p = rowPos + rtOff; return dv2.getInt32(p + 4, true) * 4294967296 + dv2.getUint32(p, true); })() : 0;
        if (uid > 0) out.push({ uid, name, score, runningTime });
      }
    }

    const rows = [];
    for (let i = 1; i < frames.length; i++) parseSlice(frames[i], rows);
    return { contestId: hid, rows, frameCount: frames.length };
  }

  // ------------------------------------------------------------------
  //  Joined-contests response normalizer (for profile auto-discovery).
  //  Supports both plain {contests:[...]} and paginated {contests:{result:[...]}}.
  // ------------------------------------------------------------------
  function extractJoinedContests(payload) {
    if (!payload) return [];
    const roots = [payload, payload.data, payload.currentData, payload.result, payload.contests];
    for (const root of roots) {
      if (!root) continue;
      if (Array.isArray(root)) return root;
      const candidates = [root.contests, root.items, root.list, root.records];
      for (const candidate of candidates) {
        if (Array.isArray(candidate)) return candidate;
        if (candidate && Array.isArray(candidate.result)) return candidate.result;
        if (candidate && Array.isArray(candidate.items)) return candidate.items;
      }
    }
    return [];
  }

  return {
    WEIGHT_DECAY,
    clamp,
    lowPerfPenalty,
    ratingFromRPerfHistory,
    incrementalRating,
    backOutRPerf,
    inferIncrementRPerf,
    inferCompleteRPerfs,
    zeroHistoryDefault,
    inferContestCenter,
    approxAPerf,
    approxAPerfConservative,
    prepareHistory,
    expectedAhead,
    performanceFromRank,
    analyzeScoreboard,
    buildStrengthPool,
    predictContest,
    parseScoreboardBinary,
    extractJoinedContests
  };
})();

if (typeof module !== 'undefined' && module.exports) module.exports = LGP;

/* Userscript UI.
 *
 * Runs on https://www.luogu.com.cn/user/* and /contest/*.
 *  - User page: replaces the native rating chart with a self-contained SVG
 *    (no external chart library, CSP-safe) and overlays locally computed
 *    predictions for unsettled contests as a dashed line.
 *  - Contest scoreboard: computes a prediction for the logged-in user only,
 *    from the public scoreboard binary and the official Elo history.
 *
 * Only requests same-origin Luogu endpoints, with serial rate limiting and
 * localStorage caching.  No data is uploaded and no third-party service is
 * contacted.  All predictions are unofficial approximations; see README/LICENSE.
 */
(function () {
  'use strict';

  const API_ORIGIN = 'https://www.luogu.com.cn';
  const STORE_PRED = 'lgp_fixed_predictions_v1';
  const STORE_ELO = 'lgp_fixed_elo_cache_v1';
  const STORE_COOLDOWN = 'lgp_fixed_api_cooldown_v1';
  const STORE_DISCOVERY = 'lgp_fixed_discovery_v1';
  const PREDICTION_TTL = 12 * 3600 * 1000;
  const ELO_CACHE_TTL = 10 * 60 * 1000;
  const DISCOVERY_TTL = 5 * 60 * 1000;
  const REQUEST_TIMEOUT = 20000;
  const DEFAULT_REQUEST_INTERVAL = 2500;
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const requestInterval = (() => {
    const override = Number(window.__LGP_MIN_INTERVAL__);
    return Number.isFinite(override) && override >= 0 ? override : DEFAULT_REQUEST_INTERVAL;
  })();

  // ------------------------------------------------------------------
  //  Small utilities
  // ------------------------------------------------------------------
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nowSec = () => Math.floor(Date.now() / 1000);

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function formatDateTime(ts) {
    const n = Number(ts);
    if (!Number.isFinite(n) || n <= 0) return '';
    const d = new Date(n * 1000);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function formatShortDate(ts, spanSec) {
    const d = new Date(Number(ts) * 1000);
    if (!Number.isFinite(d.getTime())) return '';
    if (spanSec <= 45 * 86400) return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
    if (spanSec <= 370 * 86400) return d.getFullYear() + '-' + pad2(d.getMonth() + 1);
    return String(d.getFullYear());
  }

  function signed(n) {
    const v = Number(n) || 0;
    return (v > 0 ? '+' : '') + v;
  }

  function readStore(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) { return fallback; }
  }

  function writeStore(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* ignore quota */ }
  }

  function parseContext() {
    const scripts = document.querySelectorAll('script#lentille-context');
    for (let i = scripts.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(scripts[i].textContent || '');
        if (parsed && parsed.data) return parsed;
      } catch (e) { /* try previous */ }
    }
    return null;
  }

  function parseContextFromHtml(html) {
    if (!html) return null;
    const match = String(html).match(/<script[^>]+id=["']lentille-context["'][^>]*>([\s\S]*?)<\/script>/i);
    if (!match) return null;
    try {
      const parsed = JSON.parse(match[1]);
      return parsed && parsed.data ? parsed : null;
    } catch (e) { return null; }
  }

  function currentUserId(ctx) {
    // Top-level context.user is the logged-in user; data.user is the profile
    // owner and must never be treated as "self".
    const top = ctx && ctx.user;
    if (top && Number.isFinite(Number(top.uid))) return Number(top.uid);
    for (const selector of ['.user-nav .avatar a[href^="/user/"]', '.user-nav a[href^="/user/"]', 'header a[href^="/user/"]']) {
      const links = document.querySelectorAll(selector);
      for (const link of links) {
        const match = (link.getAttribute('href') || '').match(/^\/user\/(\d+)/);
        if (match) return Number(match[1]);
      }
    }
    return null;
  }

  function currentUserName(ctx, uid) {
    const top = ctx && ctx.user;
    if (top && Number(top.uid) === Number(uid) && top.name) return String(top.name);
    const pageUser = ctx && ctx.data && ctx.data.user;
    if (pageUser && Number(pageUser.uid) === Number(uid) && pageUser.name) return String(pageUser.name);
    return 'UID ' + uid;
  }

  function getViewedUid() {
    const match = location.pathname.match(/^\/user\/(\d+)/);
    return match ? Number(match[1]) : null;
  }

  function getContestId() {
    const match = location.pathname.match(/^\/contest\/(\d+)/);
    return match ? Number(match[1]) : null;
  }

  function isScoreboardHash() {
    return /^#scoreboard(?:-\d+)?$/.test(location.hash);
  }

  function getProfilePageType() {
    const match = location.pathname.match(/^\/user\/\d+/);
    if (!match) return '';
    const rest = location.pathname.substring(match[0].length);
    if (rest === '' || rest === '/') return 'profile';
    if (/^\/practice(?:\/|$)/.test(rest)) return 'practice';
    return '';
  }

  // ------------------------------------------------------------------
  //  Storage helpers
  // ------------------------------------------------------------------
  function readPredictions() {
    const obj = readStore(STORE_PRED, {});
    return obj && typeof obj === 'object' ? obj : {};
  }

  function savePrediction(prediction) {
    if (!prediction || !prediction.uid || !prediction.contestId) return;
    const all = readPredictions();
    const uid = String(prediction.uid);
    all[uid] = all[uid] && typeof all[uid] === 'object' ? all[uid] : {};
    all[uid][String(prediction.contestId)] = prediction;
    writeStore(STORE_PRED, all);
  }

  function getPrediction(uid, contestId) {
    const all = readPredictions();
    const entry = all[String(uid)] && all[String(uid)][String(contestId)];
    if (!entry) return null;
    if (entry.predictedAt && Date.now() - entry.predictedAt > PREDICTION_TTL) return null;
    return entry;
  }

  function getPredictionsForUid(uid) {
    const all = readPredictions();
    const map = all[String(uid)];
    if (!map || typeof map !== 'object') return [];
    const result = [];
    for (const key of Object.keys(map)) {
      const entry = map[key];
      if (!entry) continue;
      if (entry.predictedAt && Date.now() - entry.predictedAt > PREDICTION_TTL) continue;
      result.push(entry);
    }
    result.sort((a, b) => Number(a.endTime || 0) - Number(b.endTime || 0));
    return result;
  }

  function trimPredictions(officialIds) {
    const all = readPredictions();
    const now = Date.now();
    let changed = false;
    for (const uid of Object.keys(all)) {
      const map = all[uid];
      if (!map || typeof map !== 'object') { delete all[uid]; changed = true; continue; }
      for (const cid of Object.keys(map)) {
        const entry = map[cid];
        if (!entry || (entry.predictedAt && now - entry.predictedAt > PREDICTION_TTL) || (officialIds && officialIds.has(Number(cid)))) {
          delete map[cid];
          changed = true;
        }
      }
      if (!Object.keys(map).length) { delete all[uid]; changed = true; }
    }
    if (changed) writeStore(STORE_PRED, all);
  }

  function getEloCache(uid) {
    const cache = readStore(STORE_ELO, {});
    const entry = cache[String(uid)];
    if (!entry || !Array.isArray(entry.elo)) return null;
    if (Date.now() - Number(entry.t || 0) > ELO_CACHE_TTL) return null;
    return entry.elo;
  }

  function setEloCache(uid, elo) {
    if (!Array.isArray(elo)) return;
    const cache = readStore(STORE_ELO, {});
    cache[String(uid)] = { t: Date.now(), elo };
    // keep the cache small
    const entries = Object.keys(cache);
    if (entries.length > 12) {
      entries.sort((a, b) => Number(cache[a].t || 0) - Number(cache[b].t || 0));
      for (const key of entries.slice(0, entries.length - 12)) delete cache[key];
    }
    writeStore(STORE_ELO, cache);
  }

  // ------------------------------------------------------------------
  //  Rate-limited request layer (GM_xmlhttpRequest with fetch fallback)
  // ------------------------------------------------------------------
  let requestChain = Promise.resolve();
  let lastRequestAt = 0;

  function getCooldownUntil() {
    try { return Number(localStorage.getItem(STORE_COOLDOWN) || 0) || 0; } catch (e) { return 0; }
  }

  function setCooldown(ms) {
    try { localStorage.setItem(STORE_COOLDOWN, String(Date.now() + ms)); } catch (e) { /* ignore */ }
  }

  function makeError(message, extra) {
    const err = new Error(message);
    if (extra) Object.assign(err, extra);
    return err;
  }

  function isLoginErrorBody(body) {
    return /UserNotLoggedIn|尚未登录|未登录/.test(String(body || ''));
  }

  function rawRequest(url, options) {
    const opts = options || {};
    const responseType = opts.responseType || 'text';
    const headers = Object.assign({ Accept: '*/*' }, opts.headers || {});
    const timeout = Number(opts.timeout) || REQUEST_TIMEOUT;

    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve, reject) => {
        try {
          GM_xmlhttpRequest({
            method: 'GET',
            url,
            headers,
            timeout,
            responseType: responseType === 'arraybuffer' ? 'arraybuffer' : undefined,
            onload: (resp) => resolve({
              status: Number(resp.status) || 0,
              response: resp.response,
              responseText: resp.responseText || '',
              headers: resp.responseHeaders || ''
            }),
            onerror: () => reject(makeError('网络请求失败，请检查网络连接')),
            ontimeout: () => reject(makeError('请求超时'))
          });
        } catch (err) { reject(err); }
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    return fetch(url, { credentials: 'include', headers, signal: controller.signal })
      .then(async (resp) => {
        clearTimeout(timer);
        if (responseType === 'arraybuffer') {
          const buffer = await resp.arrayBuffer();
          return { status: resp.status, response: buffer, responseText: '', headers: '' };
        }
        const text = await resp.text();
        return { status: resp.status, response: text, responseText: text, headers: '' };
      })
      .catch((err) => {
        clearTimeout(timer);
        throw makeError(err && err.name === 'AbortError' ? '请求超时' : '网络请求失败', { cause: err });
      });
  }

  function gmRequest(url, options) {
    const task = requestChain.catch(() => {}).then(async () => {
      const cooldown = getCooldownUntil();
      if (cooldown > Date.now()) {
        throw makeError('洛谷接口冷却中，请 ' + Math.ceil((cooldown - Date.now()) / 60000) + ' 分钟后再试', { cooldown: true, rateLimited: true });
      }
      const wait = Math.max(0, requestInterval - (Date.now() - lastRequestAt));
      if (wait > 0) await sleep(wait);
      const cooldownAgain = getCooldownUntil();
      if (cooldownAgain > Date.now()) {
        throw makeError('洛谷接口冷却中，请稍后再试', { cooldown: true, rateLimited: true });
      }
      lastRequestAt = Date.now();
      const resp = await rawRequest(url, options);
      const status = resp.status;
      if (status === 429 || status === 503 || status === 403) {
        const body = resp.responseText || (typeof resp.response === 'string' ? resp.response : '');
        if (!isLoginErrorBody(body)) {
          const ms = status === 429 ? 30 * 60 * 1000 : status === 503 ? 10 * 60 * 1000 : 2 * 60 * 1000;
          setCooldown(ms);
          throw makeError('洛谷接口返回 HTTP ' + status + '，已暂停请求 ' + Math.round(ms / 60000) + ' 分钟', { status, rateLimited: true });
        }
      }
      if (status < 200 || status >= 300) {
        let detail = '';
        try {
          const parsed = JSON.parse(responseText(resp));
          detail = parsed && (parsed.errorMessage || (parsed.data && parsed.data.errorMessage) || parsed.message) || '';
        } catch (e) { /* not JSON */ }
        throw makeError(detail || ('洛谷接口返回 HTTP ' + status), { status });
      }
      return resp;
    });
    requestChain = task.catch(() => {});
    return task;
  }

  function responseText(resp) {
    if (!resp) return '';
    if (typeof resp.responseText === 'string' && resp.responseText) return resp.responseText;
    if (typeof resp.response === 'string') return resp.response;
    return '';
  }

  async function fetchJson(url, contentOnly) {
    const headers = contentOnly
      ? { 'x-lentille-request': 'content-only', Accept: 'application/json, text/plain, */*' }
      : { Accept: 'application/json, text/plain, */*' };
    const resp = await gmRequest(url, { headers, timeout: REQUEST_TIMEOUT });
    const text = responseText(resp);
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  async function fetchUserContext(uid, fallbackCtx) {
    const fallbackUser = fallbackCtx && fallbackCtx.user ? fallbackCtx.user : null;
    let json = null;
    try {
      json = await fetchJson(API_ORIGIN + '/user/' + encodeURIComponent(uid), true);
    } catch (err) {
      if (err && (err.rateLimited || err.cooldown)) throw err;
    }
    if (json && json.data && Array.isArray(json.data.elo)) {
      if (Number(json.data.user && json.data.user.uid) === Number(uid)) {
        const ctx = Object.assign({}, json, { user: json.user != null ? json.user : fallbackUser });
        setEloCache(uid, json.data.elo);
        return ctx;
      }
    }
    const resp = await gmRequest(API_ORIGIN + '/user/' + encodeURIComponent(uid), {
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
    });
    const htmlCtx = parseContextFromHtml(responseText(resp));
    if (htmlCtx && htmlCtx.data && Array.isArray(htmlCtx.data.elo) &&
        Number(htmlCtx.data.user && htmlCtx.data.user.uid) === Number(uid)) {
      setEloCache(uid, htmlCtx.data.elo);
      return Object.assign({}, htmlCtx, { user: htmlCtx.user != null ? htmlCtx.user : fallbackUser });
    }
    throw makeError('无法读取该用户的等级分数据');
  }

  async function fetchUserElo(uid) {
    const cached = getEloCache(uid);
    if (cached) return cached;
    const ctx = await fetchUserContext(uid, null);
    return ctx.data.elo;
  }

  async function fetchContestContext(contestId, fallbackCtx) {
    const fallbackUser = fallbackCtx && fallbackCtx.user ? fallbackCtx.user : null;
    let json = null;
    try {
      json = await fetchJson(API_ORIGIN + '/contest/' + encodeURIComponent(contestId), true);
    } catch (err) {
      if (err && (err.rateLimited || err.cooldown)) throw err;
    }
    if (json && json.data && json.data.contest && Number(json.data.contest.id) === Number(contestId)) {
      return Object.assign({}, json, { user: json.user != null ? json.user : fallbackUser });
    }
    const resp = await gmRequest(API_ORIGIN + '/contest/' + encodeURIComponent(contestId), {
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' }
    });
    const htmlCtx = parseContextFromHtml(responseText(resp));
    if (htmlCtx && htmlCtx.data && htmlCtx.data.contest && Number(htmlCtx.data.contest.id) === Number(contestId)) {
      return Object.assign({}, htmlCtx, { user: htmlCtx.user != null ? htmlCtx.user : fallbackUser });
    }
    throw makeError('无法读取比赛信息');
  }

  async function fetchContestDetail(contestId) {
    const ctx = await fetchContestContext(contestId, null);
    return ctx.data.contest;
  }

  async function fetchJoinedContests() {
    try {
      const json = await fetchJson(API_ORIGIN + '/api/user/joinedContests?page=1', true);
      return LGP.extractJoinedContests(json);
    } catch (err) {
      if (err && (err.status === 401 || err.status === 403)) return null; // not logged in / endpoint restricted
      throw err;
    }
  }

  async function fetchScoreboardRows(contestId) {
    const helperResp = await gmRequest(API_ORIGIN + '/contest/' + encodeURIComponent(contestId) + '/scoreboard', {
      headers: { 'x-lentille-request': 'content-only', Accept: 'application/json, text/plain, */*' }
    });
    let helper = null;
    try { helper = JSON.parse(responseText(helperResp)); } catch (e) { helper = null; }
    if (!helper || !helper.scoreboardUrl) {
      throw makeError('排行榜尚未生成或当前不可见');
    }
    const boardUrlObj = new URL(helper.scoreboardUrl, API_ORIGIN);
    if (boardUrlObj.protocol !== 'https:' || !/(^|\.)luogu\.com\.cn$/.test(boardUrlObj.hostname)) {
      throw makeError('排行榜地址异常');
    }
    const boardUrl = boardUrlObj.href;
    for (let attempt = 0; attempt < 3; attempt++) {
      const resp = await gmRequest(boardUrl, {
        responseType: 'arraybuffer',
        headers: { Accept: 'application/vnd.luogu.spilopelia.contest-scoreboard, */*' },
        timeout: 30000
      });
      if (Number(resp.status) === 202) {
        if (attempt < 2) { await sleep(5000); continue; }
        throw makeError('排行榜仍在生成，请稍后再试');
      }
      let buffer = resp.response;
      if (!buffer || typeof buffer === 'string') {
        // Some script managers do not expose arraybuffer responses through
        // GM_xmlhttpRequest. Fall back to a same-origin fetch (allowed by the
        // page's CSP connect-src 'self').
        try {
          const res = await fetch(boardUrl, { credentials: 'include', headers: { Accept: 'application/vnd.luogu.spilopelia.contest-scoreboard, */*' } });
          if (res.ok) buffer = await res.arrayBuffer();
        } catch (e) { /* fall through to the explicit error below */ }
      }
      if (!buffer || typeof buffer === 'string') {
        throw makeError('未能读取排行榜二进制数据');
      }
      const parsed = LGP.parseScoreboardBinary(buffer, contestId);
      if (!parsed.rows.length) throw makeError('排行榜为空');
      return parsed.rows;
    }
    throw makeError('排行榜仍在生成，请稍后再试');
  }

  // ------------------------------------------------------------------
  //  Injected styles
  // ------------------------------------------------------------------
  function injectStyles() {
    if (document.getElementById('lgp-fixed-style')) return;
    const style = document.createElement('style');
    style.id = 'lgp-fixed-style';
    style.textContent = [
      '.lgp-card { margin-bottom: 20px; overflow: hidden; }',
      '.lgp-card.l-card { background: var(--lfe-color--bg-1, #fff); }',
      '.lgp-card .lgp-header { display: flex; align-items: center; gap: 10px; padding: 16px 20px 0; flex-wrap: wrap; }',
      '.lgp-card .lgp-header h3 { margin: 0; }',
      '.lgp-card .lgp-caption { color: #8a8a8a; font-size: 12px; }',
      '.lgp-card[data-lgp-theme="dark"] .lgp-caption { color: #9aa3ad; }',
      '.lgp-chart { position: relative; width: auto; height: 320px; margin: 8px 12px 0; padding: 0; box-sizing: border-box; }',
      '.lgp-chart svg { display: block; overflow: visible; }',
      '.lgp-chart .lgp-empty { height: 280px; display: flex; align-items: center; justify-content: center; color: #8a8a8a; font-size: 13px; }',
      '.lgp-tooltip { position: absolute; z-index: 20; pointer-events: none; display: none; max-width: 290px; padding: 10px 12px; border-radius: 6px; background: rgba(38, 38, 38, 0.96); color: #fff; font-size: 12px; line-height: 1.6; box-shadow: 0 4px 16px rgba(0,0,0,0.25); word-break: break-word; }',
      '.lgp-tooltip .lgp-tip-title { font-weight: 700; font-size: 13px; margin-bottom: 2px; }',
      '.lgp-tooltip .lgp-tip-sub { color: #b8b8b8; font-size: 11px; margin-bottom: 4px; }',
      '.lgp-tooltip .lgp-tip-warn { color: #c9c9c9; font-size: 11px; margin-top: 3px; }',
      '.lgp-card .lgp-footer { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; padding: 8px 20px 12px; border-top: 1px solid rgba(128,128,128,0.2); color: #8a8a8a; font-size: 12px; line-height: 1.6; }',
      '.lgp-card[data-lgp-theme="dark"] .lgp-footer { color: #9aa3ad; border-top-color: rgba(255,255,255,0.12); }',
      '.lgp-card .lgp-footer-note { flex: 1 1 260px; min-width: 0; }',
      '.lgp-btn { appearance: none; border: 1px solid rgba(93,173,226,0.55); background: rgba(93,173,226,0.08); color: #3b8fc4; border-radius: 4px; padding: 4px 10px; font-size: 12px; cursor: pointer; line-height: 1.5; }',
      '.lgp-btn:hover { background: rgba(93,173,226,0.18); }',
      '.lgp-btn:disabled { opacity: 0.55; cursor: default; }',
      '.lgp-btn.lgp-btn-plain { border-color: rgba(128,128,128,0.35); background: transparent; color: #777; }',
      '.lgp-contest-body { padding: 12px 20px 14px; font-size: 13px; line-height: 1.8; }',
      '.lgp-contest-loading { color: #8a8a8a; }',
      '.lgp-contest-muted { color: #8a8a8a; }',
      '.lgp-contest-title { font-weight: 700; font-size: 15px; margin-bottom: 4px; color: inherit; }',
      '.lgp-contest-metrics { display: flex; flex-wrap: wrap; gap: 8px 18px; align-items: baseline; }',
      '.lgp-contest-muted { color: #8a8a8a; }',
      '.lgp-contest-delta { font-weight: 800; font-size: 20px; }',
      '.lgp-contest-delta.up { color: #52c41a; }',
      '.lgp-contest-delta.down { color: #e74c3c; }',
      '.lgp-contest-delta.flat { color: #8a8a8a; }',
      '.lgp-contest-warn { margin: 6px 0 0; padding-left: 18px; color: #a07a2c; font-size: 12px; }',
      '.lgp-contest-warn li { margin: 1px 0; }',
      '.lgp-contest-actions { margin-top: 8px; display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }',
      '.lgp-contest-actions a { color: #3b8fc4; text-decoration: none; font-size: 12px; }',
      '.lgp-contest-actions a:hover { text-decoration: underline; }',
      '.lgp-card[data-lgp-theme="dark"] .lgp-contest-warn { color: #d6b36a; }'
    ].join('\n');
    (document.head || document.documentElement).appendChild(style);
  }

  function isDarkTheme(card) {
    try {
      if (document.documentElement.classList.contains('dark')) return true;
      if (document.documentElement.getAttribute('data-theme') === 'dark') return true;
      if (document.body && document.body.classList.contains('dark')) return true;
      const bg = getComputedStyle(card || document.body).backgroundColor;
      const m = String(bg).match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        if (lum < 110) return true;
      }
    } catch (e) { /* ignore */ }
    return false;
  }

  // ------------------------------------------------------------------
  //  Self-contained SVG chart (no external chart library, no external assets)
  // ------------------------------------------------------------------
  function svgNode(tag, attrs, text) {
    const el = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        if (attrs[key] != null) el.setAttribute(key, String(attrs[key]));
      }
    }
    if (text != null) el.textContent = String(text);
    return el;
  }

  function ensureTooltip(container) {
    let tip = container.querySelector('.lgp-tooltip');
    if (!tip) {
      tip = document.createElement('div');
      tip.className = 'lgp-tooltip';
      container.appendChild(tip);
    }
    return tip;
  }

  function tooltipHtml(point) {
    if (!point || point.isPlaceholder) return '';
    const prefix = point.isPredicted ? '[本地预测] ' : '';
    const start = point.contest && point.contest.startTime ? formatDateTime(point.contest.startTime) : '';
    const end = point.contest && point.contest.endTime ? formatDateTime(point.contest.endTime) : '';
    let ratingLine;
    if (point.isFirst || point.prevDiff == null) {
      ratingLine = '等级分：<b>' + escapeHtml(point.rating) + '</b>';
    } else {
      const prev = point.previousRating != null ? point.previousRating : point.rating - (Number(point.prevDiff) || 0);
      const diff = Number(point.prevDiff) || 0;
      const diffColor = diff > 0 ? '#52c41a' : diff < 0 ? '#e74c3c' : '#aaa';
      ratingLine = '等级分：<b>' + escapeHtml(prev) + '</b> <span style="color:' + diffColor + ';font-weight:700;">' + escapeHtml(signed(diff)) + '</span> = <b>' + escapeHtml(point.rating) + '</b>';
    }
    let html = '<div class="lgp-tip-title">' + escapeHtml(point.contest && point.contest.name || '未知比赛') + '</div>';
    if (start || end) html += '<div class="lgp-tip-sub">' + escapeHtml(start) + (start && end ? ' ~ ' : '') + escapeHtml(end) + '</div>';
    html += '<div>' + prefix + ratingLine + '</div>';
    if (point.isPredicted && point.warnings && point.warnings.length) {
      for (const warning of point.warnings) html += '<div class="lgp-tip-warn">ⓘ ' + escapeHtml(warning) + '</div>';
    }
    return html;
  }

  function showTooltip(container, tooltip, point, cx, cy) {
    const html = tooltipHtml(point);
    if (!html) { hideTooltip(tooltip); return; }
    tooltip.innerHTML = html;
    tooltip.style.display = 'block';
    const width = container.clientWidth || 760;
    const tipW = tooltip.offsetWidth || 240;
    const tipH = tooltip.offsetHeight || 80;
    let left = cx - tipW / 2;
    left = Math.max(4, Math.min(left, width - tipW - 4));
    let top = cy - tipH - 12;
    if (top < 4) top = cy + 14;
    tooltip.style.left = Math.round(left) + 'px';
    tooltip.style.top = Math.round(top) + 'px';
  }

  function hideTooltip(tooltip) {
    if (tooltip) tooltip.style.display = 'none';
  }

  function dataForChart(official, predictions) {
    const officialPoints = (Array.isArray(official) ? official : []).map((entry) => {
      const contest = entry.contest || null;
      const rating = Number(entry.rating);
      if (!Number.isFinite(rating)) return null;
      const prevDiff = entry.prevDiff == null ? null : Number(entry.prevDiff);
      return {
        isPredicted: false,
        rating,
        time: Number((contest && contest.endTime) || entry.time || 0),
        contest: contest ? {
          id: Number(contest.id),
          name: String(contest.name || ''),
          startTime: Number(contest.startTime || 0),
          endTime: Number(contest.endTime || entry.time || 0)
        } : { id: 0, name: '未知比赛', startTime: 0, endTime: Number(entry.time || 0) },
        prevDiff,
        previousRating: prevDiff == null ? null : rating - prevDiff,
        warnings: []
      };
    }).filter(Boolean).sort((a, b) => a.time - b.time);

    const officialIds = new Set(officialPoints.map((p) => p.contest && p.contest.id).filter(Boolean));
    const predictedPoints = (Array.isArray(predictions) ? predictions : []).filter((p) => {
      if (!p || !p.ok || p.eligible === false) return false;
      if (!(Number(p.endTime) < nowSec())) return false;
      if (officialIds.has(Number(p.contestId))) return false;
      if (Array.isArray(p.warnings) && p.warnings.some((w) => String(w).includes('赛前等级分不低于本场等级分阈值'))) return false;
      return true;
    }).map((p) => ({
      isPredicted: true,
      rating: Number(p.newRating),
      time: Number(p.endTime),
      contest: {
        id: Number(p.contestId),
        name: String(p.contestName || ''),
        startTime: Number(p.startTime || 0),
        endTime: Number(p.endTime || 0)
      },
      prevDiff: Number(p.delta) || 0,
      previousRating: Number(p.oldRating) || 0,
      warnings: Array.isArray(p.warnings) ? p.warnings : [],
      prediction: p
    })).filter((p) => Number.isFinite(p.rating)).sort((a, b) => a.time - b.time);

    let predictedSeries = [];
    if (predictedPoints.length) {
      if (officialPoints.length) {
        const lastOfficial = officialPoints[officialPoints.length - 1];
        predictedSeries.push({
          ...lastOfficial,
          isPredicted: true,
          isPlaceholder: true,
          warnings: []
        });
      }
      predictedSeries = predictedSeries.concat(predictedPoints);
    }
    if (officialPoints.length) officialPoints[0].isFirst = true;
    return { officialPoints, predictedPoints, predictedSeries };
  }

  function renderChart(container, chartData) {
    if (!container) return;
    container._lgpData = chartData;
    const oldSvg = container.querySelector('svg.lgp-svg');
    if (oldSvg) oldSvg.remove();
    const oldEmpty = container.querySelector('.lgp-empty');
    if (oldEmpty) oldEmpty.remove();
    const tooltip = ensureTooltip(container);
    hideTooltip(tooltip);

    const { officialPoints, predictedSeries } = chartData;
    const allPoints = officialPoints.concat(predictedSeries.filter((p) => !p.isPlaceholder));
    if (!allPoints.length) {
      const empty = document.createElement('div');
      empty.className = 'lgp-empty';
      empty.textContent = '暂无等级分记录';
      container.appendChild(empty);
      return;
    }

    const width = Math.max(320, Math.floor(container.clientWidth || 760));
    const height = 320;
    const margin = { left: 46, right: 18, top: 28, bottom: 30 };
    const plotW = Math.max(40, width - margin.left - margin.right);
    const plotH = Math.max(40, height - margin.top - margin.bottom);

    const times = allPoints.map((p) => p.time).filter((t) => Number.isFinite(t));
    const minTime = Math.min.apply(null, times);
    const maxTime = Math.max.apply(null, times);
    const rawSpan = Math.max(1, maxTime - minTime);
    const pad = times.length > 1 ? rawSpan * 0.035 : 86400 * 15;
    const xMin = minTime - pad;
    const xMax = maxTime + pad;
    const span = Math.max(1, xMax - xMin);
    const maxRating = Math.max.apply(null, allPoints.map((p) => Number(p.rating) || 0).concat([0]));
    const yMax = Math.max(400, Math.ceil(maxRating / 400) * 400);
    const yStep = yMax <= 800 ? 200 : 400;

    const xScale = (t) => margin.left + ((t - xMin) / span) * plotW;
    const yScale = (r) => margin.top + (1 - Math.max(0, Math.min(yMax, r)) / yMax) * plotH;

    const svg = svgNode('svg', {
      class: 'lgp-svg',
      width,
      height,
      viewBox: '0 0 ' + width + ' ' + height,
      role: 'img',
      'aria-label': '洛谷等级分趋势图'
    });
    svg.style.width = '100%';
    svg.style.height = height + 'px';

    const gridColor = 'rgba(128,128,128,0.22)';
    const axisText = '#8a8a8a';

    // Horizontal grid + y labels.
    for (let value = 0; value <= yMax; value += yStep) {
      const y = yScale(value);
      svg.appendChild(svgNode('line', { x1: margin.left, y1: y, x2: margin.left + plotW, y2: y, stroke: gridColor, 'stroke-width': 1 }));
      svg.appendChild(svgNode('text', { x: margin.left - 8, y: y + 4, 'text-anchor': 'end', fill: axisText, 'font-size': 11 }, value));
    }

    // X ticks.
    const tickCount = Math.max(2, Math.min(6, Math.floor(plotW / 96)));
    for (let i = 0; i <= tickCount; i++) {
      const t = xMin + (span * i) / tickCount;
      const x = xScale(t);
      svg.appendChild(svgNode('line', { x1: x, y1: margin.top + plotH, x2: x, y2: margin.top + plotH + 4, stroke: gridColor, 'stroke-width': 1 }));
      svg.appendChild(svgNode('text', { x, y: height - 8, 'text-anchor': 'middle', fill: axisText, 'font-size': 11 }, formatShortDate(t, span)));
    }

    // Legend.
    const legendY = 14;
    let legendX = margin.left;
    if (officialPoints.length) {
      svg.appendChild(svgNode('line', { x1: legendX, y1: legendY, x2: legendX + 18, y2: legendY, stroke: '#5dade2', 'stroke-width': 2.5 }));
      svg.appendChild(svgNode('text', { x: legendX + 24, y: legendY + 4, fill: axisText, 'font-size': 11 }, '历史'));
      legendX += 66;
    }
    if (predictedSeries.length && predictedSeries.some((p) => !p.isPlaceholder)) {
      svg.appendChild(svgNode('line', { x1: legendX, y1: legendY, x2: legendX + 18, y2: legendY, stroke: '#f08007', 'stroke-width': 2.5, 'stroke-dasharray': '6 5' }));
      svg.appendChild(svgNode('text', { x: legendX + 24, y: legendY + 4, fill: axisText, 'font-size': 11 }, '本地预测'));
    }

    function pathFor(points) {
      const pts = points.filter((p) => p && Number.isFinite(p.rating) && Number.isFinite(p.time));
      if (!pts.length) return '';
      return pts.map((p, i) => (i === 0 ? 'M' : 'L') + xScale(p.time).toFixed(2) + ' ' + yScale(p.rating).toFixed(2)).join(' ');
    }

    // Lines.
    if (officialPoints.length > 1) {
      svg.appendChild(svgNode('path', {
        d: pathFor(officialPoints), fill: 'none', stroke: '#5dade2', 'stroke-width': 2.5,
        'stroke-linejoin': 'round', 'stroke-linecap': 'round'
      }));
    }
    if (predictedSeries.length > 1) {
      svg.appendChild(svgNode('path', {
        d: pathFor(predictedSeries), fill: 'none', stroke: '#f08007', 'stroke-width': 2.5,
        'stroke-dasharray': '8 6', 'stroke-linejoin': 'round', 'stroke-linecap': 'round', opacity: 0.9
      }));
    }

    // Points and hover/click handlers.
    function addPoint(point, isPredicted) {
      if (!point || point.isPlaceholder) return;
      const cx = xScale(point.time);
      const cy = yScale(point.rating);
      const color = isPredicted ? '#f08007' : '#5dade2';
      const g = svgNode('g', { style: 'cursor:pointer' });
      g.appendChild(svgNode('circle', {
        cx, cy, r: 8, fill: 'transparent'
      }));
      g.appendChild(svgNode('circle', {
        cx, cy, r: 4, fill: '#fff', stroke: color, 'stroke-width': isPredicted ? 2 : 2.2
      }));
      const title = svgNode('title', null, (point.contest && point.contest.name || '') + ' ' + point.rating + (isPredicted ? '（本地预测）' : ''));
      g.appendChild(title);
      g.addEventListener('mouseenter', () => showTooltip(container, tooltip, point, cx, cy));
      g.addEventListener('mousemove', () => showTooltip(container, tooltip, point, cx, cy));
      g.addEventListener('mouseleave', () => hideTooltip(tooltip));
      g.addEventListener('click', () => {
        const id = point.contest && point.contest.id;
        if (id) window.open(API_ORIGIN + '/contest/' + id, '_blank', 'noopener');
      });
      svg.appendChild(g);
    }
    for (const p of officialPoints) addPoint(p, false);
    for (const p of predictedSeries) addPoint(p, true);

    // Highlight the historical and predicted maxima with a ring.
    const historicalMax = officialPoints.length ? Math.max.apply(null, officialPoints.map((p) => p.rating)) : -Infinity;
    if (Number.isFinite(historicalMax)) {
      for (const p of officialPoints) {
        if (p.rating === historicalMax) {
          svg.appendChild(svgNode('circle', {
            cx: xScale(p.time), cy: yScale(p.rating), r: 7, fill: 'none', stroke: '#e74c3c', 'stroke-width': 1.6, opacity: 0.9, 'pointer-events': 'none'
          }));
        }
      }
    }

    container.appendChild(svg);

    // Re-render once if the container width changes.
    if (typeof ResizeObserver === 'function') {
      if (container._lgpRO) { try { container._lgpRO.disconnect(); } catch (e) {} }
      let lastWidth = container.clientWidth;
      let timer = null;
      const ro = new ResizeObserver(() => {
        const w = container.clientWidth;
        if (Math.abs(w - lastWidth) < 3) return;
        lastWidth = w;
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (container.isConnected && container._lgpData) renderChart(container, container._lgpData);
        }, 120);
      });
      ro.observe(container);
      container._lgpRO = ro;
    }
  }

  // ------------------------------------------------------------------
  //  Profile page
  // ------------------------------------------------------------------
  const profileState = {
    uid: null,
    key: null,
    card: null,
    chart: null,
    context: null,
    nativeHidden: [],
    discoveryRunning: false,
    discoveryTimer: null,
    runId: 0,
    renderedCtxTime: null,
    renderedPredCount: null,
    lastSelf: null,
    fetchingUid: null
  };

  function copyScopeAttrs(from, to) {
    if (!from || !to || !from.attributes) return;
    for (const attr of Array.from(from.attributes)) {
      if (/^data-v-/.test(attr.name)) to.setAttribute(attr.name, '');
    }
  }

  function findNativeRatingCard() {
    // The native card is the one that owns canvas#rating-chart.  Its title is
    // "比赛等级分趋势图" on desktop and "等级分趋势图" on mobile (<=576px).
    const canvas = document.querySelector('canvas#rating-chart');
    if (canvas) {
      const card = canvas.closest('.l-card');
      if (card && card.id !== 'lgp-profile-card' && !(card.dataset && card.dataset.lgpCard === '1')) return card;
    }
    const cards = document.querySelectorAll('.l-card');
    for (const card of cards) {
      if (card.id === 'lgp-profile-card' || card.dataset && card.dataset.lgpCard === '1') continue;
      const heading = card.querySelector('.header h3, .header .lfe-h3, h3.lfe-h3');
      if (heading && /等级分趋势图/.test(heading.textContent || '')) return card;
      if (card.querySelector('#rating-chart')) return card;
    }
    return null;
  }

  function findCardByHeading(text) {
    const re = text instanceof RegExp ? text : new RegExp(String(text));
    const cards = document.querySelectorAll('.l-card');
    for (const card of cards) {
      if (card.id === 'lgp-profile-card' || card.dataset && card.dataset.lgpCard === '1') continue;
      const heading = card.querySelector('.header h3, .header .lfe-h3, h3.lfe-h3');
      if (heading && re.test(String(heading.textContent || ''))) return card;
    }
    return null;
  }

  function hideNativeRatings() {
    const native = findNativeRatingCard();
    if (!native) return null;
    if (!profileState.nativeHidden.includes(native)) {
      native.dataset.lgpPrevDisplay = native.style.display || '';
      native.style.display = 'none';
      profileState.nativeHidden.push(native);
    }
    return native;
  }

  function restoreNativeRatings() {
    for (const el of profileState.nativeHidden) {
      try {
        if (el && el.isConnected) {
          el.style.display = el.dataset.lgpPrevDisplay || '';
          delete el.dataset.lgpPrevDisplay;
        }
      } catch (e) { /* ignore */ }
    }
    profileState.nativeHidden = [];
  }

  function buildProfileCard() {
    let card = document.getElementById('lgp-profile-card');
    if (card) return card;
    card = document.createElement('div');
    card.className = 'l-card lgp-card';
    card.id = 'lgp-profile-card';
    card.dataset.lgpCard = '1';
    card.dataset.lgpTheme = isDarkTheme() ? 'dark' : 'light';

    const header = document.createElement('div');
    header.className = 'header lgp-header';
    const h3 = document.createElement('h3');
    h3.className = 'lfe-h3';
    let narrow = false;
    try { narrow = !!(window.matchMedia && window.matchMedia('(max-width: 576px)').matches); } catch (e) { narrow = false; }
    h3.textContent = narrow ? '等级分趋势图' : '比赛等级分趋势图';
    const caption = document.createElement('span');
    caption.className = 'lfe-caption lgp-caption';
    caption.textContent = '本地近似预测，仅供参考';
    header.appendChild(h3);
    header.appendChild(caption);
    card.appendChild(header);

    const chart = document.createElement('div');
    chart.className = 'lgp-chart';
    card.appendChild(chart);

    const footer = document.createElement('div');
    footer.className = 'lgp-footer';
    card.appendChild(footer);

    return card;
  }

  function insertProfileCard(card, native) {
    const type = getProfilePageType();
    const trend = findCardByHeading(/做题趋势/);
    const practiceTarget = type === 'practice' ? findCardByHeading(/尝试过的题目|已通过的题目/) : null;
    copyScopeAttrs(native || trend || practiceTarget, card);
    if (native && native.parentNode) {
      if (native.nextSibling !== card) native.insertAdjacentElement('afterend', card);
      return;
    }
    if (practiceTarget && practiceTarget.parentNode) {
      practiceTarget.insertAdjacentElement('beforebegin', card);
      return;
    }
    if (trend && trend.parentNode) {
      trend.insertAdjacentElement('afterend', card);
      return;
    }
    const mainCol = document.querySelector('.sidebar-container:not(.contest-show) > .main') ||
      document.querySelector('.user-main') || document.querySelector('main') || document.body;
    mainCol.prepend(card);
  }

  function profileFooterHtml(state) {
    const preds = state.predictions || [];
    const isSelf = state.isSelf;
    let note;
    if (profileState.discoveryRunning) {
      note = '正在检查未结算比赛（请求会限速，请稍候）…';
    } else if (preds.length) {
      note = '虚线为本地近似预测（中低排名误差可能较大），不代表最终等级分变动；历史数据来自当前页面的官方等级分记录，预测在浏览器本地计算。';
    } else if (isSelf) {
      note = '暂无未结算比赛的本地预测。打开已结束但尚未结算的 rated 比赛排行榜页会自动生成（仅本人、近似值）；也可点击右侧按钮检查。';
    } else {
      note = '仅展示官方历史等级分。本地预测只对当前登录用户本人生效。';
    }
    const button = isSelf
      ? '<button type="button" class="lgp-btn" data-lgp-action="discover"' + (profileState.discoveryRunning ? ' disabled' : '') + '>检查未结算比赛</button>'
      : '';
    return '<span class="lgp-footer-note">' + escapeHtml(note) + '</span>' + button;
  }

  function renderProfile() {
    const card = profileState.card;
    if (!card) return;
    const chart = card.querySelector('.lgp-chart');
    const footer = card.querySelector('.lgp-footer');
    const official = (profileState.context && profileState.context.data && Array.isArray(profileState.context.data.elo))
      ? profileState.context.data.elo : [];
    const predictions = profileState.predictions || [];
    const chartData = dataForChart(official, predictions);
    if (chart) renderChart(chart, chartData);
    if (footer) {
      footer.innerHTML = profileFooterHtml(Object.assign({}, profileState, { predictions }));
      const btn = footer.querySelector('[data-lgp-action="discover"]');
      if (btn) {
        btn.addEventListener('click', () => {
          if (profileState.discoveryRunning) return;
          runDiscovery(profileState.context, profileState.uid, true);
        });
      }
    }
  }

  function refreshProfilePredictions() {
    const uid = profileState.uid;
    const ctx = profileState.context;
    if (!uid || !ctx) return;
    const official = (ctx.data && Array.isArray(ctx.data.elo)) ? ctx.data.elo : [];
    const officialIds = new Set(official.map((e) => e.contest && e.contest.id).filter(Boolean).map(Number));
    trimPredictions(officialIds);
    profileState.predictions = getPredictionsForUid(uid);
    profileState.isSelf = currentUserId(ctx) === Number(uid);
    profileState.renderedCtxTime = Number(ctx.time || 0);
    profileState.renderedPredCount = profileState.predictions.length;
    profileState.lastSelf = profileState.isSelf;
    renderProfile();
  }

  async function runDiscovery(ctx, uid, force) {
    if (profileState.discoveryRunning) return;
    if (!ctx || !uid) return;
    const selfUid = currentUserId(ctx);
    if (selfUid !== Number(uid)) return;
    if (!force) {
      const cache = readStore(STORE_DISCOVERY, {});
      const last = Number(cache[String(uid)] || 0);
      if (last && Date.now() - last < DISCOVERY_TTL) return;
      if (getCooldownUntil() > Date.now()) return;
    }
    profileState.discoveryRunning = true;
    profileState.runId += 1;
    const runId = profileState.runId;
    renderProfile();
    try {
      const joined = await fetchJoinedContests();
      if (!joined || !joined.length) return;
      const official = (ctx.data && Array.isArray(ctx.data.elo)) ? ctx.data.elo : [];
      const officialIds = new Set(official.map((e) => e.contest && e.contest.id).filter(Boolean).map(Number));
      const now = nowSec();
      const candidates = joined.filter((c) => c && Number(c.endTime) > 0 && Number(c.endTime) < now && !officialIds.has(Number(c.id)))
        .sort((a, b) => Number(b.endTime) - Number(a.endTime));
      // Compute at most three most-recent unsettled contests in chronological
      // order so an earlier prediction can be chained into a later one.
      const chosen = candidates.slice(0, 3).sort((a, b) => Number(a.endTime) - Number(b.endTime));
      let computed = 0;
      for (const candidate of chosen) {
        if (computed >= 3) break;
        if (profileState.runId !== runId) return;
        let detail = candidate;
        if (!(Number(detail.eloThreshold) > 0) || detail.eloDone == null) {
          try { detail = Object.assign({}, candidate, await fetchContestDetail(candidate.id)); }
          catch (err) { if (err && (err.rateLimited || err.cooldown)) throw err; continue; }
        }
        if (!(Number(detail.eloThreshold) > 0) || detail.eloDone) continue;
        if (!(Number(detail.endTime) < nowSec())) continue;
        const existing = getPrediction(uid, detail.id);
        // Only newly computed predictions count toward the per-run budget; an
        // already cached earlier contest must not cause the newest one to be
        // skipped forever.  If an earlier prediction was recomputed this run,
        // allow a later cached one to be refreshed so the chain stays current.
        if (existing && !force && computed === 0) continue;
        try {
          const rows = await fetchScoreboardRows(detail.id);
          const priorPredictions = getPredictionsForUid(uid).filter((p) => p && p.ok && p.eligible !== false &&
            !officialIds.has(Number(p.contestId)) && Number(p.endTime) <= Number(detail.startTime));
          const pred = LGP.predictContest({ contest: detail, elo: official, scoreboardRows: rows, selfUid: uid, now: nowSec(), predictedPrior: priorPredictions });
          if (pred && pred.ok) {
            savePrediction(pred);
            computed++;
          } else if (pred && pred.eligible === false) {
            savePrediction(pred);
          }
        } catch (err) {
          if (err && (err.rateLimited || err.cooldown)) throw err;
          console.warn('[LGP] 预测比赛 ' + candidate.id + ' 失败：', err);
        }
      }
    } catch (err) {
      console.warn('[LGP] 检查未结算比赛失败：', err);
    } finally {
      const cache = readStore(STORE_DISCOVERY, {});
      cache[String(uid)] = Date.now();
      writeStore(STORE_DISCOVERY, cache);
      profileState.discoveryRunning = false;
      if (profileState.uid === Number(uid)) {
        refreshProfilePredictions();
      }
    }
  }

  function cleanupProfile() {
    profileState.runId += 1;
    const card = document.getElementById('lgp-profile-card');
    if (card) card.remove();
    restoreNativeRatings();
    profileState.uid = null;
    profileState.key = null;
    profileState.card = null;
    profileState.chart = null;
    profileState.context = null;
    profileState.predictions = [];
    profileState.discoveryRunning = false;
    profileState.renderedCtxTime = null;
    profileState.renderedPredCount = null;
    profileState.lastSelf = null;
    profileState.fetchingUid = null;
  }

  function renderProfileLoadError(uid, error) {
    const native = hideNativeRatings();
    const card = buildProfileCard();
    profileState.uid = uid;
    profileState.card = card;
    profileState.context = null;
    profileState.predictions = [];
    insertProfileCard(card, native);
    const chart = card.querySelector('.lgp-chart');
    if (chart) chart.innerHTML = '<div class="lgp-empty">读取等级分数据失败：' + escapeHtml(error && error.message || String(error)) + '</div>';
    const footer = card.querySelector('.lgp-footer');
    if (footer) footer.innerHTML = '<span class="lgp-footer-note">无法读取该用户的等级分数据，请刷新页面重试。</span>';
  }

  function handleProfile(ctx) {
    const uid = getViewedUid();
    if (!uid) { cleanupProfile(); return; }
    const type = getProfilePageType();
    if (type !== 'profile' && type !== 'practice') { cleanupProfile(); return; }
    if (!ctx || !ctx.data || !Array.isArray(ctx.data.elo)) {
      scheduleRoute(500);
      return;
    }
    if (profileState.uid !== uid) {
      cleanupProfile();
      profileState.uid = uid;
      profileState.key = location.pathname;
    }
    // #lentille-context is not rewritten by the SPA on client-side navigation.
    // Validate that it belongs to the user in the URL and refetch if stale.
    if (Number(ctx.data.user && ctx.data.user.uid) !== uid) {
      if (profileState.fetchingUid === uid) return;
      profileState.fetchingUid = uid;
      fetchUserContext(uid, ctx).then((fresh) => {
        if (profileState.fetchingUid !== uid) return;
        profileState.fetchingUid = null;
        if (getViewedUid() !== uid) return;
        handleProfile(fresh);
      }).catch((err) => {
        if (profileState.fetchingUid !== uid) return;
        profileState.fetchingUid = null;
        console.warn('[LGP] 读取用户主页上下文失败：', err);
        if (getViewedUid() === uid) renderProfileLoadError(uid, err);
      });
      return;
    }
    profileState.context = ctx;
    profileState.isSelf = currentUserId(ctx) === uid;
    const ctxTime = Number(ctx.time || 0);
    const currentPredictions = getPredictionsForUid(uid);
    const existingCard = document.getElementById('lgp-profile-card');
    if (existingCard && existingCard.isConnected &&
        profileState.renderedCtxTime === ctxTime &&
        profileState.renderedPredCount === currentPredictions.length &&
        profileState.lastSelf === profileState.isSelf) {
      const lateNative = findNativeRatingCard();
      if (lateNative && !profileState.nativeHidden.includes(lateNative)) {
        hideNativeRatings();
        insertProfileCard(existingCard, lateNative);
      }
      return;
    }

    // Wait briefly for the native card to render so we can replace it in place.
    const native = hideNativeRatings();
    const card = buildProfileCard();
    profileState.card = card;
    insertProfileCard(card, native);
    profileState.chart = card.querySelector('.lgp-chart');
    refreshProfilePredictions();

    if (profileState.isSelf) {
      const cache = readStore(STORE_DISCOVERY, {});
      const last = Number(cache[String(uid)] || 0);
      if (Date.now() - last >= DISCOVERY_TTL && getCooldownUntil() <= Date.now()) {
        clearTimeout(profileState.discoveryTimer);
        profileState.discoveryTimer = setTimeout(() => {
          if (profileState.uid === uid && profileState.isSelf) runDiscovery(profileState.context, uid, false);
        }, 450);
      }
    }
  }

  // ------------------------------------------------------------------
  //  Contest page
  // ------------------------------------------------------------------
  const contestState = {
    contestId: null,
    selfUid: null,
    key: null,
    panel: null,
    result: null,
    error: null,
    loading: false,
    runId: 0,
    currentContest: null,
    currentSelfUid: null,
    context: null,
    lastRenderedSig: null,
    fetchingCid: null
  };

  function findContestAnchor() {
    // Prefer a sibling card after the scoreboard card.  In the current Luogu
    // DOM the scoreboard is div.l-card.table-wrap; inserting inside it would
    // disturb Vue/LList-owned children.
    const scoreboardCard = document.querySelector('.l-card.table-wrap') ||
      (document.querySelector('.table-wrap') && document.querySelector('.table-wrap').closest('.l-card')) ||
      (document.querySelector('.row-wrap') && document.querySelector('.row-wrap').closest('.l-card'));
    if (scoreboardCard && scoreboardCard.parentNode && !(scoreboardCard.dataset && scoreboardCard.dataset.lgpCard === '1')) {
      return { type: 'after', el: scoreboardCard };
    }
    const rowWrap = document.querySelector('.row-wrap');
    if (rowWrap && rowWrap.parentNode) return { type: 'before', el: rowWrap };
    const main = document.querySelector('.columba-content-wrap.main-content') || document.querySelector('main');
    if (main) return { type: 'afterbegin', el: main };
    return null;
  }

  function buildContestPanel() {
    let panel = document.getElementById('lgp-contest-panel');
    if (panel) return panel;
    // A freshly created panel must be rendered even if the state signature
    // matches the previously removed panel.
    contestState.lastRenderedSig = null;
    panel = document.createElement('div');
    panel.id = 'lgp-contest-panel';
    panel.className = 'l-card lgp-card lgp-contest-card';
    panel.dataset.lgpCard = '1';
    panel.dataset.lgpTheme = isDarkTheme() ? 'dark' : 'light';
    const header = document.createElement('div');
    header.className = 'header lgp-header';
    const h3 = document.createElement('h3');
    h3.className = 'lfe-h3';
    h3.textContent = '等级分预测（本地计算）';
    const caption = document.createElement('span');
    caption.className = 'lfe-caption lgp-caption';
    caption.textContent = '仅预测当前登录用户 · 仅供参考';
    header.appendChild(h3);
    header.appendChild(caption);
    panel.appendChild(header);
    const body = document.createElement('div');
    body.className = 'lgp-contest-body';
    panel.appendChild(body);
    const footer = document.createElement('div');
    footer.className = 'lgp-footer';
    footer.innerHTML = '<span class="lgp-footer-note">本地近似预测（中低排名误差可能较大），不是官方结果，预测在浏览器本地计算。</span>';
    panel.appendChild(footer);
    return panel;
  }

  function insertContestPanel(panel) {
    const anchor = findContestAnchor();
    if (!anchor) return false;
    if (anchor.type === 'after') {
      copyScopeAttrs(anchor.el, panel);
      if (anchor.el.nextSibling !== panel) anchor.el.insertAdjacentElement('afterend', panel);
    } else if (anchor.type === 'before') {
      if (panel.parentNode !== anchor.el.parentNode || panel.nextSibling !== anchor.el) {
        anchor.el.parentNode.insertBefore(panel, anchor.el);
      }
    } else {
      copyScopeAttrs(anchor.el, panel);
      if (panel.parentNode !== anchor.el) anchor.el.insertBefore(panel, anchor.el.firstChild);
    }
    return true;
  }

  function contestBodyHtml(state) {
    if (!state.selfUid) {
      return '<div class="lgp-contest-muted">登录洛谷后，可在本页本地预测你的等级分变动。预测不会上传数据，全部在浏览器本地计算。</div>';
    }
    if (state.loading) {
      return '<div class="lgp-contest-loading">正在读取排行榜并本地计算…（请求会限速，可能需要几秒）</div>';
    }
    if (state.error) {
      const msg = escapeHtml(state.error.message || String(state.error));
      return '<div class="lgp-contest-muted">' + msg + '</div><div class="lgp-contest-actions"><button type="button" class="lgp-btn" data-lgp-action="retry-contest">重试</button></div>';
    }
    const result = state.result;
    if (!result) return '<div class="lgp-contest-muted">暂无预测结果。</div>';
    if (result.ok === false) {
      return '<div class="lgp-contest-muted">' + escapeHtml(result.message || '暂时无法预测') + '</div>';
    }
    const name = currentUserName(state.context || {}, state.selfUid);
    if (result.eligible === false) {
      const ineligibleWarnings = Array.isArray(result.warnings) ? result.warnings : [];
      let ineligibleHtml = '<div class="lgp-contest-title">' + escapeHtml(name) + '</div>' +
        '<div class="lgp-contest-muted">赛前等级分 <b>' + escapeHtml(result.oldRating) + '</b> 不低于本场等级分阈值 <b>' + escapeHtml(result.threshold) + '</b>，本场不参与等级分评定。</div>';
      if (ineligibleWarnings.length) {
        ineligibleHtml += '<ul class="lgp-contest-warn">' + ineligibleWarnings.map((w) => '<li>' + escapeHtml(w) + '</li>').join('') + '</ul>';
      }
      return ineligibleHtml;
    }
    const delta = Number(result.delta) || 0;
    const cls = delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat';
    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
    let html = '<div class="lgp-contest-title">' + escapeHtml(name) + ' 的本场预测</div>';
    html += '<div class="lgp-contest-metrics">';
    html += '<span>赛前 <b>' + escapeHtml(result.oldRating) + '</b> → 预测 <b>' + escapeHtml(result.newRating) + '</b></span>';
    html += '<span class="lgp-contest-delta ' + cls + '">' + escapeHtml(signed(delta)) + '</span>';
    html += '<span class="lgp-contest-muted">排名 #' + escapeHtml(result.rank) + '（并列 ' + escapeHtml(result.tieGroupSize) + ' 人 / 榜单 ' + escapeHtml(result.totalRows) + ' 人）</span>';
    html += '</div>';
    if (result.registeredCount && Number(result.registeredCount) > Number(result.totalRows)) {
      html += '<div class="lgp-contest-muted" style="font-size:12px;margin-top:2px;">比赛页报名 ' + escapeHtml(result.registeredCount) + ' 人；未提交者不进入榜单，也不参与等级分评定。榜单人数为未受处罚的 ' + escapeHtml(result.totalRows) + ' 人。</div>';
    }
    if (warnings.length) {
      html += '<ul class="lgp-contest-warn">' + warnings.map((w) => '<li>' + escapeHtml(w) + '</li>').join('') + '</ul>';
    }
    html += '<div class="lgp-contest-actions"><button type="button" class="lgp-btn lgp-btn-plain" data-lgp-action="recompute">重新计算</button><a href="' + API_ORIGIN + '/user/' + encodeURIComponent(state.selfUid) + '">查看我的等级分趋势图</a></div>';
    return html;
  }

  function currentContestSignature() {
    return [
      contestState.contestId,
      contestState.selfUid,
      contestState.key,
      contestState.loading ? '1' : '0',
      contestState.error ? (contestState.error.message || String(contestState.error)) : '',
      contestState.result ? (contestState.result.predictedAt + ':' + contestState.result.ok + ':' + (contestState.result.delta == null ? '' : contestState.result.delta)) : ''
    ].join('|');
  }

  function renderContestPanel() {
    const panel = contestState.panel;
    if (!panel) return;
    const body = panel.querySelector('.lgp-contest-body');
    if (!body) return;
    body.innerHTML = contestBodyHtml(contestState);
    contestState.lastRenderedSig = currentContestSignature();
    const retry = body.querySelector('[data-lgp-action="retry-contest"]');
    if (retry) retry.addEventListener('click', () => {
      contestState.error = null;
      runContestPrediction(contestState.currentContest, contestState.currentSelfUid, true);
    });
    const recompute = body.querySelector('[data-lgp-action="recompute"]');
    if (recompute) recompute.addEventListener('click', () => {
      contestState.result = null;
      runContestPrediction(contestState.currentContest, contestState.currentSelfUid, true);
    });
  }

  function cleanupContestPanelOnly() {
    const panel = document.getElementById('lgp-contest-panel');
    if (panel) panel.remove();
    contestState.panel = null;
    contestState.lastRenderedSig = null;
  }

  function cleanupContest() {
    contestState.runId += 1;
    cleanupContestPanelOnly();
    contestState.contestId = null;
    contestState.selfUid = null;
    contestState.key = null;
    contestState.result = null;
    contestState.error = null;
    contestState.loading = false;
    contestState.currentContest = null;
    contestState.currentSelfUid = null;
    contestState.lastRenderedSig = null;
    contestState.fetchingCid = null;
  }

  async function runContestPrediction(contest, selfUid, force) {
    if (!contest) return;
    const cid = Number(contest.id);
    if (!(Number(contest.eloThreshold) > 0) || contest.eloDone || !(Number(contest.endTime) < nowSec())) return;
    if (!selfUid) {
      contestState.loading = false;
      contestState.error = null;
      contestState.result = null;
      contestState.selfUid = null;
      contestState.currentContest = contest;
      contestState.currentSelfUid = null;
      renderContestPanel();
      return;
    }
    const key = cid + ':' + selfUid;
    if (!force && contestState.key === key && (contestState.loading || contestState.result || contestState.error)) {
      renderContestPanel();
      return;
    }
    if (!force) {
      const cached = getPrediction(selfUid, cid);
      if (cached && cached.predictedAt && Date.now() - cached.predictedAt < 12 * 3600 * 1000) {
        contestState.key = key;
        contestState.contestId = cid;
        contestState.selfUid = selfUid;
        contestState.result = cached;
        contestState.error = null;
        contestState.loading = false;
        contestState.currentContest = contest;
        contestState.currentSelfUid = selfUid;
        renderContestPanel();
        return;
      }
    }
    const runId = ++contestState.runId;
    contestState.key = key;
    contestState.contestId = cid;
    contestState.selfUid = selfUid;
    contestState.currentContest = contest;
    contestState.currentSelfUid = selfUid;
    contestState.loading = true;
    contestState.error = null;
    contestState.result = null;
    renderContestPanel();

    try {
      const elo = await fetchUserElo(selfUid);
      if (contestState.runId !== runId) return;
      const officialIds = new Set(elo.map((e) => e.contest && e.contest.id).filter(Boolean).map(Number));
      const cachedForUid = getPredictionsForUid(selfUid);
      const priorPredictions = cachedForUid.filter((p) => p && p.ok && p.eligible !== false &&
        !officialIds.has(Number(p.contestId)) && Number(p.endTime) <= Number(contest.startTime));

      // If the user is above the threshold, no scoreboard is needed.
      const history = LGP.prepareHistory(elo, contest.startTime, contest.id, contest, priorPredictions);
      if (history.oldRating >= Number(contest.eloThreshold)) {
        const pred = LGP.predictContest({ contest, elo, scoreboardRows: [], selfUid, now: nowSec(), predictedPrior: priorPredictions });
        if (contestState.runId !== runId) return;
        if (pred && pred.ok) { savePrediction(pred); contestState.result = pred; }
        else contestState.error = new Error(pred && pred.message || '无法预测');
        return;
      }

      const rows = await fetchScoreboardRows(cid);
      if (contestState.runId !== runId) return;
      const pred = LGP.predictContest({ contest, elo, scoreboardRows: rows, selfUid, now: nowSec(), predictedPrior: priorPredictions });
      if (contestState.runId !== runId) return;
      if (pred && pred.ok) {
        savePrediction(pred);
        contestState.result = pred;
      } else {
        // Do not cache a failure; keep the message for this view.
        contestState.result = pred || { ok: false, message: '无法计算预测' };
      }
    } catch (err) {
      if (contestState.runId !== runId) return;
      console.warn('[LGP] 比赛预测失败：', err);
      contestState.error = err;
    } finally {
      if (contestState.runId === runId) {
        contestState.loading = false;
        renderContestPanel();
      }
    }
  }

  function handleContest(ctx) {
    const cid = getContestId();
    if (!cid) { cleanupContest(); return; }
    if (!isScoreboardHash()) {
      cleanupContestPanelOnly();
      return;
    }
    if (!ctx || !ctx.data || !ctx.data.contest) {
      scheduleRoute(500);
      return;
    }
    if (contestState.contestId !== cid && contestState.contestId !== null) {
      cleanupContest();
      contestState.contestId = cid;
    }
    // The SPA does not rewrite #lentille-context on client-side navigation.
    // Refetch the context when it belongs to a different contest/template.
    if (Number(ctx.data.contest.id) !== cid || (ctx.template && ctx.template !== 'contest.show')) {
      if (contestState.fetchingCid === cid) return;
      contestState.fetchingCid = cid;
      fetchContestContext(cid, ctx).then((fresh) => {
        if (contestState.fetchingCid !== cid) return;
        contestState.fetchingCid = null;
        if (getContestId() !== cid) return;
        handleContest(fresh);
      }).catch((err) => {
        if (contestState.fetchingCid !== cid) return;
        contestState.fetchingCid = null;
        console.warn('[LGP] 读取比赛上下文失败：', err);
      });
      return;
    }
    const contest = ctx.data.contest;
    if (ctx.data.canViewScoreboard === false) {
      cleanupContestPanelOnly();
      return;
    }
    if (!(Number(contest.eloThreshold) > 0) || contest.eloDone || !(Number(contest.endTime) < nowSec())) {
      cleanupContestPanelOnly();
      return;
    }
    const selfUid = currentUserId(ctx);
    contestState.context = ctx;
    contestState.currentContest = contest;
    contestState.currentSelfUid = selfUid;

    const panel = buildContestPanel();
    contestState.panel = panel;
    const inserted = insertContestPanel(panel);
    if (!inserted) { scheduleRoute(350); }
    // If the contest or user changed, reset previous result and recompute.
    const key = cid + ':' + (selfUid || 'anon');
    if (contestState.key !== key) {
      contestState.key = key;
      contestState.contestId = cid;
      contestState.selfUid = selfUid;
      contestState.result = null;
      contestState.error = null;
      contestState.loading = false;
      contestState.lastRenderedSig = null;
    }
    if (!selfUid) {
      contestState.loading = false;
      contestState.error = null;
      contestState.result = null;
      if (contestState.lastRenderedSig !== currentContestSignature()) renderContestPanel();
      return;
    }
    if (contestState.loading || contestState.result || contestState.error) {
      if (!panel.isConnected) insertContestPanel(panel);
      if (contestState.lastRenderedSig !== currentContestSignature()) renderContestPanel();
    } else {
      runContestPrediction(contest, selfUid, false);
    }
  }

  // ------------------------------------------------------------------
  //  Router / observers
  // ------------------------------------------------------------------
  let routeTimer = null;
  let routeRunning = false;

  function routeKey() {
    return location.pathname + '|' + location.hash + '|' + location.search;
  }

  function scheduleRoute(delay) {
    clearTimeout(routeTimer);
    routeTimer = setTimeout(runRoute, Number(delay) || 250);
  }

  function runRoute() {
    if (routeRunning) { scheduleRoute(300); return; }
    routeRunning = true;
    try {
      const path = location.pathname;
      if (/^\/user\/\d+/.test(path)) {
        cleanupContest();
        const ctx = parseContext();
        if (ctx) handleProfile(ctx);
        else scheduleRoute(450);
      } else if (/^\/contest\/\d+/.test(path)) {
        cleanupProfile();
        const ctx = parseContext();
        if (ctx) handleContest(ctx);
        else scheduleRoute(450);
      } else {
        cleanupProfile();
        cleanupContest();
      }
    } catch (err) {
      console.error('[LGP] 路由处理失败：', err);
    } finally {
      routeRunning = false;
    }
  }

  function watch() {
    const push = history.pushState;
    const replace = history.replaceState;
    history.pushState = function () {
      const result = push.apply(this, arguments);
      scheduleRoute(250);
      return result;
    };
    history.replaceState = function () {
      const result = replace.apply(this, arguments);
      scheduleRoute(250);
      return result;
    };
    window.addEventListener('popstate', () => scheduleRoute(250), { passive: true });
    window.addEventListener('hashchange', () => scheduleRoute(150), { passive: true });

    if (typeof MutationObserver === 'function') {
      let timer = null;
      const observer = new MutationObserver(() => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          // Re-insert the panel/card if the SPA re-rendered them away.
          if (/^\/contest\/\d+/.test(location.pathname) && isScoreboardHash()) {
            if (!document.getElementById('lgp-contest-panel') && contestState.currentContest && contestState.selfUid) {
              const panel = buildContestPanel();
              contestState.panel = panel;
              insertContestPanel(panel);
              renderContestPanel();
            }
          } else if (/^\/user\/\d+/.test(location.pathname)) {
            if (profileState.uid && !document.getElementById('lgp-profile-card') && profileState.context) {
              handleProfile(profileState.context);
            } else if (profileState.uid) {
              const native = findNativeRatingCard();
              if (native && !profileState.nativeHidden.includes(native)) {
                hideNativeRatings();
                const card = document.getElementById('lgp-profile-card');
                if (card) insertProfileCard(card, native);
              }
            }
          }
          scheduleRoute(300);
        }, 280);
      });
      const target = document.querySelector('#app') || document.body;
      if (target) observer.observe(target, { childList: true, subtree: true });
    }
  }

  function init() {
    injectStyles();
    watch();
    runRoute();
  }

  if (document.readyState === 'complete') init();
  else window.addEventListener('load', init, { once: true });
})();

})();
