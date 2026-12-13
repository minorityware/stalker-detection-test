// 照合ロジック（ブラウザとNodeテストで共用）
// 特徴は「服装の色分布＋体格比」で、顔認識テンプレートは作らない。
(function (root) {
  function cosine(a, b) {
    let dot = 0, na = 0, nb = 0;
    const n = Math.min(a.length, b.length);
    for (let i = 0; i < n; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    if (!na || !nb) return 0;
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  }
  function haversineM(p, q) {
    if (!p || !q || p.lat == null || q.lat == null) return null;
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (q.lat - p.lat) * rad, dLon = (q.lon - p.lon) * rad;
    const s = Math.sin(dLat / 2) ** 2 + Math.cos(p.lat * rad) * Math.cos(q.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  // 出現記録 sightings: [{id, time, place:{lat,lon,label}, feature:[...]}]
  // 同じ人物らしい出現をクラスタ化し、別の場所の数を数える。
  function clusterSightings(sightings, params) {
    const simThreshold = params.similarityThreshold;
    const placeRadiusM = params.placeRadiusM;
    const clusters = [];
    for (const s of sightings) {
      let best = null, bestSim = -1;
      for (const c of clusters) {
        for (const m of c.members) {
          const sim = cosine(s.feature, m.feature);
          if (sim > bestSim) { bestSim = sim; best = c; }
        }
      }
      if (best && bestSim >= simThreshold) best.members.push(s);
      else clusters.push({ id: 'c' + (clusters.length + 1), members: [s], excluded: false });
    }
    for (const c of clusters) {
      // 別の場所の数：位置がplaceRadiusM以上離れるか、場所ラベルが違うものを別と数える
      const places = [];
      for (const m of c.members) {
        const known = places.some(p => {
          if (p.label && m.place && m.place.label) return p.label === m.place.label;
          const d = haversineM(p, m.place);
          return d != null && d <= placeRadiusM;
        });
        if (!known) places.push(m.place || {});
      }
      c.distinctPlaces = places.length;
      c.sightingCount = c.members.length;
      c.isAlert = !c.excluded && c.distinctPlaces >= params.alertPlaceCount;
    }
    return clusters;
  }
  const api = { cosine, haversineM, clusterSightings };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.StalkerLogic = api;
})(typeof window !== 'undefined' ? window : globalThis);
