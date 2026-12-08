/*
 * lib.js - calculs purs (sans DOM) pour le suivi des compteurs d'eau.
 * Utilisable dans le navigateur (window.WM) et sous Node (require).
 *
 * Modèle de données
 *   reading  : { t: ms epoch, v: index cumulé en LITRES }
 *   interval : { t0, t1, d, reset }  consommation d (litres) entre deux relevés
 *
 * La consommation d'une période [a, b[ est la somme des intervalles de relevé,
 * répartis au prorata du temps (interpolation linéaire de l'index). Un relevé
 * toutes les 2 h ne tombe pas pile à minuit : c'est ce qui permet d'avoir des
 * totaux journaliers / mensuels / annuels justes.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WM = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const H = 3600e3;
  const DAY = 24 * H;
  // En dessous, un intervalle ne dit rien sur un débit (deux relevés rapprochés par un rejeu ou un doublon) :
  // quelques litres sur quelques secondes donneraient des millions de L/h.
  const MIN_FLOW_SPAN = 30 * 60e3;

  /* ---------- Relevés -> intervalles ---------- */

  /** rows: [{time, value}] (format TagoIO). litresPerUnit: litres par unité d'index. */
  function toReadings(rows, litresPerUnit) {
    const k = Number(litresPerUnit) || 1;
    const out = [];
    for (const r of rows) {
      const v = r.value === null || r.value === '' || r.value === undefined ? NaN : Number(r.value);
      const t = typeof r.time === 'number' ? r.time : Date.parse(r.time);
      if (Number.isFinite(v) && Number.isFinite(t)) out.push({ t, v: v * k, src: r.source || null });
    }
    out.sort((a, b) => a.t - b.t);
    // supprime les doublons de timestamp (rejeu http push)
    return out.filter((r, i) => i === 0 || r.t !== out[i - 1].t);
  }

  function toIntervals(readings) {
    const out = [];
    for (let i = 1; i < readings.length; i++) {
      const a = readings[i - 1], b = readings[i];
      const diff = b.v - a.v;
      out.push({ t0: a.t, t1: b.t, d: diff > 0 ? diff : 0, reset: diff < 0 });
    }
    return out;
  }

  /** Répartit les intervalles dans les cases définies par `edges` (croissants). */
  function bucketize(intervals, edges) {
    const n = edges.length - 1;
    const res = new Array(Math.max(n, 0)).fill(0);
    if (n <= 0) return res;
    for (const iv of intervals) {
      const span = iv.t1 - iv.t0;
      if (span <= 0 || iv.d === 0 || iv.t1 <= edges[0] || iv.t0 >= edges[n]) continue;
      // première case dont la borne haute dépasse t0 (recherche dichotomique)
      let lo = 0, hi = n - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (edges[mid + 1] <= iv.t0) lo = mid + 1; else hi = mid;
      }
      for (let i = lo; i < n && edges[i] < iv.t1; i++) {
        const a = Math.max(edges[i], iv.t0), b = Math.min(edges[i + 1], iv.t1);
        if (b > a) res[i] += iv.d * (b - a) / span;
      }
    }
    return res;
  }

  /**
   * Part (0..1) de la consommation de chaque case qui vient d'intervalles espacés de plus de `maxSpanMs`
   * (relevés manuels) : elle y est répartie uniformément, donc estimée et non mesurée.
   */
  function estimatedShare(intervals, edges, maxSpanMs) {
    const lim = maxSpanMs || 36 * H;
    const all = bucketize(intervals, edges);
    const est = bucketize(intervals.filter((iv) => iv.t1 - iv.t0 > lim), edges);
    return all.map((v, i) => (v > 0 ? est[i] / v : 0));
  }

  function total(intervals, a, b) {
    return bucketize(intervals, [a, b])[0] || 0;
  }

  /* ---------- Calendrier (fuseau local du navigateur) ---------- */

  const startOfDay = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };
  const addDays = (ms, n) => { const d = new Date(ms); d.setDate(d.getDate() + n); return d.getTime(); };
  const startOfMonth = (ms) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), 1).getTime(); };
  const addMonths = (ms, n) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime(); };
  const startOfWeek = (ms) => { const d = new Date(startOfDay(ms)); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); }; // lundi 00:00
  const startOfYear = (ms) => new Date(new Date(ms).getFullYear(), 0, 1).getTime();
  const addYears = (ms, n) => new Date(new Date(ms).getFullYear() + n, 0, 1).getTime();

  /** Bornes de `n` périodes consécutives qui se terminent à la fin de la période contenant `ms`. */
  function edgesBack(ms, n, unit) {
    const start = { day: startOfDay, month: startOfMonth, year: startOfYear }[unit];
    const add = { day: addDays, month: addMonths, year: addYears }[unit];
    const last = add(start(ms), 1);
    const edges = [last];
    for (let i = 1; i <= n; i++) edges.unshift(add(last, -i));
    return edges;
  }

  /**
   * Périodes calendaires qui contiennent `ms` :
   *   'day'   aujourd'hui, 12 tranches de 2 h ; 'week' lundi à dimanche, 7 jours ; 'month' le mois en cours, un jour par case.
   * Les cases à venir sont vides : le graphique montre la période entière.
   */
  function edgesCalendar(ms, kind) {
    const edges = [];
    if (kind === 'day') {
      const d = new Date(startOfDay(ms));
      for (let i = 0; i <= 12; i++) edges.push(new Date(d.getFullYear(), d.getMonth(), d.getDate(), 2 * i).getTime());
    } else if (kind === 'week') {
      const s = startOfWeek(ms);
      for (let i = 0; i <= 7; i++) edges.push(addDays(s, i));
    } else {
      const first = startOfMonth(ms), next = addMonths(first, 1);
      for (let t = first; t < next; t = addDays(t, 1)) edges.push(t);
      edges.push(next);
    }
    return edges;
  }

  /** `n` cases de `stepMs` qui se terminent exactement à `anchor` (périodes glissantes, ancrées sur le dernier relevé). */
  function edgesRolling(anchor, n, stepMs) {
    return Array.from({ length: n + 1 }, (_, i) => anchor - (n - i) * stepMs);
  }

  /** Bornes de 2 h (heure locale) couvrant les `n` dernières tranches jusqu'à ms inclus. */
  function edgesHours(ms, n, stepH) {
    const step = stepH || 2;
    const d = new Date(ms);
    d.setMinutes(0, 0, 0);
    d.setHours(Math.floor(d.getHours() / step) * step + step);
    const end = d.getTime();
    const edges = [end];
    for (let i = 1; i <= n; i++) {
      const p = new Date(end);
      p.setHours(p.getHours() - step * i);
      edges.unshift(p.getTime());
    }
    // les passages heure d'été/hiver peuvent désordonner : on re-trie
    return edges.sort((a, b) => a - b);
  }

  /* ---------- Statistiques d'un compteur ---------- */

  const pct = (cur, ref) => (ref > 0 ? (cur - ref) / ref * 100 : null);

  function median(a) {
    if (!a.length) return 0;
    const s = [...a].sort((x, y) => x - y);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
  }

  /** Indicateurs de la carte d'un compteur. `now` = ms, tronqué au dernier relevé. */
  function summarize(readings, intervals, now) {
    if (!readings.length) return null;
    const last = readings[readings.length - 1];
    const ref = Math.min(now, Math.max(last.t, 0));
    const day0 = startOfDay(ref);
    const mon0 = startOfMonth(ref);
    const yr0 = startOfYear(ref);

    const today = total(intervals, day0, ref + 1);
    const yesterday = total(intervals, addDays(day0, -1), day0);
    const dailyEdges = edgesBack(ref, 14, 'day');
    const days = bucketize(intervals, dailyEdges); // 14 derniers jours dont aujourd'hui
    const prev7 = days.slice(6, 13); // 7 jours complets avant aujourd'hui
    const avg7 = prev7.reduce((s, x) => s + x, 0) / 7;
    const roll24 = total(intervals, ref - DAY, ref);
    const roll7 = total(intervals, ref - 7 * DAY, ref);
    const roll30 = total(intervals, ref - 30 * DAY, ref);

    const month = total(intervals, mon0, ref + 1);
    const prevMonthSame = total(intervals, addMonths(mon0, -1), addMonths(mon0, -1) + (ref - mon0));
    const year = total(intervals, yr0, ref + 1);
    const prevYearSame = total(intervals, addYears(yr0, -1), addYears(yr0, -1) + (ref - yr0));
    // pas de comparaison si la période de référence commence avant le premier relevé (elle serait tronquée)
    const first = readings[0].t;
    // (tolérance de 2 jours : un premier relevé à 00:07 couvre en pratique le 1er du mois)
    const week0 = startOfWeek(ref);
    const prevWeek0 = addDays(week0, -7);
    const week = total(intervals, week0, ref + 1);
    const prevWeekSame = total(intervals, prevWeek0, prevWeek0 + (ref - week0));
    // fenêtre glissante terminée au dernier relevé, comparée à la fenêtre de même durée qui la précède
    const pair = (len) => ({
      cur: total(intervals, ref - len, ref + 1), prev: total(intervals, ref - 2 * len, ref - len),
      vs: ref - 2 * len >= first - 2 * DAY ? pct(total(intervals, ref - len, ref + 1), total(intervals, ref - 2 * len, ref - len)) : null,
      partial: ref - len < first - 2 * DAY, // la fenêtre commence avant le premier relevé : total incomplet
    });
    const monthComparable = addMonths(mon0, -1) >= first - 2 * DAY;
    const yearComparable = addYears(yr0, -1) >= first - 2 * DAY;

    return {
      lastT: last.t, indexL: last.v,
      today, yesterday, avg7, roll24, roll7, roll30,
      month, monthVs: monthComparable ? pct(month, prevMonthSame) : null, prevMonthSame,
      year, yearVs: yearComparable ? pct(year, prevYearSame) : null, prevYearSame,
      week, weekVs: prevWeek0 >= first - 2 * DAY ? pct(week, prevWeekSame) : null,
      rolling: { h24: pair(DAY), d7: pair(7 * DAY), d30: pair(30 * DAY), d365: pair(365 * DAY) },
      spark: bucketize(intervals, edgesBack(ref, 30, 'day')),
      sparkRoll: bucketize(intervals, edgesRolling(ref, 30, DAY)),
    };
  }

  /**
   * Prochain relevé automatique attendu : dernier relevé automatique + période habituelle (médiane des
   * derniers écarts entre relevés, hors relevés manuels et doublons rapprochés). null si pas assez d'historique.
   */
  function nextExpected(readings) {
    const auto = readings.filter((r) => r.src !== 'manual');
    if (auto.length < 4) return null;
    const gaps = [];
    for (let i = auto.length - 1; i > 0 && gaps.length < 12; i--) {
      const g = auto[i].t - auto[i - 1].t;
      if (g >= 30 * 60e3 && g <= 6 * H) gaps.push(g);
    }
    if (gaps.length < 3) return null;
    const period = median(gaps), anchor = auto[auto.length - 1].t;
    return { at: anchor + period, period, anchor };
  }

  /**
   * Tendance : consommation de la dernière tranche mesurée (entre les deux derniers relevés automatiques) comparée à celle
   * de la même tranche, le même jour de la semaine, sur les `weeks` semaines précédentes (fenêtres décalées de 7 jours calendaires).
   * level : 'up' | 'down' | 'same' | 'unusual' (consommation alors que d'habitude presque rien) | 'unknown' (historique insuffisant).
   */
  function trendVsUsual(readings, intervals, weeks) {
    const W = weeks || 4;
    const auto = readings.filter((r) => r.src !== 'manual');
    if (auto.length < 3) return null;
    const a = auto[auto.length - 2].t, b = auto[auto.length - 1].t;
    if (b - a < 30 * 60e3 || b - a > 6 * H) return null;
    const value = total(intervals, a, b), first = readings[0].t, vals = [];
    for (let k = 1; k <= W; k++) {
      const s0 = addDays(a, -7 * k), e0 = addDays(b, -7 * k);
      if (s0 < first - 2 * H) continue;                                                           // avant les premiers relevés
      if (intervals.some((iv) => iv.t1 > s0 && iv.t0 < e0 && iv.t1 - iv.t0 > 6 * H)) continue;   // période seulement estimée (relevés manuels espacés)
      vals.push(total(intervals, s0, e0));
    }
    const base = { t0: a, t1: b, value, weeks: vals.length };
    if (vals.length < 2) return { ...base, usual: null, pct: null, level: 'unknown' };
    const usual = vals.reduce((x, y) => x + y, 0) / vals.length;
    if (usual >= 5) {
      const p = (value - usual) / usual * 100;
      return { ...base, usual, pct: p, level: p > 15 ? 'up' : p < -15 ? 'down' : 'same' };
    }
    return { ...base, usual, pct: null, level: value - usual > 10 ? 'unusual' : 'same' };
  }

  /* ---------- Alertes ---------- */

  /* ---------- Alertes qui s'adaptent aux besoins (maisons habitées, nouvelles maisons, travaux) ---------- */

  const DAY_KEY = /^\d{4}-\d{2}-\d{2}$/;
  const pad2 = (n) => String(n).padStart(2, '0');
  const dayKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
  const keyToMs = (k) => { const [y, m, d] = k.split('-').map(Number); return new Date(y, m - 1, d).getTime(); };
  const REF_DAYS = 28;          // les 28 derniers jours « normaux » servent de référence
  const REF_MIN = 7;            // il en faut au moins 7 pour juger
  const FLOOR_EXP = 0.5;        // le débit de fond (la nuit) augmente moins vite que le nombre de maisons habitées : racine carrée

  /** Habitants à une date (ms) : dernier changement annoncé avant cette date (le premier si la date est plus ancienne). */
  function peopleAt(site, ms) {
    const list = ((site && site.people) || []).filter((x) => x && DAY_KEY.test(x.from) && x.n > 0).sort((a, b) => (a.from < b.from ? -1 : 1));
    if (!list.length) return 1;
    const k = dayKey(ms);
    let n = list[0].n;
    for (const x of list) if (x.from <= k) n = x.n;
    return n;
  }
  const inEvent = (site, k) => ((site && site.events) || []).some((e) => e && DAY_KEY.test(e.from) && DAY_KEY.test(e.to) && e.from <= k && k <= e.to);

  /** Jours complets avant `ref` (le plus ancien d'abord) : volume, débit minimal, validité (relevés assez rapprochés). */
  function dailySeries(readings, intervals, ref, n) {
    const out = [];
    if (!readings.length) return out;
    const today = startOfDay(ref), first = readings[0].t;
    for (let i = n; i >= 1; i--) {
      const a = addDays(today, -i), b = addDays(today, -i + 1);
      const ivs = intervals.filter((iv) => iv.t1 > a && iv.t0 < b);
      const inDay = ivs.filter((iv) => iv.t1 <= b && iv.t1 - iv.t0 >= MIN_FLOW_SPAN && !iv.reset);
      const valid = first <= a + 3 * H && ivs.length >= 8 && !ivs.some((iv) => iv.reset || iv.t1 - iv.t0 > 3 * H) && inDay.length >= 8;
      out.push({
        key: dayKey(a), a, valid,
        v: valid ? total(intervals, a, b) : null,
        f: valid ? Math.min(...inDay.map((iv) => iv.d / ((iv.t1 - iv.t0) / H))) : null,
      });
    }
    return out;
  }

  /** Niveau « normal » pour un nombre de maisons habitées donné, d'après les jours acceptés (volume et débit de fond ramenés à ce nombre). */
  function referenceFor(accepted, people, atMs) {
    // les 28 derniers jours normaux, aussi anciens soient-ils : tant qu'une anomalie dure, la référence reste celle d'avant
    const used = accepted.filter((d) => d.a < atMs).slice(-REF_DAYS);
    if (used.length < REF_MIN) return null;
    return {
      n: used.length,
      v: median(used.map((d) => d.v * (people / d.P))),
      f: median(used.map((d) => d.f * Math.pow(people / d.P, FLOOR_EXP))),
    };
  }

  /**
   * Seuils qui suivent les besoins. On range chaque jour passé : « normal » (il entre dans la référence) ou « anormal » (il n'y entre pas,
   * donc une fuite ou un gros écart ne devient pas la nouvelle normalité), « exclu » (événement annoncé, relevés manquants, avant la
   * remise à zéro). Les maisons habitées annoncées (site.people : nombre de maisons à partir d'une date) ramènent tout à un même niveau : une maison de plus n'est pas une fuite.
   * Une hausse lente (emménagements progressifs) est suivie par la référence (médiane des 28 derniers jours normaux).
   *   m.alerts.spikeRatio   : un jour est anormal au-delà de ce multiple du volume normal (0 = règle désactivée)
   *   m.alerts.baseFlowRatio / baseFlowMinLph : débit de fond anormal (comme avant, mais par rapport au niveau appris)
   *   m.since (AAAA-MM-JJ)  : « c'est le nouveau normal » : on n'apprend qu'à partir de ce jour
   */
  function adaptiveAssess(m, site, readings, intervals, now) {
    const a = m.alerts || {};
    const info = { on: true, ready: false, people: 1, tolerance: 1, ref: null, vMax: null, fMax: null, learned: 0, event: false, since: m.since || '', days: [] };
    if (!readings.length) return info;
    const lastT = readings[readings.length - 1].t, ref = Math.min(now, lastT);
    const sinceMs = m.since && DAY_KEY.test(m.since) ? keyToMs(m.since) : 0;
    const series = dailySeries(readings, intervals, ref, 200);
    const accepted = [];
    // des maisons en travaux (béton, nettoyage, essais) consomment de façon irrégulière : tolérance élargie de 15 % par chantier, au plus ×2,5
    const tol = 1 + Math.min(1.5, 0.15 * Math.max(0, Number(site && site.works) || 0));
    const limits = (r, P) => ({
      vMax: a.spikeRatio > 0 ? a.spikeRatio * tol * r.v : Infinity,
      fMax: a.baseFlowRatio > 0 ? Math.max(a.baseFlowRatio * r.f, r.f + (a.baseFlowMinLph || 0)) : Infinity,
    });
    for (const d of series) {
      d.P = peopleAt(site, d.a);
      if (!d.valid || inEvent(site, d.key) || d.a < sinceMs) { d.status = 'exclu'; info.days.push(d); continue; }
      const r = referenceFor(accepted, d.P, d.a);
      if (!r) { d.status = 'appris'; accepted.push(d); info.days.push(d); continue; }   // début d'apprentissage : tout est retenu
      const lim = limits(r, d.P);
      d.status = d.v > lim.vMax || (d.f != null && d.f > lim.fMax) ? 'anormal' : 'normal';
      if (d.status === 'normal') accepted.push(d);
      info.days.push(d);
    }
    info.people = peopleAt(site, ref);
    info.tolerance = tol;
    info.event = inEvent(site, dayKey(ref));
    info.learned = Math.min(REF_DAYS, accepted.length);
    const r = referenceFor(accepted, info.people, ref);
    if (r) { info.ready = true; info.ref = r; Object.assign(info, limits(r, info.people)); }
    return info;
  }

  const LEVEL_RANK = { critical: 3, serious: 2, warning: 1 };

  /**
   * cfg : { dailyLimitL, monthlyLimitL, maxFlowLph, leakHours, baseFlowRatio, baseFlowMinLph, spikeRatio, staleHours }
   * (0 / vide = règle désactivée)
   *  - leakHours : écoulement sans le moindre arrêt (utile si le compteur s'arrête normalement, ex. arrosage)
   *  - quietFromH / quietToH / quietMaxL : plage horaire locale (ex. 6 → 18) pendant laquelle ce compteur ne devrait
   *    pas consommer (arrosage de nuit) ; alerte si une tranche entièrement dans la plage dépasse quietMaxL litres
   *  - baseFlowRatio / baseFlowMinLph : « débit de fond » (le plus petit débit des dernières 24 h) supérieur à
   *    ratio × sa valeur habituelle (médiane des minima des 14 jours précédents) ET d'au moins baseFlowMinLph L/h
   *    de plus. Adapté à un compteur qui ne s'arrête jamais vraiment (réseau d'une ASL).
   */
  function evaluateAlerts(cfg, readings, intervals, now, adaptive) {
    const out = [];
    if (!readings.length) {
      out.push({ level: 'critical', code: 'nodata', text: 'Aucun relevé reçu.' });
      return out;
    }
    const lastT = readings[readings.length - 1].t;
    const sum = summarize(readings, intervals, now);

    if (cfg.staleHours > 0 && now - lastT > cfg.staleHours * H) {
      out.push({ level: 'critical', code: 'stale', text: `Aucune donnée depuis ${fmtDuration(now - lastT)} (compteur ou réseau NB-IoT ?).` });
    }
    if (intervals.some((iv) => iv.reset && iv.t1 > now - 7 * DAY)) {
      out.push({ level: 'warning', code: 'reset', text: 'Index en recul sur les 7 derniers jours (remplacement ou remise à zéro du compteur ?). Ces intervalles sont ignorés.' });
    }
    if (cfg.dailyLimitL > 0) {
      // en mode adaptatif ce plafond n'est qu'un garde-fou absolu ; l'alerte « 80 % » disparaît (les seuils suivent les besoins)
      if (sum.today > cfg.dailyLimitL) out.push({ level: 'critical', code: adaptive ? 'dailycap' : 'daily', text: `Consommation du jour au-dessus du seuil : ${fmtVolume(sum.today)} pour ${fmtVolume(cfg.dailyLimitL)} autorisés.` });
      else if (!adaptive && sum.today > 0.8 * cfg.dailyLimitL) out.push({ level: 'warning', code: 'daily80', text: `Consommation du jour à ${Math.round(sum.today / cfg.dailyLimitL * 100)} % du seuil (${fmtVolume(sum.today)} / ${fmtVolume(cfg.dailyLimitL)}).` });
    }
    if (cfg.monthlyLimitL > 0 && sum.month > cfg.monthlyLimitL) {
      out.push({ level: 'serious', code: 'monthly', text: `Consommation du mois au-dessus du seuil : ${fmtVolume(sum.month)} pour ${fmtVolume(cfg.monthlyLimitL)}.` });
    }
    if (cfg.maxFlowLph > 0) {
      let peak = null;
      for (const iv of intervals) {
        if (iv.t1 < lastT - DAY || iv.t1 - iv.t0 < MIN_FLOW_SPAN) continue;
        const f = iv.d / ((iv.t1 - iv.t0) / H);
        if (!peak || f > peak.f) peak = { f, t1: iv.t1 };
      }
      if (peak && peak.f > cfg.maxFlowLph) {
        out.push({ level: 'critical', code: 'burst', text: `Débit moyen élevé : ${Math.round(peak.f)} L/h sur la tranche terminée à ${fmtTime(peak.t1)} (seuil ${cfg.maxFlowLph} L/h).` });
      }
    }
    if (cfg.leakHours > 0) {
      // série ininterrompue d'intervalles avec consommation, en remontant depuis le dernier relevé
      let run = 0, minFlow = Infinity;
      for (let i = intervals.length - 1; i >= 0; i--) {
        const iv = intervals[i];
        if (iv.t1 - iv.t0 < MIN_FLOW_SPAN && !iv.reset) continue;
        if (iv.d <= 0 || iv.reset) break;
        run += iv.t1 - iv.t0;
        minFlow = Math.min(minFlow, iv.d / ((iv.t1 - iv.t0) / H));
      }
      if (run >= cfg.leakHours * H) {
        out.push({ level: 'serious', code: 'leak', text: `Fuite possible : l'eau coule sans interruption depuis ${fmtDuration(run)} (débit minimum ${minFlow < 10 ? minFlow.toFixed(1) : Math.round(minFlow)} L/h).` });
      }
    }
    if (cfg.quietMaxL > 0 && cfg.quietToH > cfg.quietFromH) {
      const tod = (ms) => { const d = new Date(ms); return d.getHours() + d.getMinutes() / 60 + d.getSeconds() / 3600; };
      const sameDay = (a, b) => new Date(a).toDateString() === new Date(b).toDateString();
      const hits = intervals.filter((iv) => iv.t1 > lastT - DAY && !iv.reset && iv.d > cfg.quietMaxL
        && iv.t1 - iv.t0 >= MIN_FLOW_SPAN && sameDay(iv.t0, iv.t1)
        && tod(iv.t0) >= cfg.quietFromH - 0.01 && tod(iv.t1) <= cfg.quietToH + 0.01);
      if (hits.length) {
        const worst = hits.reduce((m, iv) => (iv.d > m.d ? iv : m));
        const hm = (ms) => new Date(ms).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
        out.push({ level: 'serious', code: 'quiet', text: `Consommation en journée : ${fmtVolume(worst.d)} entre ${hm(worst.t0)} et ${hm(worst.t1)}${hits.length > 1 ? ` (et ${hits.length - 1} autre${hits.length > 2 ? 's' : ''} tranche${hits.length > 2 ? 's' : ''} sur 24 h)` : ''}, alors que ce compteur ne consomme normalement pas entre ${cfg.quietFromH} h et ${cfg.quietToH} h. Fuite ou arrosage hors horaire ?` });
      }
    }
    if (!adaptive && cfg.baseFlowRatio > 0) {
      const flowsOf = (a, b) => intervals
        .filter((iv) => iv.t1 > a && iv.t1 <= b && !iv.reset && iv.t1 - iv.t0 >= MIN_FLOW_SPAN)
        .map((iv) => iv.d / ((iv.t1 - iv.t0) / H));
      const current = flowsOf(lastT - DAY, lastT);
      const edges = edgesBack(lastT - 2 * DAY, 14, 'day'); // 14 jours complets qui précèdent les dernières 24 h
      const mins = [];
      for (let i = 0; i < 14; i++) {
        const f = flowsOf(edges[i], edges[i + 1]);
        if (f.length >= 8) mins.push(Math.min(...f));
      }
      if (current.length >= 10 && mins.length >= 7) {
        const cur = Math.min(...current), ref = median(mins);
        if (cur > cfg.baseFlowRatio * ref && cur - ref > (cfg.baseFlowMinLph || 0)) {
          out.push({ level: 'serious', code: 'baseflow', text: `Débit de fond anormal : l'eau ne descend pas sous ${Math.round(cur)} L/h depuis 24 h (habituellement ${Math.round(ref)} L/h). Fuite possible.` });
        }
      }
    }
    if (!adaptive && cfg.spikeRatio > 0) {
      const edges = edgesBack(lastT, 15, 'day');
      const d = bucketize(intervals, edges); // d[14] = aujourd'hui, d[13] = hier
      const ref = median(d.slice(0, 13).filter((x) => x > 0));
      if (ref > 0 && d[13] > cfg.spikeRatio * ref) {
        out.push({ level: 'warning', code: 'spike', text: `Hier : ${fmtVolume(d[13])}, soit ${(d[13] / ref).toFixed(1).replace('.', ',')} × la médiane des jours précédents (${fmtVolume(ref)}).` });
      }
    }
    if (adaptive && adaptive.ready && !adaptive.event) {
      const P = adaptive.people, who = `${P} maison${P > 1 ? 's' : ''} habitée${P > 1 ? 's' : ''}`;
      const declare = ' Si c\'est attendu (remplissage de piscine, nouvelle maison habitée…), annoncez-le dans Paramètres.';
      if (sum.today > adaptive.vMax) {
        out.push({ level: 'serious', code: 'daily', text: `Consommation du jour inhabituelle : ${fmtVolume(sum.today)} alors que la normale est d'environ ${fmtVolume(adaptive.ref.v)} pour ${who} (alerte au-delà de ${fmtVolume(adaptive.vMax)}).${declare}` });
      }
      const cur24 = intervals.filter((iv) => iv.t1 > lastT - DAY && iv.t1 <= lastT && !iv.reset && iv.t1 - iv.t0 >= MIN_FLOW_SPAN).map((iv) => iv.d / ((iv.t1 - iv.t0) / H));
      if (cur24.length >= 10 && isFinite(adaptive.fMax)) {
        const cur = Math.min(...cur24);
        if (cur > adaptive.fMax) {
          out.push({ level: 'serious', code: 'baseflow', text: `Débit de fond anormal : l'eau ne descend pas sous ${Math.round(cur)} L/h depuis 24 h, alors que la normale est d'environ ${Math.round(adaptive.ref.f)} L/h pour ${who}. Fuite possible.` });
        }
      }
    }
    out.sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level]);
    return out;
  }

  // Alertes de consommation suspendues pendant un événement annoncé (remplissage de piscine, travaux…) ; l'absence de relevés reste signalée
  const EVENT_MUTED = new Set(['daily', 'daily80', 'dailycap', 'monthly', 'burst', 'leak', 'quiet', 'baseflow', 'spike']);

  /** Alertes d'un compteur selon sa configuration (règles adaptatives si m.adaptive, événements annoncés) : à utiliser plutôt que evaluateAlerts seul. */
  function evaluateMeter(m, site, readings, intervals, now) {
    if (!readings.length) return evaluateAlerts(m.alerts, readings, intervals, now);
    const ref = Math.min(now, readings[readings.length - 1].t);
    const event = inEvent(site, dayKey(ref)) || inEvent(site, dayKey(ref - DAY));       // la fenêtre de 24 h de certaines règles déborde sur la veille
    const adaptive = m.adaptive ? adaptiveAssess(m, site, readings, intervals, now) : null;
    const alerts = evaluateAlerts(m.alerts, readings, intervals, now, adaptive);
    return event ? alerts.filter((a) => !EVENT_MUTED.has(a.code)) : alerts;
  }

  /* ---------- Profil horaire (jour de semaine × tranche de 2 h) ---------- */

  /**
   * Décalage (0, 30, 60 ou 90 minutes) à donner aux tranches de 2 h du profil pour qu'elles tombent entre deux relevés :
   * le compteur envoie un index à heure fixe (par exemple 10 h 29, 12 h 29…), donc une tranche mesurée va de 8 h 30 à 10 h 30.
   * Calculé sur les derniers relevés automatiques (phase moyenne dans le cycle de 2 h, arrondie à 30 min) : suit le changement d'heure.
   */
  function heatOffset(readings) {
    const auto = readings.filter((r) => r.src !== 'manual').slice(-24);
    if (auto.length < 3) return 0;
    let sx = 0, sy = 0;
    for (const r of auto) {
      const d = new Date(r.t), a = ((d.getHours() * 60 + d.getMinutes()) % 120) / 120 * 2 * Math.PI;
      sx += Math.cos(a); sy += Math.sin(a);
    }
    if (Math.hypot(sx, sy) < auto.length * 0.5) return 0;     // pas de rythme régulier
    let m = Math.atan2(sy, sx) / (2 * Math.PI) * 120;
    if (m < 0) m += 120;
    return (Math.round(m / 30) * 30) % 120;
  }

  /**
   * Moyenne de litres par tranche de 2 h, sur les `weeks` dernières semaines. Lundi = ligne 0.
   * offsetMin : décalage des tranches (voir heatOffset) ; la colonne c va de c×2 h + offset à c×2 h + offset + 2 h, le jour
   * étant celui du début de la tranche (la dernière colonne peut déborder après minuit).
   */
  function weeklyProfile(intervals, ref, weeks, offsetMin) {
    const off = (offsetMin || 0) * 60e3;
    const n = weeks * 7 * 12;
    const edges = edgesHours(ref - off, n, 2).map((e) => e + off);
    const b = bucketize(intervals, edges);
    const sums = Array.from({ length: 7 }, () => new Array(12).fill(0));
    const cnt = Array.from({ length: 7 }, () => new Array(12).fill(0));
    for (let i = 0; i < b.length; i++) {
      if (edges[i + 1] > ref) continue; // tranche en cours : incomplète, on ne la moyenne pas
      const d = new Date(edges[i] - off);
      const row = (d.getDay() + 6) % 7, col = Math.floor(d.getHours() / 2);
      sums[row][col] += b[i]; cnt[row][col]++;
    }
    return sums.map((r, i) => r.map((s, j) => (cnt[i][j] ? s / cnt[i][j] : 0)));
  }

  /**
   * Profils moyens sur le calendrier : consommation moyenne par jour de la semaine (lundi = 0), par jour du mois (1 à 31) et par mois de l'année
   * (total du mois, moyenne des années disponibles). Seuls les jours COMPLETS sont comptés (relevés avant et après, jamais estimés
   * à partir de relevés manuels espacés de plus de 6 h) ; un mois n'est compté que si tous ses jours le sont.
   */
  function calendarProfiles(readings, intervals) {
    const out = { weekday: Array.from({ length: 7 }, () => ({ n: 0, avg: 0 })), dom: Array.from({ length: 31 }, () => ({ n: 0, avg: 0 })), month: Array.from({ length: 12 }, () => ({ n: 0, avg: 0 })), days: 0 };
    if (readings.length < 2) return out;
    const first = readings[0].t, last = readings[readings.length - 1].t;
    const edges = [];
    for (let e = startOfDay(first); e <= last + DAY; e = addDays(e, 1)) edges.push(e);
    const first0 = edges.findIndex((e) => e >= first - 3 * H);                // premier jour entamé après le premier relevé
    const vols = bucketize(intervals, edges), bad = new Array(vols.length).fill(false);
    for (const iv of intervals) {
      if (iv.t1 - iv.t0 <= 6 * H && !iv.reset) continue;
      for (let i = 0; i < edges.length - 1; i++) if (edges[i + 1] > iv.t0 && edges[i] < iv.t1) bad[i] = true;
    }
    const days = [];
    for (let i = Math.max(0, first0); i < vols.length; i++) if (edges[i + 1] <= last + 3 * H && !bad[i]) days.push({ a: edges[i], v: vols[i], ok: true });
    const add = (arr, k, v) => { arr[k].avg += v; arr[k].n++; };
    for (const d of days) { const dt = new Date(d.a); add(out.weekday, (dt.getDay() + 6) % 7, d.v); add(out.dom, dt.getDate() - 1, d.v); }
    out.days = days.length;
    const months = new Map();
    for (const d of days) { const dt = new Date(d.a), k = dt.getFullYear() * 12 + dt.getMonth(); const m = months.get(k) || { v: 0, n: 0 }; m.v += d.v; m.n++; months.set(k, m); }
    for (const [k, m] of months) { const y = Math.floor(k / 12), mo = k % 12; if (m.n === new Date(y, mo + 1, 0).getDate()) add(out.month, mo, m.v); }
    for (const arr of [out.weekday, out.dom, out.month]) for (const x of arr) if (x.n) x.avg /= x.n;
    return out;
  }

  /**
   * Profil à la demande. opts :
   *   x    : 'hour' (heure du jour) | 'weekday' | 'dom' (jour du mois) | 'month' (mois de l'année) — ce qu'on met en abscisse ;
   *   unit : 'slot' (tranche de 2 h) | 'day' | 'week' | 'month' — le regroupement : taille de chaque période mesurée ;
   *   y    : 'mean' (volume moyen d'une période) | 'max' (volume de la période la plus forte) | 'flow' (débit minimal en L/h, le « débit de fond » d'une fuite) ;
   *   offsetMin : décalage des tranches de 2 h (voir heatOffset).
   * Seules les périodes COMPLÈTES et mesurées (jamais estimées à partir de relevés manuels espacés de plus de 6 h) comptent. Chaque période est
   * rangée dans le groupe de son début. Combinaisons possibles : x=hour → slot ; weekday, dom → slot ou day ; month → toutes (week : début de semaine).
   * Retourne { groups: [{ n, value }] } (value = null si aucune période).
   */
  function groupedProfile(readings, intervals, opts) {
    const { x, y, unit } = opts, off = (opts.offsetMin || 0);
    const groups = Array.from({ length: { hour: 12, weekday: 7, dom: 31, month: 12 }[x] }, () => ({ n: 0, value: null, vals: [] }));
    if (readings.length < 2) return { groups };
    const last = readings[readings.length - 1].t, first = readings[0].t;
    // périodes : [début, fin[
    const spans = [];
    if (unit === 'slot') {
      for (let i = 120; i >= 0; i--) { const d0 = addDays(startOfDay(last), -i); for (let k = 0; k < 12; k++) spans.push([d0 + (off + 120 * k) * 60e3, d0 + (off + 120 * k + 120) * 60e3]); }
    } else {
      const days = [];
      for (let e = startOfDay(first); e <= last + DAY; e = addDays(e, 1)) days.push(e);
      if (unit === 'day') for (let i = 0; i < days.length - 1; i++) spans.push([days[i], days[i + 1]]);
      else if (unit === 'week') for (let i = 0; i + 7 < days.length; i++) { if (new Date(days[i]).getDay() === 1) spans.push([days[i], days[i + 7]]); }
      else { let m0 = startOfMonth(first); if (m0 < first - 3 * H) m0 = addMonths(m0, 1); for (; addMonths(m0, 1) <= last + 3 * H; m0 = addMonths(m0, 1)) spans.push([m0, addMonths(m0, 1)]); }
    }
    const big = intervals.filter((iv) => iv.reset || iv.t1 - iv.t0 > 6 * H);
    const flows = y === 'flow' ? intervals.filter((iv) => !iv.reset && iv.t1 - iv.t0 >= MIN_FLOW_SPAN) : [];
    let j = 0;
    for (const [a, b] of spans) {
      if (a < first - 3 * H || b > last + 3 * H) continue;                                      // pas entièrement couverte
      if (unit !== 'slot' && b > last + 3 * H) continue;
      if (big.some((iv) => iv.t1 > a && iv.t0 < b)) continue;                                  // estimée : ignorée
      let v;
      if (y === 'flow') {
        while (j < flows.length && flows[j].t1 <= a) j++;
        const f = []; for (let q = j; q < flows.length && flows[q].t1 <= b; q++) f.push(flows[q].d / ((flows[q].t1 - flows[q].t0) / H));
        if (f.length < (unit === 'slot' ? 1 : 8)) continue;
        v = Math.min(...f);
      } else v = total(intervals, a, b);
      const d = new Date(a);
      let k;
      if (x === 'hour') k = Math.floor(((a - startOfDay(a)) / 60e3 - off + 1440) % 1440 / 120);
      else if (x === 'weekday') k = (d.getDay() + 6) % 7;
      else if (x === 'dom') k = d.getDate() - 1;
      else k = d.getMonth();
      if (!(k >= 0 && k < groups.length)) continue;
      groups[k].vals.push(v);
    }
    for (const g of groups) {
      g.n = g.vals.length;
      if (g.n) g.value = y === 'max' ? Math.max(...g.vals) : y === 'flow' ? g.vals.reduce((p, q) => p + q, 0) / g.n : g.vals.reduce((p, q) => p + q, 0) / g.n;
      delete g.vals;
    }
    return { groups };
  }

  /**
   * Grille « mois × jour de la semaine » : consommation moyenne d'une journée selon le mois de l'année (ligne, janvier = 0) et le jour de la
   * semaine (colonne, lundi = 0). Seuls les jours complets et mesurés comptent (jamais estimés à partir de relevés manuels espacés de plus de 6 h) ;
   * un mois en cours ou incomplet compte avec les jours déjà mesurés. Retourne grid[12][7] = { n, avg } et le nombre de jours.
   */
  function monthWeekdayGrid(readings, intervals) {
    const grid = Array.from({ length: 12 }, () => Array.from({ length: 7 }, () => ({ n: 0, avg: 0 })));
    if (readings.length < 2) return { grid, days: 0 };
    const first = readings[0].t, last = readings[readings.length - 1].t, edges = [];
    for (let e = startOfDay(first); e <= last + DAY; e = addDays(e, 1)) edges.push(e);
    const vols = bucketize(intervals, edges), bad = new Array(vols.length).fill(false);
    for (const iv of intervals) { if (iv.t1 - iv.t0 <= 6 * H && !iv.reset) continue; for (let i = 0; i < edges.length - 1; i++) if (edges[i + 1] > iv.t0 && edges[i] < iv.t1) bad[i] = true; }
    let days = 0;
    for (let i = Math.max(0, edges.findIndex((e) => e >= first - 3 * H)); i < vols.length; i++) {
      if (edges[i + 1] > last + 3 * H || bad[i]) continue;
      const d = new Date(edges[i]), c = grid[d.getMonth()][(d.getDay() + 6) % 7];
      c.avg += vols[i]; c.n++; days++;
    }
    for (const r of grid) for (const c of r) if (c.n) c.avg /= c.n;
    return { grid, days };
  }

  /* ---------- Analyses (calendrier, débit de fond, journée type, cumuls) ---------- */

  /** Volume de chaque jour (le plus ancien d'abord) depuis le premier relevé : { a, v, ok } ; ok = jour complet et mesuré (pas estimé à partir de relevés manuels espacés). */
  function dailyVolumes(readings, intervals) {
    if (readings.length < 2) return [];
    const first = readings[0].t, last = readings[readings.length - 1].t, edges = [];
    for (let e = startOfDay(first); e <= last + DAY; e = addDays(e, 1)) edges.push(e);
    const vols = bucketize(intervals, edges), bad = new Array(vols.length).fill(false);
    for (const iv of intervals) { if (iv.t1 - iv.t0 <= 6 * H && !iv.reset) continue; for (let i = 0; i < edges.length - 1; i++) if (edges[i + 1] > iv.t0 && edges[i] < iv.t1) bad[i] = true; }
    return vols.map((v, i) => ({ a: edges[i], v, ok: !bad[i] && edges[i] >= first - 3 * H && edges[i + 1] <= last + 3 * H }));
  }

  /** Jours complets (le plus ancien d'abord) avec volume `v` et débit minimal `f` (L/h), sur les `n` jours précédant le dernier relevé. */
  function dayStats(readings, intervals, n) {
    if (readings.length < 2) return [];
    return dailySeries(readings, intervals, readings[readings.length - 1].t, n).filter((d) => d.valid).map((d) => ({ a: d.a, key: d.key, v: d.v, f: d.f }));
  }

  /** Plus petit débit (L/h) observé dans chaque tranche de 2 h (colonne) de chaque jour de la semaine (ligne, lundi = 0) sur les `weeks` dernières semaines ; null = aucune mesure. */
  function weeklyMinFlow(intervals, ref, weeks, offsetMin) {
    const off = (offsetMin || 0) * 60e3, from = ref - weeks * 7 * DAY;
    const res = Array.from({ length: 7 }, () => new Array(12).fill(null));
    for (const iv of intervals) {
      const span = iv.t1 - iv.t0;
      if (iv.reset || iv.t1 <= from || iv.t1 > ref || span < MIN_FLOW_SPAN || span > 3 * H) continue;
      const mid = new Date((iv.t0 + iv.t1) / 2 - off), row = (mid.getDay() + 6) % 7, col = Math.floor(mid.getHours() / 2), f = iv.d / (span / H);
      if (res[row][col] === null || f < res[row][col]) res[row][col] = f;
    }
    return res;
  }

  /** Volumes des tranches de 2 h des `days` derniers jours (le plus ancien d'abord) : { a, vals[12], ok } ; vals[k] = null si la tranche n'est pas terminée ou pas mesurée. */
  function slotMatrix(readings, intervals, days, offsetMin) {
    if (readings.length < 2) return [];
    const last = readings[readings.length - 1].t, off = offsetMin || 0, edges = [], dayStarts = [];
    for (let i = days; i >= 0; i--) { const d0 = addDays(startOfDay(last), -i); dayStarts.push(d0); for (let k = 0; k < 12; k++) edges.push(d0 + (off + 120 * k) * 60e3); }
    edges.push(edges[edges.length - 1] + 2 * H);
    const vols = bucketize(intervals, edges), big = intervals.filter((iv) => iv.reset || iv.t1 - iv.t0 > 6 * H), first = readings[0].t;
    return dayStarts.map((a, d) => ({
      a, vals: Array.from({ length: 12 }, (_, k) => { const i = d * 12 + k; return edges[i] < first - 3 * H || edges[i + 1] > last + 1 || big.some((iv) => iv.t1 > edges[i] && iv.t0 < edges[i + 1]) ? null : vols[i]; }),
    }));
  }

  /** Percentile (0..1) d'une liste de nombres (interpolation linéaire) ; null si vide. */
  function percentile(list, q) {
    const a = list.filter((x) => x != null && isFinite(x)).sort((x, y) => x - y);
    if (!a.length) return null;
    const pos = (a.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
    return a[lo] + (a[hi] - a[lo]) * (pos - lo);
  }

  /** Total de chaque mois depuis le premier relevé : { a, key, v, partial } (partial = mois pas entièrement mesuré). */
  function monthlyTotals(readings, intervals) {
    if (readings.length < 2) return [];
    const first = readings[0].t, last = readings[readings.length - 1].t, out = [];
    for (let m0 = startOfMonth(first); m0 <= last; m0 = addMonths(m0, 1)) {
      const m1 = addMonths(m0, 1);
      out.push({ a: m0, key: `${new Date(m0).getFullYear()}-${pad2(new Date(m0).getMonth() + 1)}`, v: total(intervals, Math.max(m0, first), Math.min(m1, last)), partial: m0 < first - 3 * H || m1 > last + 3 * H });
    }
    return out;
  }

  /** Cumul de consommation depuis le 1er janvier de `year`, jour par jour (index 0 = 1er janvier) ; null avant le premier relevé et après le dernier. */
  function yearCumulative(readings, intervals, year) {
    const first = readings.length ? readings[0].t : 0, last = readings.length ? readings[readings.length - 1].t : 0, out = [];
    let cum = 0;
    for (let d = 0; d < 366; d++) {
      const a = new Date(year, 0, 1 + d);
      if (a.getFullYear() !== year) break;
      const a0 = a.getTime(), a1 = addDays(a0, 1);
      if (a1 <= first || a0 >= last) { out.push(null); continue; }
      cum += total(intervals, Math.max(a0, first), Math.min(a1, last)); out.push(cum);
    }
    return out;
  }

  /**
   * Aujourd'hui (depuis minuit jusqu'au dernier relevé) comparé aux mêmes jours de la semaine jusqu'à la même heure, sur les `weeks` dernières semaines.
   * Retourne { value, usual, pct, n, level } (level : 'up' | 'down' | 'same' | 'unknown') ; null s'il n'y a pas assez de relevés.
   */
  function todayVsUsual(readings, intervals, weeks) {
    if (readings.length < 3) return null;
    const last = readings[readings.length - 1].t, first = readings[0].t, a = startOfDay(last), value = total(intervals, a, last), vals = [];
    for (let k = 1; k <= (weeks || 6); k++) {
      const s0 = addDays(a, -7 * k), e0 = addDays(last, -7 * k);
      if (s0 < first - 2 * H) continue;
      if (intervals.some((iv) => iv.t1 > s0 && iv.t0 < e0 && (iv.reset || iv.t1 - iv.t0 > 6 * H))) continue;
      vals.push(total(intervals, s0, e0));
    }
    if (vals.length < 2) return { value, usual: null, pct: null, n: vals.length, level: 'unknown' };
    const usual = vals.reduce((x, y) => x + y, 0) / vals.length, p = usual >= 5 ? (value - usual) / usual * 100 : null;
    return { value, usual, pct: p, n: vals.length, level: p == null ? (value - usual > 10 ? 'up' : 'same') : p > 15 ? 'up' : p < -15 ? 'down' : 'same' };
  }

  /* ---------- Formats (fr-FR) ---------- */

  const nf = (digits) => new Intl.NumberFormat('fr-FR', { maximumFractionDigits: digits, minimumFractionDigits: 0 });
  function fmtVolume(litres) {
    const a = Math.abs(litres);
    if (a >= 10000) return nf(1).format(litres / 1000) + ' m³';
    if (a >= 1000) return nf(2).format(litres / 1000) + ' m³';
    return nf(a < 10 ? 1 : 0).format(litres) + ' L';
  }
  function fmtDuration(ms) {
    const h = ms / H;
    if (h < 1) return Math.max(1, Math.round(ms / 60000)) + ' min';
    if (h < 48) return Math.floor(h) + ' h' + (Math.round((h % 1) * 60) ? ' ' + String(Math.round((h % 1) * 60)).padStart(2, '0') : '');
    return Math.round(h / 24) + ' jours';
  }
  const fmtTime = (ms) => new Date(ms).toLocaleString('fr-FR', { weekday: 'short', hour: '2-digit', minute: '2-digit' });

  /* ---------- Réglages par défaut (communs au navigateur et au Worker) ---------- */

  const DEFAULT_CFG = {
    historyYears: 3,
    refreshMin: 10,
    // Situation du lotissement : maisons habitées (changements annoncés, à partir d'une date), maisons en travaux et événements exceptionnels (piscine, travaux…)
    // pendant lesquels les alertes de consommation sont suspendues et rien n'est appris.
    site: { people: [{ from: '2026-01-01', n: 5 }], works: 4, events: [] },
    // index_eau_1 = voie 0 (genericSensor "0") = eau potable ; index_eau_2 = voie 1 = arrosage ; index en litres
    meters: [
      { id: 'potable', name: 'Eau potable', variable: 'index_eau_1', litresPerUnit: 1, slot: 1, adaptive: true, since: '',
        alerts: { dailyLimitL: 0, monthlyLimitL: 0, maxFlowLph: 1500, leakHours: 0, quietFromH: 0, quietToH: 0, quietMaxL: 0, baseFlowRatio: 2, baseFlowMinLph: 20, spikeRatio: 2, staleHours: 6 } },
      { id: 'arrosage', name: 'Arrosage', variable: 'index_eau_2', litresPerUnit: 1, slot: 2, adaptive: false, since: '',
        alerts: { dailyLimitL: 3000, monthlyLimitL: 0, maxFlowLph: 1500, leakHours: 12, quietFromH: 6, quietToH: 18, quietMaxL: 10, baseFlowRatio: 0, baseFlowMinLph: 0, spikeRatio: 0, staleHours: 6 } },
    ],
  };

  function mergeCfg(saved) {
    if (!saved || typeof saved !== 'object') return JSON.parse(JSON.stringify(DEFAULT_CFG));
    const site = Object.assign({}, DEFAULT_CFG.site, saved.site && typeof saved.site === 'object' ? saved.site : {});
    if (!Array.isArray(site.people) || !site.people.length) site.people = JSON.parse(JSON.stringify(DEFAULT_CFG.site.people));
    if (!Array.isArray(site.events)) site.events = [];
    site.works = Math.max(0, Math.round(Number(site.works) || 0));
    return Object.assign({}, DEFAULT_CFG, saved, {
      site,
      meters: DEFAULT_CFG.meters.map((m, i) => {
        const sm = (saved.meters || [])[i] || {};
        const out = Object.assign({}, m, sm, { alerts: Object.assign({}, m.alerts, sm.alerts) });
        // réglages enregistrés avant les seuils adaptatifs : l'ancien plafond de 4000 L/jour (valeur par défaut d'alors) est abandonné
        if (sm.adaptive === undefined && out.adaptive && out.alerts.dailyLimitL === 4000) out.alerts.dailyLimitL = 0;
        return out;
      }),
    });
  }

  return {
    DEFAULT_CFG, mergeCfg, evaluateMeter, adaptiveAssess, peopleAt, dayKey,
    H, DAY, toReadings, toIntervals, bucketize, estimatedShare, total,
    startOfDay, addDays, startOfMonth, addMonths, startOfYear, addYears, startOfWeek,
    edgesBack, edgesHours, edgesCalendar, edgesRolling, nextExpected, trendVsUsual, summarize, evaluateAlerts, weeklyProfile, heatOffset, calendarProfiles, groupedProfile, monthWeekdayGrid, dailyVolumes, dayStats, weeklyMinFlow, slotMatrix, percentile, monthlyTotals, yearCumulative, todayVsUsual, median,
    fmtVolume, fmtDuration, fmtTime, pct,
  };
});
