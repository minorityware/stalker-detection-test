// 照合ロジック（ブラウザとNodeテストで共用）
// 特徴は服装・体格・シルエット等の非顔特徴のみ。顔認識テンプレートは作らない。
// feature形式（v2）: { hair:[...], upper:[...], lower:[...], shoes:[...],
//                     accessory:[...], silhouette:[...], pattern:[...] }
// 旧形式（数値配列）も受け付ける：前半=上半身、後半=下半身、末尾=体格比。
(function (root) {
  const VERSION = 'TEST 2026-1213m'; // index.htmlのbuildIdと必ず一致させる（テストで照合）
  const DEFAULT_WEIGHTS = {
    hair: 0.15, upper: 0.30, lower: 0.25, shoes: 0.10,
    accessory: 0.10, silhouette: 0.07, pattern: 0.03,
  };

  function cosine(a, b) {
    let dot = 0, na = 0, nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    if (!na || !nb) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  }

  // スカラー列（シルエット比・模様度など）の近さ：差の平均を0..1に変換
  function scalarSim(a, b) {
    const n = Math.min(a.length, b.length);
    if (!n) return 0;
    let d = 0;
    for (let i = 0; i < n; i++) d += Math.min(1, Math.abs(a[i] - b[i]));
    return 1 - d / n;
  }

  function normalizeFeature(f) {
    if (!f) return {};
    if (!Array.isArray(f)) return f;
    // 旧形式: [upper hist(64), lower hist(64), 体格比]
    if (f.length >= 129) return { upper: f.slice(0, 64), lower: f.slice(64, 128), silhouette: [f[128]] };
    return { upper: f };
  }

  // 部位ごとの重み付き類似度。片方に無い部位は除いて重みを正規化する。
  function similarity(fa, fb, weights) {
    const a = normalizeFeature(fa), b = normalizeFeature(fb);
    const w = weights || DEFAULT_WEIGHTS;
    let sum = 0, wsum = 0;
    for (const part of Object.keys(w)) {
      if (!a[part] || !b[part] || !a[part].length || !b[part].length) continue;
      const s = (part === 'silhouette' || part === 'pattern')
        ? scalarSim(a[part], b[part]) : cosine(a[part], b[part]);
      sum += w[part] * s; wsum += w[part];
    }
    return wsum ? sum / wsum : 0;
  }

  function haversineM(p, q) {
    if (!p || !q || p.lat == null || q.lat == null) return null;
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (q.lat - p.lat) * rad, dLon = (q.lon - p.lon) * rad;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(p.lat * rad) * Math.cos(q.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }

  function pairKey(idA, idB) { return [String(idA), String(idB)].sort().join('|'); }

  // 出現記録 sightings: [{id, time, place:{lat,lon,label}, feature, personId?}]
  // personId（ユーザーが「同じ人」と確定した人物）が同じものは必ず同じクラスタ。
  // personIdが異なるもの同士、rejectedPairs（「違う人」と確定した組）は決して合流しない。
  function clusterSightings(sightings, params) {
    const simThreshold = params.similarityThreshold;
    const placeRadiusM = params.placeRadiusM;
    const rejected = new Set((params.rejectedPairs || []).map(p => pairKey(p[0], p[1])));
    const clusters = [];
    for (const s of sightings) {
      let best = null, bestSim = -1;
      for (const c of clusters) {
        if (s.personId && c.personId && s.personId !== c.personId) continue;
        if (c.members.some(m => rejected.has(pairKey(s.id, m.id)))) continue;
        if (s.personId && s.personId === c.personId) { best = c; bestSim = 2; break; }
        for (const m of c.members) {
          const sim = similarity(s.feature, m.feature, params.weights);
          if (sim > bestSim) { bestSim = sim; best = c; }
        }
      }
      if (best && bestSim >= simThreshold) {
        best.members.push(s);
        if (s.personId && !best.personId) best.personId = s.personId;
      } else {
        clusters.push({ id: 'c' + (clusters.length + 1), personId: s.personId || null, members: [s], excluded: false });
      }
    }
    for (const c of clusters) {
      const places = [];
      for (const m of c.members) {
        const mp = m.place || {};
        // 場所不明（位置情報OFF・名前なし）は「別の場所」の証拠にならないため
        // 何回あっても1か所分として数える（位置情報を取らない既定でも誤警報しない）
        const unknown = !mp.label && mp.lat == null;
        const known = places.some(p => {
          const pUnknown = !p.label && p.lat == null;
          if (unknown || pUnknown) return unknown && pUnknown;
          if (p.label && mp.label) return p.label === mp.label;
          const d = haversineM(p, mp);
          return d != null && d <= placeRadiusM;
        });
        if (!known) places.push(mp);
      }
      c.distinctPlaces = places.length;
      c.sightingCount = c.members.length;
      c.isAlert = !c.excluded && c.distinctPlaces >= params.alertPlaceCount;
    }
    return clusters;
  }

  // 新しい出現1件について、過去クラスタの中から候補を上位N件だけ返す。
  // 近くないものは返さない。同じpersonId確定済み・「違う人」確定済み・除外中は候補にしない。
  function findCandidates(sighting, clusters, params) {
    const threshold = params.candidateThreshold != null ? params.candidateThreshold : params.similarityThreshold;
    const max = params.candidateMax || 3;
    const rejected = new Set((params.rejectedPairs || []).map(p => pairKey(p[0], p[1])));
    const out = [];
    for (const c of clusters) {
      if (c.excluded) continue;
      if (sighting.personId && c.personId === sighting.personId) continue;
      if (sighting.personId && c.personId && sighting.personId !== c.personId) continue;
      if (c.members.some(m => m.id === sighting.id)) continue;
      if (c.members.some(m => rejected.has(pairKey(sighting.id, m.id)))) continue;
      let bestSim = -1, bestMember = null;
      for (const m of c.members) {
        const sim = similarity(sighting.feature, m.feature, params.weights);
        if (sim > bestSim) { bestSim = sim; bestMember = m; }
      }
      if (bestSim >= threshold) out.push({ cluster: c, member: bestMember, similarity: bestSim });
    }
    out.sort((x, y) => y.similarity - x.similarity);
    return out.slice(0, max);
  }

  // 部位ごとの近さ（候補確認画面で「どこが似ているか」を示すため）
  const PART_LABELS = { hair: '髪・帽子', upper: '上半身', lower: '下半身', shoes: '靴', accessory: '鞄など', silhouette: '体格', pattern: '模様' };
  function partSimilarities(fa, fb, weights) {
    const a = normalizeFeature(fa), b = normalizeFeature(fb);
    const w = weights || DEFAULT_WEIGHTS;
    const out = [];
    for (const part of Object.keys(w)) {
      if (!a[part] || !b[part] || !a[part].length || !b[part].length) continue;
      const s = (part === 'silhouette' || part === 'pattern')
        ? scalarSim(a[part], b[part]) : cosine(a[part], b[part]);
      out.push({ part, label: PART_LABELS[part] || part, similarity: s });
    }
    return out;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // 保存期間を過ぎた記録を除く（keepDays<=0 は無期限）。確定人物の記録は残す。
  function pruneOldSightings(sightings, keepDays, nowMs) {
    if (!keepDays || keepDays <= 0) return sightings.slice();
    const limit = (nowMs || Date.now()) - keepDays * 86400000;
    return sightings.filter(s => s.personId || !(Date.parse(s.time) < limit));
  }

  // 相談用エクスポート（テキスト）。写真そのものは含めない。
  function buildExportText(clusters, persons, generatedAt) {
    const lines = ['記録のまとめ（' + generatedAt + ' 作成）', '※服装・体格の記録です。同じ人かどうかの確定は本人の確認によります。', ''];
    clusters.forEach((c, i) => {
      const p = (c.personId && persons[c.personId]) || {};
      lines.push('■ 人物' + (i + 1) + (p.name ? '：' + p.name : '') + (p.memo ? '（' + p.memo + '）' : '') +
        (c.excluded ? '［知り合いとして除外中］' : ''));
      lines.push('  出現 ' + c.sightingCount + '回／別の場所 ' + c.distinctPlaces + 'か所');
      for (const m of c.members) {
        const place = (m.place && m.place.label) ||
          (m.place && m.place.lat != null ? m.place.lat.toFixed(5) + ',' + m.place.lon.toFixed(5) : '場所不明');
        lines.push('  - ' + m.time + ' ' + place + (m.source === 'import' ? '（写真から取り込み）' : ''));
      }
      lines.push('');
    });
    return lines.join('\n');
  }

  // フレームの鮮明さ：隣接画素の明度差の平均（ぼけているほど小さい）。grayは0..255の配列。
  function sharpnessScore(gray, width, height) {
    if (!gray || width < 2 || height < 2) return 0;
    let sum = 0, n = 0;
    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width - 1; x += 2) {
        sum += Math.abs(gray[y * width + x] - gray[y * width + x + 1]); n++;
      }
    }
    for (let y = 0; y < height - 1; y += 2) {
      for (let x = 0; x < width; x += 2) {
        sum += Math.abs(gray[y * width + x] - gray[(y + 1) * width + x]); n++;
      }
    }
    return n ? sum / n : 0;
  }
  // 鮮明さ上位のフレーム番号を返す（解析はこの1〜2枚だけにして速度を優先する）
  function rankFrames(scores, topN) {
    return scores.map((s, i) => [s, i]).sort((a, b) => b[0] - a[0])
      .slice(0, Math.max(1, topN || 2)).map(x => x[1]);
  }


  // 記録の硬い上限（ウォッチドッグ）：どのawaitが返らなくても、開始からlimitMsで
  // 必ずonTimeoutを呼ぶ。段階（stage）を保持するので、どこで止まっていたか表示できる。
  // 同期処理でメインスレッドが塞がっている間はタイマーも動けないが、
  // 塞ぎが解けた直後のtickで上限超過を検知して終了させる。
  function createWatchdog(opts) {
    const limitMs = opts.limitMs;
    const intervalMs = opts.intervalMs || 200;
    const now = opts.now || Date.now;
    const setIntervalFn = opts.setIntervalFn || setInterval;
    const clearIntervalFn = opts.clearIntervalFn || clearInterval;
    let startedAt = null, stage = opts.initialStage || '開始', finished = false, timer = null;
    function elapsedMs() { return startedAt == null ? 0 : now() - startedAt; }
    function stopTimer() { if (timer != null) { clearIntervalFn(timer); timer = null; } }
    function tick() {
      if (finished) return;
      const e = elapsedMs();
      if (opts.onTick) opts.onTick(e, stage);
      if (e >= limitMs && !finished) {
        finished = true; stopTimer();
        if (opts.onTimeout) opts.onTimeout(elapsedMs(), stage);
      }
    }
    return {
      start() {
        startedAt = now();
        timer = setIntervalFn(tick, intervalMs);
        if (opts.onTick) opts.onTick(0, stage);
      },
      setStage(s) { stage = s; },
      getStage() { return stage; },
      elapsedMs,
      isFinished() { return finished; },
      finish() {
        if (finished) return false;
        finished = true; stopTimer();
        return true;
      },
    };
  }

  // 返ってこないかもしれないPromiseに上限を付ける。遅れて返ってきた結果は捨てる。
  function withTimeout(promise, ms, fallback) {
    if (ms <= 0) return Promise.resolve(fallback);
    return Promise.race([
      Promise.resolve(promise).catch(() => fallback),
      new Promise(r => setTimeout(() => r(fallback), ms)),
    ]);
  }


  // 「あと○秒」の計算。撮影開始前は硬い上限までの残り、撮影開始後は
  // 撮影残り＋解析・保存の余裕。表示側の独立タイマーから毎回呼ぶので、
  // どのawaitで止まっていてもカウントダウン自体は進み続ける。
  function recordRemainingSec(o) {
    const elapsedSec = (o.elapsedMs || 0) / 1000;
    let remain;
    if (o.shootStartElapsedMs != null) {
      remain = (o.shootSec || 0) + (o.analyzeAllowanceSec || 0) -
        (elapsedSec - o.shootStartElapsedMs / 1000);
    } else {
      remain = (o.limitMs || 0) / 1000 - elapsedSec;
    }
    return Math.max(0, remain);
  }

  // フレームの明るさ統計。真っ黒・無地のフレーム（映像が来ていない状態）を
  // 「撮影できた」ことにしないための実写確認に使う。grayは0..255の配列。
  function frameStats(gray) {
    if (!gray || !gray.length) return { mean: 0, std: 0, blackRatio: 1 };
    let sum = 0, black = 0;
    for (let i = 0; i < gray.length; i++) { sum += gray[i]; if (gray[i] < 8) black++; }
    const mean = sum / gray.length;
    let varSum = 0;
    for (let i = 0; i < gray.length; i++) varSum += (gray[i] - mean) ** 2;
    return { mean, std: Math.sqrt(varSum / gray.length), blackRatio: black / gray.length };
  }
  // 実写として使えるフレームか。暗い場所でも成立するよう判定は緩くし、
  // ほぼ真っ黒で変化もないものだけを「映像が来ていない」とみなす。
  function isUsableFrame(stats) {
    if (!stats) return false;
    return !(stats.mean < 3 && stats.std < 2) && stats.blackRatio < 0.995;
  }
  // 2フレーム間の平均明度差。止まった映像を繰り返し描くとほぼ0になる。
  function frameMeanDiff(a, b) {
    if (!a || !b || !a.length || !b.length) return 0;
    const n = Math.min(a.length, b.length);
    let sum = 0;
    for (let i = 0; i < n; i++) sum += Math.abs(a[i] - b[i]);
    return sum / n;
  }
  // 全フレームがほぼ同一＝映像が止まっている（実写の静止画でも
  // センサーノイズで僅かに変化するため、閾値はごく小さく取る）
  function framesLookFrozen(grays) {
    if (!grays || grays.length < 2) return false;
    for (let i = 1; i < grays.length; i++) {
      if (frameMeanDiff(grays[0], grays[i]) > 0.05) return false;
    }
    return true;
  }

  const api = { VERSION, frameStats, isUsableFrame, frameMeanDiff, framesLookFrozen, createWatchdog, withTimeout, recordRemainingSec, cosine, scalarSim, similarity, partSimilarities, escapeHtml, pruneOldSightings, buildExportText, sharpnessScore, rankFrames, normalizeFeature, haversineM, pairKey, clusterSightings, findCandidates, DEFAULT_WEIGHTS, PART_LABELS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.StalkerLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
