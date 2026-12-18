// ==UserScript==
// @name         社区菜园管家（DeepCommunity Farm Helper）
// @namespace    https://github.com/Bhands6/D_Station_Vegetable_Planting_Plugin
// @version      0.14.4
// @description  社区菜园看板与自动打理：三分区地块（露天/温室/茶田）、果园、加工领取、卖菜/订单、邻居帮工。总开关默认关闭。
// @author       Bhands
// @license      MIT
// @homepageURL  https://github.com/Bhands6/D_Station_Vegetable_Planting_Plugin
// @supportURL   https://github.com/Bhands6/D_Station_Vegetable_Planting_Plugin/issues
// @downloadURL  https://raw.githubusercontent.com/Bhands6/D_Station_Vegetable_Planting_Plugin/main/farm-helper.user.js
// @updateURL    https://raw.githubusercontent.com/Bhands6/D_Station_Vegetable_Planting_Plugin/main/farm-helper.user.js
// @match        https://deepcommunity.top/*
// @run-at       document-idle
// @grant        GM_setClipboard
// @grant        unsafeWindow
// ==/UserScript==

/* =========================================================================
 * 社区菜园管家 v0.14.3 —— deepcommunity.top 社区菜园辅助（Tampermonkey）
 *
 * 非官方第三方工具，与 deepcommunity.top 官方无关；自动化可能违反站点规则，
 * 使用风险自负。总开关默认关闭，不勾选不会执行任何自动动作。
 *
 * 设计要点：
 *   1. 动作与接口判据全部对照站点前端源码；同一套接口、同源请求、用页面自己的 token
 *   2. 状态从 GET /api/farm/me 读取；动作响应里的 state 直接合并，没有才回退重拉
 *   3. 熔断只统计网络/5xx；4xx 业务失败（库存不足等）只记日志、不重试、不关总开关
 *   4. 配置/面板状态只写本机 localStorage（fb_ 前缀），无任何数据上传
 *   5. 页面切后台/最小化仍运行（受浏览器 timer 节流，约 1 分钟/轮）；系统睡眠除外
 * ========================================================================= */

(() => {
  'use strict';

  const API = '/api';
  const TAG = '[farm-p2]';
  const VER = '0.14.4';
  const log = (...a) => { try { console.log(TAG, ...a); } catch { /* noop */ } };

  const hasGMClip = typeof GM_setClipboard === 'function';
  const hasUnsafe = typeof unsafeWindow !== 'undefined';

  const STAMINA_MAX = 24;
  const STAMINA_REGEN = 150;

  const LS_POS = 'fb_panel_pos';
  const LS_TAB = 'fb_panel_tab';
  const LS_SEED = 'fb_seed';
  const LS_ITEM = 'fb_item';

  /* ---------------------------- 网络层 ---------------------------- */

  const getToken = () => {
    try { return localStorage.getItem('access_token') || ''; } catch { return ''; }
  };
  const authHeaders = () => {
    const t = getToken();
    return t ? { Authorization: `Bearer ${t}` } : {};
  };

  async function refreshToken() {
    try {
      const r = await fetch(`${API}/auth/refresh`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
      });
      if (!r.ok) return false;
      const j = await r.json();
      if (j && j.access_token) {
        localStorage.setItem('access_token', j.access_token);
        log('token refreshed');
        return true;
      }
    } catch (e) { log('refresh failed', e); }
    return false;
  }

  async function api(method, path, body, params) {
    const url = new URL(API + path, location.origin);
    if (params) for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, v);
    }
    const once = () => fetch(url, {
      method,
      credentials: 'same-origin',
      headers: {
        Accept: 'application/json',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...authHeaders(),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });

    let r = await once();
    if (r.status === 401) {
      if (!(await refreshToken())) throw new Error('401 未登录或登录已过期');
      r = await once();
    }
    if (!r.ok) {
      let detail = '';
      try { const j = await r.json(); detail = j.detail || j.message || ''; } catch { /* noop */ }
      throw new Error(`HTTP ${r.status}${detail ? ' · ' + detail : ''}`);
    }
    return r.json();
  }

  const apiGet = (path, params) => api('GET', path, null, params);
  const apiPost = (path, body) => api('POST', path, body === undefined ? null : body);

  /* ------------------------ 字段结构摘要生成 ------------------------ */

  const SENSITIVE_KEY_RE =
    /^(id|uid|user_?id|owner_?id|author_?id|sender_?id|target_?id|friend_?id|peer_?id|buyer_?id|seller_?id|nick|nickname|display_?name|username|avatar\w*|email|phone|mobile|token|access_token|refresh_token|password|secret|openid|session|ip|ip_addr)$/i;
  const ENUM_LIKE_RE = /^[a-z][a-z0-9_]{1,24}$/i;

  const typeOf = (v) => {
    if (v === null) return 'null';
    if (Array.isArray(v)) return 'array';
    return typeof v;
  };

  function sampleOf(key, v) {
    if (v === null) return null;
    if (SENSITIVE_KEY_RE.test(key || '')) return `<redacted:${typeOf(v)}>`;
    if (typeof v === 'number' || typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      if (v.length <= 24 && ENUM_LIKE_RE.test(v)) return v;
      if (v.length <= 12 && /[\u4e00-\u9fa5]/.test(v)) return v;
      return `<str:${v.length}:${v.slice(0, 3)}…>`;
    }
    return typeof v;
  }

  function uniformMapSignature(obj, keys) {
    if (keys.length <= 14) return null;
    let sig = null;
    for (const k of keys) {
      const e = obj[k];
      let s;
      if (e === null) s = 'null';
      else if (Array.isArray(e)) s = 'array';
      else if (typeof e === 'object') s = 'obj:' + Object.keys(e).sort().join('|');
      else s = 'scalar';
      if (sig === null) sig = s;
      else if (sig !== s) return null;
    }
    return sig;
  }

  function digestObjectList(arr) {
    const keys = new Map();
    const limit = Math.min(arr.length, 60);
    for (let i = 0; i < limit; i++) {
      const el = arr[i];
      if (!el || typeof el !== 'object' || Array.isArray(el)) continue;
      for (const k of Object.keys(el)) {
        const t = typeOf(el[k]);
        const rec = keys.get(k) || { types: new Set(), ex: [], nullCount: 0, keys: new Set() };
        rec.types.add(t);
        if (el[k] === null) rec.nullCount++;
        else if (el[k] && typeof el[k] === 'object' && !Array.isArray(el[k])) {
          Object.keys(el[k]).forEach((kk) => rec.keys.add(kk));
        } else if (rec.ex.length < 3) {
          const s = sampleOf(k, el[k]);
          if (!rec.ex.some((x) => JSON.stringify(x) === JSON.stringify(s))) rec.ex.push(s);
        }
        keys.set(k, rec);
      }
    }
    const out = {};
    for (const k of [...keys.keys()].sort()) {
      const r = keys.get(k);
      out[k] = {
        type: [...r.types].join('|'),
        ...(r.nullCount ? { nullable: `${r.nullCount}/${limit}` } : {}),
        ...(r.keys.size ? { innerKeys: [...r.keys].sort() } : {}),
        sample: r.ex.length === 0 ? null : r.ex.length === 1 ? r.ex[0] : r.ex,
      };
    }
    return { __array__: arr.length, item: out };
  }

  function digest(key, v, depth = 0) {
    if (depth > 6) return '<max-depth>';
    if (v === null || typeof v !== 'object') return sampleOf(key, v);
    if (Array.isArray(v)) {
      if (v.length === 0) return '<empty array>';
      if (v.some((e) => e && typeof e === 'object' && !Array.isArray(e))) return digestObjectList(v);
      const uniq = [];
      for (const e of v) {
        const s = sampleOf(key, e);
        if (!uniq.some((x) => JSON.stringify(x) === JSON.stringify(s))) uniq.push(s);
        if (uniq.length >= 6) break;
      }
      return { __array__: v.length, sample: uniq };
    }
    const keys = Object.keys(v);
    const sig = uniformMapSignature(v, keys);
    if (sig) {
      const sampleKey = keys[0];
      return {
        __map__: keys.length, shape: sig, sampleKey,
        sampleValue: digest(null, v[sampleKey], depth + 1),
        allKeys: keys.slice(0, 90),
        ...(keys.length > 90 ? { truncated: keys.length - 90 } : {}),
      };
    }
    const o = {};
    for (const k of keys.sort()) o[k] = digest(k, v[k], depth + 1);
    return o;
  }

  /* ---------------------------- 工具函数 ---------------------------- */

  let lastState = null;
  let activeTab = 'open';
  let selectedId = null;
  let busy = false;

  const num = (v, fb = 0) => (typeof v === 'number' && isFinite(v) ? v : fb);
  const pad2 = (n) => String(n).padStart(2, '0');

  function fmtDur(sec) {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + 'm' + (s % 60 ? pad2(s % 60) + 's' : '');
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    if (d > 0) return d + 'd' + (h % 24) + 'h';
    return h + 'h' + pad2(m % 60);
  }
  function fmtClock(ts) {
    if (!ts) return '—';
    const d = new Date(ts * 1000);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /* ---------- 地块分区：露天田 0-15 / 温室 16-21 / 茶田 22-29（前端 er 定义） ---------- */
  const CLASS_START = { outdoor: 0, greenhouse: 16, tea: 22 };
  const CLASS_LABEL = { outdoor: '露天田', greenhouse: '温室', tea: '茶田' };
  const plotClassOf = (p) => (p && p.is_tea_field ? 'tea' : p && p.is_greenhouse ? 'greenhouse' : 'outdoor');
  /** 区间内序号，从 1 开始（对应游戏田块编号） */
  const plotNo = (p) => num(p && p.plot_id, 0) - (CLASS_START[plotClassOf(p)] || 0) + 1;

  function plotState(p) {
    const mk = [];
    if (!p || typeof p !== 'object') {
      return { key: 'unknown', icon: '❓', label: '未知', pct: 0, marks: '' };
    }
    const pct = num(p.progress, 0);
    const alive = !p.rotten && p.mutation !== 'evil';

    if (pct < 100 && alive && p.has_bugs) mk.push('🐛');
    if (pct < 100 && alive && p.has_weeds) mk.push('🌿');
    if (pct < 100 && alive && p.crop_id && p.soil_state === 'dry' && !p.is_greenhouse) mk.push('💧');
    if (p.off_season && !p.is_greenhouse) mk.push('❄');
    if (p.trap) mk.push('🪤');
    if (num(p.steal_remaining, 0) > 0) mk.push('👋' + p.steal_remaining);

    let st;
    if (p.mutation === 'evil') st = { key: 'evil', icon: '😈', label: '恶变' };
    else if (p.rotten) st = { key: 'rotten', icon: '🥀', label: p.withered ? '枯萎' : '腐烂' };
    else if (pct >= 100) st = { key: 'ready', icon: '🌾', label: '可收获' };
    else if (p.soil_state === 'dry' && !p.is_greenhouse) st = { key: 'dry', icon: '💧', label: '缺水' };
    else if (p.has_bugs) st = { key: 'bugs', icon: '🐛', label: '虫害' };
    else if (p.has_weeds) st = { key: 'weeds', icon: '🌿', label: '杂草' };
    else if (!p.crop_id) {
      // v3 前端文案：tilled=可播种 / compacted=板结·需翻土 / 其他=待翻土
      st = p.soil_state === 'tilled'
        ? { key: 'empty', icon: '◻', label: '可播种' }
        : p.soil_state === 'compacted'
          ? { key: 'compacted', icon: '🧱', label: '板结' }
          : { key: 'wild', icon: '🪨', label: '待翻土' };
    } else st = { key: 'growing', icon: '🌱', label: '生长' };

    return { ...st, pct, marks: mk.join(' ') };
  }

  const qualityBadge = (q) => q === 'diamond' ? '<span class="q d">钻</span>'
    : q === 'gold' ? '<span class="q g">金</span>' : '';

  function summarize(d) {
    const s = d.state || {};
    const w = d.world || {};
    const plots = Array.isArray(s.plots) ? s.plots : [];
    const exp = num(s.garden_exp, 0);
    const stamina = num(d.stamina, num(s.stamina, 0));
    const at = num(s.stamina_at, num(d.server_time, 0));
    const elapsed = Math.max(0, num(d.server_time, 0) - at);
    return {
      level: Math.floor(exp / 160) + 1, exp, stamina, coins: num(s.garden_coins, 0),
      friend: num(s.friendship_pts, 0),
      nextStamina: stamina >= STAMINA_MAX ? null : Math.max(0, STAMINA_REGEN - (elapsed % STAMINA_REGEN)),
      season: w.season || '—', seasonDay: w.season_day, weather: w.weather || '—',
      day: w.day, unlocked: num(s.unlocked_plots, 0), greenhouse: !!s.has_greenhouse,
      plots, tools: s.tools || {}, jail: d.jail || null, defense: d.defense || null,
      stealDay: num(s.steal_day_count, 0), stealWeek: num(s.steal_week_count, 0),
      caughtDay: num(s.caught_day_count, 0), serverTime: num(d.server_time, 0),
      barn: s.barn || {},
      // v3 新增：仓库改成 storage 批次数组、果园、三种地块上限、订单轮次
      storage: Array.isArray(d.storage) ? d.storage : [],
      orchard: d.orchard || null,
      orderRound: num(s.order_round, 0),
      classCounts: {
        outdoor: num(s.unlocked_plots, 0),
        greenhouse: s.has_greenhouse ? (num(s.greenhouse_plots, 0) || 4) : 0,
        tea: num(s.tea_field_plots, 0) || 3, // 前端：W.tea_field_plots || 3（茶田初始 3 块）
      },
    };
  }

  /* ---------------------------- 动作定义 ---------------------------- */

  const ACTIONS = {
    till: { label: '翻土', note: '耗体力 1-2' },
    plant: { label: '播种', needs: 'seed' },
    water: { label: '浇水' },
    weed: { label: '除草' },
    debug: { label: '除虫' },
    harvest: { label: '收获' },
    fertilize: { label: '用道具', needs: 'item' },
    purify: { label: '净化', note: '消耗净化剂' },
    shovel: { label: '铲除', danger: true, note: '清除未成熟作物，不可撤销' },
    uproot: { label: '铲除邪恶植物', danger: true },
  };

  // 与站点前端一致：肥料按「提质 → 增产 → 堆肥 → 催熟 → 变异」优先
  const FERT_KEYS = ['fertilizer_quality', 'fertilizer_yield', 'compost', 'growth_potion', 'mutation_potion'];
  const TRAP_KEYS = ['chili_trap', 'wither_sticker'];
  // v3 新增药剂（前端 er.slice(1,6)，对应 /plot/action {action:'treat'}）
  const TREAT_KEYS = ['insecticide', 'herbicide', 'acid_spray', 'anti_wilt', 'weather_cover'];

  // 道具中文名（取自站点文案），取不到就退回 id
  const ITEM_NAMES = {
    compost: '有机堆肥',
    fertilizer_yield: '增产肥',
    fertilizer_quality: '提质肥',
    growth_potion: '催熟营养液',
    mutation_potion: '变异营养液',
    chili_trap: '辣椒陷阱',
    wither_sticker: '枯萎贴纸',
    insecticide: '除虫剂',
    herbicide: '除草剂',
    acid_spray: '抗酸雨药剂',
    anti_wilt: '防枯萎药剂',
    weather_cover: '稳候防护罩',
    preservative: '防腐剂',
    dog_battery: '机械狗电池',
    purifier: '净化剂',
    dog_food: '狗粮',
    night_suit: '隐身夜行衣',
    mystery_404: '神秘盲盒种子',
  };

  /** 道具对应的 /plot/action 动作名（前端：药剂 treat / 陷阱 set_trap / 其余 fertilize） */
  function itemActionOf(id) {
    if (TREAT_KEYS.includes(id)) return 'treat';
    if (TRAP_KEYS.includes(id)) return 'set_trap';
    return 'fertilize';
  }

  const POSITIVE = (v) => num(v, 0) > 0;

  /** 种子库存 → 可选列表 */
  function seedList(d) {
    const seeds = (d && d.state && d.state.barn && d.state.barn.seeds) || {};
    return Object.keys(seeds).filter((k) => POSITIVE(seeds[k]))
      .sort((a, b) => seeds[b] - seeds[a])
      .map((k) => ({ id: k, n: seeds[k], name: (d.catalog && d.catalog[k] && d.catalog[k].name) || k }));
  }

  /** 消耗品库存 → 可用于施肥/布陷阱的列表 */
  function itemList(d) {
    const cons = (d && d.state && d.state.barn && d.state.barn.consumables) || {};
    return Object.keys(cons)
      .filter((k) => (FERT_KEYS.includes(k) || TRAP_KEYS.includes(k) || TREAT_KEYS.includes(k)) && POSITIVE(cons[k]))
      .map((k) => ({
        id: k, n: cons[k], name: ITEM_NAMES[k] || k,
        trap: TRAP_KEYS.includes(k), treat: TREAT_KEYS.includes(k),
      }));
  }

  /** 某块地当前可用的道具（与站点前端「道具」列表条件一致） */
  function usableItems(d, p) {
    if (!p || p.rotten || p.mutation === 'evil') return [];
    const all = itemList(d);
    if (p.crop_id) {
      if (num(p.progress, 0) >= 100) return [];
      // 温室不能用防护药剂（前端 disabled: q.is_greenhouse && tr.has(Di)）
      return p.is_greenhouse ? all.filter((x) => !x.treat) : all;
    }
    // 空耕地只能「预先防护」，且仅露天
    if (p.soil_state === 'tilled' && !p.is_greenhouse) return all.filter((x) => x.treat);
    return [];
  }

  /** 判据照抄前端源码，避免「按钮点了报错」 */
  function canDo(a, p, d) {
    if (!p) return false;
    const pct = num(p.progress, 0);
    const alive = !p.rotten && p.mutation !== 'evil';
    switch (a) {
      case 'till':
        return !!p.rotten || !!p.withered || (!p.crop_id && p.soil_state !== 'tilled');
      case 'plant': {
        if (p.crop_id || p.soil_state !== 'tilled') return false;
        const seeds = (((d || {}).state || {}).barn || {}).seeds || {};
        const cls = plotClassOf(p);
        return Object.keys(seeds).some((k) => num(seeds[k], 0) > 0 && seedClassOk(d, k, cls));
      }
      case 'water':
        return !!p.crop_id && p.soil_state === 'dry' && pct < 100 && !p.is_greenhouse && alive;
      case 'weed':
        return !!p.has_weeds && alive;
      case 'debug':
        return !!p.has_bugs && alive;
      case 'harvest':
        return pct >= 100 && !p.rotten && p.mutation !== 'evil';
      case 'fertilize':
        return usableItems(d, p).length > 0;
      case 'purify': {
        const cons = (((d || {}).state || {}).barn || {}).consumables || {};
        return p.mutation === 'evil' && num(cons.purifier, 0) > 0;
      }
      case 'shovel':
        return !!p.crop_id && pct < 100 && alive;
      case 'uproot':
        return p.mutation === 'evil';
      default:
        return false;
    }
  }

  /* ---------------------------- UI ---------------------------- */

  const CSS = `
    :host { all: initial; }
    .wrap { position: fixed; right: 18px; bottom: 18px; z-index: 2147483000;
      font: 12px/1.55 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
      color: #dfe6f0; }
    .card { position: absolute; right: 0; bottom: 54px; width: 380px;
      max-width: calc(100vw - 24px); max-height: 78vh; display: none;
      flex-direction: column; background: #0d1219; border: 1px solid #1d2733;
      border-radius: 12px; box-shadow: 0 18px 50px rgba(0,0,0,.6); overflow: hidden; }
    .card.open { display: flex; }
    header { padding: 9px 12px; background: #111a24; border-bottom: 1px solid #1d2733;
      display: flex; align-items: center; gap: 7px; }
    header b { font-size: 13px; color: #fff; }
    header .badge { font-size: 10px; padding: 1px 6px; border-radius: 999px;
      background: #1b3a2c; color: #6ee7a8; border: 1px solid #245c41; }
    header .x { cursor: pointer; color: #6b7889; padding: 0 5px; font-size: 13px; }
    header .x.rst { margin-left: auto; }
    .body { padding: 10px 12px 12px; overflow: auto; flex: 1 1 auto; min-height: 0; }
    .card .rz { position: absolute; top: 0; width: 16px; height: 16px; opacity: .4;
      touch-action: none; z-index: 2; }
    .card.anchor-right .rz { left: 0; cursor: nwse-resize; }
    .card.anchor-left .rz { right: 0; cursor: nesw-resize; }
    .card .rz::after { content: ''; position: absolute; inset: 4px; border-top: 2px solid #5a7288;
      border-left: 2px solid #5a7288; border-radius: 3px 0 0 0; }
    .card.anchor-left .rz::after { border-left: 0; border-right: 2px solid #5a7288;
      border-radius: 0 3px 0 0; }
    .card .rz:hover { opacity: 1; }
    .ledger { margin-top: 7px; }
    .ledger summary { font-size: 10px; color: #6b7889; cursor: pointer; }
    .ledger .lrow { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 5px; }
    .ledger .lrow span { font-size: 10px; color: #7d8b9b; background: #101821;
      border: 1px solid #1d2733; border-radius: 999px; padding: 1px 7px; }
    .ledger .lrow b { color: #9ff0c3; font-weight: 600; }
    .ledger .lcrop { font-size: 10px; color: #7d8b9b; margin-top: 4px; line-height: 1.5; }
    .kpi { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
    .kpi div { background: #131d27; border: 1px solid #1d2733; border-radius: 8px; padding: 5px 8px; }
    .kpi span { display: block; color: #6b7889; font-size: 10px; }
    .kpi strong { color: #9ff0c3; font-weight: 600; font-size: 13px; }
    .kpi em { font-style: normal; color: #55636f; font-size: 10px; margin-left: 2px; }
    .world { margin: 8px 0 6px; font-size: 11px; color: #8b97a6; }
    .world em { font-style: normal; color: #c9d6e4; }
    .todo { display: flex; flex-wrap: wrap; gap: 5px; margin: 8px 0; }
    .todo span { font-size: 10px; padding: 2px 7px; border-radius: 999px;
      background: #131d27; border: 1px solid #1f2b38; color: #8b97a6; }
    .todo span b { color: #dfe6f0; font-weight: 600; }
    .todo span.hot { border-color: #5b4520; background: #241c0d; color: #f2b13c; }
    .tabs { display: flex; gap: 4px; margin: 8px 0 6px; border-bottom: 1px solid #1a2530; padding-bottom: 6px; }
    .tabs button { flex: 1; padding: 4px 6px; border-radius: 7px; font-size: 11px;
      border: 1px solid #26333f; background: #141b23; color: #8b97a6; cursor: pointer; }
    .tabs button.on { border-color: #245c41; background: #16241c; color: #7ff0b0; }
    .grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 5px;
      max-height: 180px; overflow: auto; align-content: start; }
    .cell { position: relative; display: flex; flex-direction: column;
      border-radius: 7px; border: 1px solid #223040; background: #101821;
      padding: 3px 3px 5px; overflow: hidden; cursor: pointer; }
    .cell:hover { border-color: #3d5a75; }
    .cell.sel { border-color: #6ee7a8; box-shadow: 0 0 0 1px #6ee7a8 inset; }
    .cell .hd { display: flex; align-items: center; gap: 2px; height: 11px; }
    .cell .n { font-size: 7.5px; color: #48586a; }
    .cell .q { font-size: 7.5px; line-height: 9px; border-radius: 3px; padding: 0 2px; }
    .cell .q.g { background: #4a3c10; color: #f2cd6b; }
    .cell .q.d { background: #123243; color: #7ad9ff; }
    .cell .ic { font-size: 13px; line-height: 14px; text-align: center; }
    .cell .lb { font-size: 8.5px; line-height: 11px; color: #7d8b9b; text-align: center;
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .cell .mk { font-size: 7.5px; line-height: 9px; height: 9px; text-align: center;
      letter-spacing: -0.5px; white-space: nowrap; overflow: hidden; }
    .cell .bar2 { height: 3px; border-radius: 2px; background: #1b2733; margin-top: 2px; }
    .cell .fill { height: 3px; border-radius: 2px; background: #3f8f63; }
    .cell[data-k=ready] { border-color: #6d5a1f; background: #22200f; }
    .cell[data-k=ready] .lb { color: #f2cd6b; }
    .cell[data-k=ready] .fill { background: #c9a227; }
    .cell[data-k=dry] { border-color: #1f4a63; background: #0e1b22; }
    .cell[data-k=dry] .lb { color: #6fc3e8; }
    .cell[data-k=dry] .fill { background: #3a7fa8; }
    .cell[data-k=bugs] { border-color: #63352b; background: #1f1210; }
    .cell[data-k=bugs] .lb { color: #e08a72; }
    .cell[data-k=bugs] .fill { background: #a85a3a; }
    .cell[data-k=weeds] { border-color: #2f5232; background: #101a12; }
    .cell[data-k=weeds] .lb { color: #86c98b; }
    .cell[data-k=rotten] { border-color: #4a3c2a; background: #191410; }
    .cell[data-k=rotten] .lb { color: #b09a7c; }
    .cell[data-k=rotten] .fill { background: #6b5b45; }
    .cell[data-k=compacted] { border-color: #5a4a2e; background: #191510; }
    .cell[data-k=compacted] .lb { color: #c9a56a; }
    .cell[data-k=evil] { border-color: #5c2a5c; background: #1a101a; }
    .cell[data-k=evil] .lb { color: #d18fd1; }
    .cell[data-k=empty] { border-style: dashed; }
    .cell[data-k=wild] { opacity: .5; }
    .sel-bar { margin-top: 9px; padding: 8px 9px; border-radius: 9px;
      background: #111a24; border: 1px solid #1d2733; }
    .sel-bar .t { font-size: 11px; color: #c9d6e4; margin-bottom: 6px; }
    .sel-bar .t em { font-style: normal; color: #6b7889; }
    .sel-bar .empty { font-size: 10px; color: #55636f; }
    .acts { display: flex; flex-wrap: wrap; gap: 5px; }
    .acts button { flex: 0 0 auto; padding: 5px 9px; border-radius: 7px; cursor: pointer;
      border: 1px solid #245c41; background: #16241c; color: #7ff0b0; font-size: 11px; }
    .acts button:hover { background: #1c2f24; }
    .acts button:disabled { opacity: .4; cursor: not-allowed; }
    .acts button.danger { border-color: #5c2f2f; background: #211313; color: #e08a72; }
    .pick { display: flex; gap: 6px; align-items: center; margin-top: 6px; font-size: 10px; color: #6b7889; }
    select { flex: 1; background: #0b1117; color: #9db4c9; border: 1px solid #26333f;
      border-radius: 6px; padding: 4px 6px; font-size: 10px; }
    .row { display: flex; gap: 5px; margin: 7px 0 0; }
    .row.tight button { padding: 5px 3px; font-size: 10px; }
    .auto { margin-top: 9px; padding: 8px 9px; border-radius: 9px;
      background: #111a24; border: 1px solid #1d2733; }
    .auto .hd2 { display: flex; align-items: center; gap: 6px; }
    .auto .hd2 label { font-size: 11px; color: #c9d6e4; cursor: pointer; display: flex; align-items: center; gap: 4px; }
    .auto input[type=checkbox] { accent-color: #3f8f63; width: 12px; height: 12px; margin: 0; }
    .auto .dot { width: 6px; height: 6px; border-radius: 50%; background: #3a4652; margin-left: auto; }
    .auto .dot.on { background: #6ee7a8; box-shadow: 0 0 6px #6ee7a8; }
    .auto .sws { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 7px; }
    .auto .sws label { font-size: 10px; color: #8b97a6; display: flex; align-items: center; gap: 3px; cursor: pointer; }
    .auto select.mini { width: auto; flex: 0 0 auto; padding: 1px 2px; font-size: 9px;
      border-radius: 5px; background: #0b1117; color: #9db4c9; border: 1px solid #26333f; }
    .auto .eng { margin-top: 6px; font-size: 10px; color: #55636f; }
    .auto .eng b { color: #8b97a6; font-weight: 400; }
    .auto .eng .run { color: #6ee7a8; }
    .auto .pickrow { display: flex; align-items: center; gap: 5px; margin-top: 6px; }
    .auto .pickrow > span { font-size: 10px; color: #8b97a6; flex: 0 0 auto; }
    .auto .pickrow select.mini { flex: 1 1 auto; min-width: 0; }
    .auto .pickrow input.time { flex: 0 0 auto; width: 60px; padding: 1px 2px; font-size: 9px;
      border-radius: 5px; background: #0b1117; color: #9db4c9; border: 1px solid #26333f; }
    .auto .pickrow label { font-size: 10px; color: #8b97a6; display: flex; align-items: center;
      gap: 3px; cursor: pointer; flex: 0 0 auto; }
    button.act { flex: 1; padding: 7px 8px; border-radius: 8px; cursor: pointer;
      border: 1px solid #245c41; background: #16241c; color: #7ff0b0; font-size: 11px; }
    button.act:hover { background: #1c2f24; }
    button.act:disabled { opacity: .45; cursor: not-allowed; }
    button.act.ghost { border-color: #26333f; background: #141b23; color: #8b97a6; }
    #out { width: 100%; min-height: 110px; max-height: 30vh; resize: vertical;
      background: #080c11; color: #9db4c9; border: 1px solid #1d2733; border-radius: 8px;
      padding: 8px; font: 11px/1.5 Consolas, Menlo, monospace; box-sizing: border-box; }
    .log { margin-top: 7px; max-height: 58px; overflow: auto; color: #5d6b7c;
      font: 10px/1.45 Consolas, Menlo, monospace; border-top: 1px dashed #1d2733; padding-top: 5px; }
    .log i { color: #6ee7a8; font-style: normal; }
    .log b { color: #9db4c9; font-weight: 400; }
    .err { color: #f08080; }
    .ok { color: #6ee7a8; }
    .hint { color: #55636f; font-size: 10px; margin: 4px 0 0; }
    details { margin-top: 8px; }
    summary { font-size: 10px; color: #6b7889; cursor: pointer; }
    .ball { width: 46px; height: 46px; border-radius: 50%; border: 1px solid rgba(120,255,180,.35);
      background: radial-gradient(circle at 30% 25%, #183a2a, #0b1210);
      color: #6ee7a8; font-size: 20px; cursor: grab; box-shadow: 0 6px 22px rgba(0,0,0,.55);
      display: grid; place-items: center; padding: 0; position: relative;
      touch-action: none; user-select: none; }
    .ball.drag { cursor: grabbing; transform: scale(1.06); }
    .ball.run { animation: fbpulse 2.4s ease-in-out infinite; border-color: rgba(110,231,168,.75); }
    @keyframes fbpulse {
      0%, 100% { box-shadow: 0 0 0 1px rgba(110,231,168,.10), 0 6px 22px rgba(0,0,0,.55); }
      50% { box-shadow: 0 0 0 5px rgba(110,231,168,.22), 0 6px 22px rgba(0,0,0,.55); }
    }
    .ball i { position: absolute; top: -3px; right: -3px; min-width: 16px; height: 16px;
      border-radius: 8px; background: #f2b13c; color: #241a05; font: 700 10px/16px sans-serif;
      font-style: normal; text-align: center; padding: 0 3px; display: none; }
    .ball i.on { display: block; }
    .toast { position: absolute; right: 0; bottom: 100%; margin-bottom: 8px; width: 100%;
      background: #16241c; border: 1px solid #245c41; color: #7ff0b0; font-size: 11px;
      padding: 6px 9px; border-radius: 8px; text-align: center; box-sizing: border-box;
      opacity: 0; transition: opacity .18s; pointer-events: none;
      box-shadow: 0 8px 24px rgba(0,0,0,.5); }
    .toast.on { opacity: 1; }
    .toast.err { background: #211313; border-color: #5c2f2f; color: #e08a72; }
  `;

  let root, card, outEl, logEl, kpiEl, worldEl, todoEl, gridEl, tabsEl, selEl, cfgEl, ledgerEl, ballEl, wrapEl;

  function setLog(html) {
    if (!logEl) return;
    const t = new Date().toTimeString().slice(0, 8);
    const line = document.createElement('div');
    line.innerHTML = `<i>${t}</i> ${html}`;
    logEl.prepend(line);
    while (logEl.childElementCount > 60) logEl.lastElementChild.remove();
  }

  let toastTimer = null;
  function showToast(msg, isErr) {
    const el = wrapEl && wrapEl.querySelector('.toast');
    if (!el) return;
    el.textContent = msg;
    el.classList.toggle('err', !!isErr);
    el.classList.add('on');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('on'), 4200);
  }

  /* ---------------------------- 渲染 ---------------------------- */

  function cellHtml(p, d) {
    const st = plotState(p);
    const cat = d.catalog && p.crop_id ? d.catalog[p.crop_id] : null;
    const name = cat ? cat.name : (p.crop_id || '');
    const label = (st.key === 'growing' || st.key === 'dry' || st.key === 'ready')
      ? (name || st.label) : st.label;

    const now = num(d.server_time, Math.floor(Date.now() / 1000));
    let sub = '';
    const readyAt = num(p.ready_at, 0);
    if (readyAt > now && (st.key === 'growing' || st.key === 'dry')) sub = fmtDur(readyAt - now);

    const tip = [
      '#' + p.plot_id + '（' + CLASS_LABEL[plotClassOf(p)] + ' ' + plotNo(p) + '）', name || '空地', st.label,
      p.progress != null ? '进度 ' + p.progress + '%' : '',
      p.gross_yield ? '预计产量 ' + p.gross_yield : '',
      CLASS_LABEL[plotClassOf(p)],
      p.off_season ? '反季 −25%' : '',
      p.fertilizer ? '肥 ' + p.fertilizer : '',
      p.mutation ? '变异 ' + p.mutation : '',
      p.trap ? '陷阱 ' + p.trap : '',
      num(p.steal_remaining, 0) > 0 ? '可被偷 ' + p.steal_remaining + ' 份' : '',
      readyAt ? '成熟 ' + fmtClock(readyAt) : '',
    ].filter(Boolean).join(' · ');

    return `<div class="cell${selectedId === p.plot_id ? ' sel' : ''}" data-k="${st.key}" data-id="${p.plot_id}" title="${tip}">
      <div class="hd"><span class="n">${plotNo(p)}</span>${qualityBadge(p.quality || p.base_quality)}</div>
      <div class="ic">${st.icon}</div>
      <div class="lb">${label || '—'}</div>
      <div class="mk">${st.marks || sub || '&nbsp;'}</div>
      <div class="bar2"><div class="fill" style="width:${Math.max(0, Math.min(100, st.pct))}%"></div></div>
    </div>`;
  }

  function renderActions(d) {
    const m = summarize(d);
    const p = m.plots.find((x) => x.plot_id === selectedId);
    if (!p) {
      selEl.innerHTML = '<div class="empty">点上面任意地块，这里会出现可执行的动作</div>';
      return;
    }
    const st = plotState(p);
    const cat = d.catalog && p.crop_id ? d.catalog[p.crop_id] : null;
    const name = cat ? cat.name : (p.crop_id ? p.crop_id : '空地');

    const avail = Object.keys(ACTIONS).filter((a) => canDo(a, p, d));
    const btns = avail.length
      ? avail.map((a) => {
        const A = ACTIONS[a];
        return `<button data-a="${a}" class="${A.danger ? 'danger' : ''}" title="${A.note || ''}">${A.label}</button>`;
      }).join('')
      : '<span class="empty">这块地当前没有可执行动作</span>';

    const seeds = seedList(d).filter((x) => seedClassOk(d, x.id, plotClassOf(p)));
    const items = avail.includes('fertilize') ? usableItems(d, p) : [];
    const seedPick = seeds.length
      ? `<div class="pick"><span>种子</span><select data-pick="seed">${seeds
        .map((s) => `<option value="${s.id}"${s.id === getSeed() ? ' selected' : ''}>${s.name} ×${s.n}</option>`)
        .join('')}</select></div>` : '';
    const itemPick = items.length
      ? `<div class="pick"><span>道具</span><select data-pick="item">${items
        .map((s) => `<option value="${s.id}"${s.id === getItem() ? ' selected' : ''}>${s.name} ×${s.n}${s.trap ? ' (陷阱)' : s.treat ? ' (防护)' : ''}</option>`)
        .join('')}</select></div>` : '';

    selEl.innerHTML = `
      <div class="t">#${plotNo(p)} ${name}
        <em>· ${CLASS_LABEL[plotClassOf(p)]} · ${st.label} ${p.progress != null ? p.progress + '%' : ''}
        ${p.off_season ? '· 反季' : ''}</em></div>
      <div class="acts">${btns}</div>
      ${avail.includes('plant') ? seedPick : ''}
      ${avail.includes('fertilize') ? itemPick : ''}`;

    selEl.querySelectorAll('button[data-a]').forEach((b) => {
      b.onclick = () => doAction(p.plot_id, b.dataset.a);
    });
    selEl.querySelectorAll('select[data-pick]').forEach((s) => {
      s.onchange = () => {
        if (s.dataset.pick === 'seed') setSeed(s.value); else setItem(s.value);
      };
    });
  }

  /** 本次运行的详细清单 */
  function renderLedger() {
    if (!ledgerEl) return;
    const cat = (lastState && lastState.catalog) || {};
    const nm = (c) => (cat[c] && cat[c].name) || c;
    const A = stat.byAbs || {};
    const rows = [
      ['播种', A.plant || 0], ['浇水', A.water || 0], ['除草', A.weed || 0],
      ['除虫', A.debug || 0], ['收获', stat.harvestRounds], ['施肥', A.fertilize || 0],
      ['翻土', A.till || 0], ['买种', A.buy || 0], ['交单', A.order || 0],
      ['果园', (A['orchard-harvest'] || 0) + (A['orchard-prune'] || 0)],
      ['加工', A.workshop || 0], ['爷爷', A.grandpa || 0],
      ['帮工', stat.help], ['偷菜', stat.steal],
    ];
    const crops = Object.keys(stat.byCrop || {})
      .sort((a, b) => stat.byCrop[b] - stat.byCrop[a])
      .map((c) => `${nm(c)}×${stat.byCrop[c]}`).join('、');

    const extra = [];
    if (stat.units) extra.push(`<span>收获 <b>${stat.units}</b> 份</span>`);
    if (stat.soldUnits) extra.push(`<span>卖出 <b>${stat.soldUnits}</b> 份 / ${stat.soldKinds} 种</span>`);
    if (stat.soldCoins) extra.push(`<span>卖菜收入 <b>+${stat.soldCoins}</b></span>`);
    if (stat.softFails) extra.push(`<span>业务失败 <b>${stat.softFails}</b></span>`);
    if (stat.fail) extra.push(`<span>网络失败 <b>${stat.fail}</b></span>`);

    ledgerEl.innerHTML =
      `<div class="lrow">${rows.filter(([, v]) => v > 0)
        .map(([k, v]) => `<span>${k} <b>${v}</b></span>`).join('') || '<span>还没有动作</span>'}</div>`
      + (crops ? `<div class="lcrop">种过：${crops}</div>` : '')
      + (extra.length ? `<div class="lrow">${extra.join('')}</div>` : '');
  }

  function renderCfg() {
    if (!cfgEl) return;
    cfgEl.querySelectorAll('input[data-c]').forEach((i) => {
      const k = i.dataset.c;
      i.checked = k === 'master' ? !!cfg.master : !!cfg[k];
    });
    const badge = wrapEl && wrapEl.querySelector('header .badge');
    if (badge) badge.textContent = cfg.master ? `自动中 · v${VER}` : `手动 · v${VER}`;
    cfgEl.querySelectorAll('select[data-cfg]').forEach((s) => {
      s.value = String(cfg[s.dataset.cfg]);
    });
    cfgEl.querySelectorAll('input[data-cfg]').forEach((i) => {
      i.value = String(cfg[i.dataset.cfg] || '');
    });
    const dot = cfgEl.querySelector('.dot');
    if (dot) dot.classList.toggle('on', !!cfg.master);
    const box = cfgEl.querySelector('.eng');
    if (!box) return;
    if (!cfg.master) {
      box.innerHTML = '<b>未运行</b> · 勾上「自动运行」才开始，随时可关'
        + (stat.ok + stat.fail ? ` · 本会话 成功 ${stat.ok} / 失败 ${stat.fail}` : '');
    } else {
      const secs = eng.nextAt ? Math.max(0, Math.round((eng.nextAt - Date.now()) / 1000)) : 0;
      box.innerHTML = `<span class="run">● 运行中</span> · 第 ${eng.rounds} 轮 · 待办 ${eng.pending} · 下一轮 ${secs}s`
        + ` · 成功 ${stat.ok}/失败 ${stat.fail}`
        + (stat.units ? ` · 收 ${stat.units} 份` : '')
        + (stat.help ? ` · 帮工 ${stat.help}` : '')
        + (stat.steal ? ` · 偷 ${stat.steal}` : '')
        + (eng.reason ? ` · <b>${eng.reason}</b>` : '');
    }
    if (ballEl) ballEl.classList.toggle('run', !!cfg.master);
  }

  /** 种植下拉框：当季作物 + 仓库里有但反季的（标出仅温室可用） */
  let cropSig = '';
  function fillCropOptions(d) {
    if (!cfgEl || !d) return;
    const sel = cfgEl.querySelector('select[data-cfg="plantCrop"]');
    if (!sel) return;
    const cat = d.catalog || {};
    const seeds = ((d.state || {}).barn || {}).seeds || {};
    const season = (d.world || {}).season;
    const ids = Object.keys(cat);
    const sig = `${season}|${cfg.plantCrop}|` + ids.map((k) => k + ':' + num(seeds[k], 0)).join(',');
    if (sig === cropSig) return;
    cropSig = sig;

    const mk = (k, tag) => `<option value="${k}">${cat[k].name || k}`
      + `${num(seeds[k], 0) > 0 ? ` · 存${seeds[k]}` : ' · 无'}${tag || ''}</option>`;

    const byStock = (a, b) => num(seeds[b], 0) - num(seeds[a], 0)
      || (cat[a].name || '').localeCompare(cat[b].name || '');
    const teaIds = ids.filter((k) => cat[k].tea);
    const nonTea = ids.filter((k) => !cat[k].tea);
    const inSeason = nonTea.filter((k) => cat[k].season === season).sort(byStock);
    const offSeason = nonTea.filter((k) => cat[k].season !== season).sort(byStock);

    const opts = ['<option value="">自动 · 按性价比挑当季</option>'];
    inSeason.forEach((k) => opts.push(mk(k)));
    // 反季作物游戏里是可以种的，只是 −25% 且可能枯萎；温室无惩罚 —— 全部列出来让人自己选
    if (offSeason.length) {
      opts.push('<option disabled>── 反季 · 露天 −25% 且可能枯萎 · 温室无惩罚 ──</option>');
      offSeason.forEach((k) => opts.push(mk(k, ' · 反季')));
    }
    if (teaIds.length) {
      opts.push('<option disabled>── 茶种 · 只能种在茶田 ──</option>');
      teaIds.sort(byStock).forEach((k) => opts.push(mk(k, ' · 茶')));
    }
    sel.innerHTML = opts.join('');
    sel.value = cfg.plantCrop || '';
    if (sel.value !== (cfg.plantCrop || '')) sel.value = '';
  }

  /** 肥料下拉：列出所有可能用到的肥料并标出库存 */
  const FERT_LIST = [
    ['fertilizer_quality', '提质肥'],
    ['fertilizer_yield', '增产肥'],
    ['compost', '有机堆肥'],
    ['growth_potion', '催熟营养液'],
    ['mutation_potion', '变异营养液'],
  ];
  let fertSig = '';
  function fillFertOptions(d) {
    if (!cfgEl || !d) return;
    const sel = cfgEl.querySelector('select[data-cfg="fertItem"]');
    if (!sel) return;
    const cons = ((d.state || {}).barn || {}).consumables || {};
    const sig = FERT_LIST.map(([k]) => k + ':' + num(cons[k], 0)).join(',') + '|' + cfg.fertItem;
    if (sig === fertSig) return;
    fertSig = sig;
    const opts = ['<option value="">自动 · 提质优先</option>'];
    FERT_LIST.forEach(([k]) => {
      const n = num(cons[k], 0);
      opts.push(`<option value="${k}">${ITEM_NAMES[k] || k}${n > 0 ? ` · 存${n}` : ' · 无'}</option>`);
    });
    sel.innerHTML = opts.join('');
    sel.value = cfg.fertItem || '';
  }

  function render(d) {
    const m = summarize(d);

    kpiEl.innerHTML = [
      ['等级', 'Lv.' + m.level, 'exp ' + m.exp],
      ['体力', m.stamina + '/' + STAMINA_MAX, m.nextStamina == null ? '已满' : '+' + fmtDur(m.nextStamina)],
      ['金币', m.coins, ''],
      ['友谊点', m.friend, ''],
      ['地块', m.unlocked + (m.classCounts.greenhouse ? ' +温' : '') + (m.classCounts.tea ? ' +茶' : ''), ''],
      ['偷/被抓', m.stealDay + '/' + m.caughtDay, '周 ' + m.stealWeek],
    ].map(([k, v, sub]) =>
      `<div><span>${k}</span><strong>${v}</strong>${sub ? '<em>' + sub + '</em>' : ''}</div>`).join('');

    worldEl.innerHTML = `<em>${m.season}</em> 季第 <em>${m.seasonDay ?? '—'}</em> 天 · ${m.weather} · 第 <em>${m.day ?? '—'}</em> 日`
      + (m.jail && m.jail.steal_until && m.jail.steal_until > m.serverTime
        ? ' · <span class="err">偷菜禁闭至 ' + fmtClock(m.jail.steal_until) + '</span>' : '');

    const all = m.plots;
    const cnt = (fn) => all.filter(fn).length;
    const t = {
      ready: cnt((p) => p && p.progress >= 100 && !p.rotten && p.mutation !== 'evil'),
      evil: cnt((p) => p && p.mutation === 'evil'),
      dry: cnt((p) => p && p.crop_id && p.soil_state === 'dry' && p.progress < 100 && !p.is_greenhouse),
      bugs: cnt((p) => p && p.has_bugs && !p.rotten),
      weeds: cnt((p) => p && p.has_weeds && !p.rotten),
      rotten: cnt((p) => p && p.rotten),
      compacted: cnt((p) => p && !p.crop_id && p.soil_state === 'compacted'),
      empty: cnt((p) => p && !p.crop_id),
    };
    todoEl.innerHTML = [
      ['🌾 可收获', t.ready, t.ready > 0],
      ['💧 缺水', t.dry, t.dry > 0],
      ['🐛 虫害', t.bugs, t.bugs > 0],
      ['🌿 杂草', t.weeds, t.weeds > 0],
      ['🥀 枯烂', t.rotten, t.rotten > 0],
      ['🧱 板结', t.compacted, t.compacted > 0],
      ['😈 邪恶植物', t.evil, t.evil > 0],
      ['◻ 空地', t.empty, false],
    ].map(([lb, n, hot]) => `<span class="${hot ? 'hot' : ''}">${lb} <b>${n}</b></span>`).join('');

    const byTab = {
      open: all.filter((p) => plotClassOf(p) === 'outdoor'),
      house: all.filter((p) => plotClassOf(p) === 'greenhouse'),
      tea: all.filter((p) => plotClassOf(p) === 'tea'),
    };
    const TAB_LABEL = { open: '露天田', house: '温室', tea: '茶田' };
    tabsEl.querySelectorAll('button').forEach((b) => {
      const key = b.dataset.tab;
      const list = byTab[key] || [];
      const nReady = list.filter((p) => p && p.progress >= 100 && !p.rotten && p.mutation !== 'evil').length;
      b.classList.toggle('on', key === activeTab);
      b.textContent = (TAB_LABEL[key] || key) + ' ' + list.length + (nReady ? ' ·' + nReady + '熟' : '');
    });

    const list = (byTab[activeTab] || byTab.open).slice()
      .sort((a, b) => num(a.plot_id) - num(b.plot_id));
    gridEl.innerHTML = list.length
      ? list.map((p) => cellHtml(p, d)).join('')
      : '<div class="hint" style="grid-column:1/-1">暂无地块</div>';

    const total = t.ready + t.dry + t.bugs + t.weeds + t.rotten + t.compacted + t.evil;
    const badge = ballEl.querySelector('i');
    badge.textContent = total;
    badge.classList.toggle('on', total > 0);

    renderActions(d);
    fillCropOptions(d);
    fillFertOptions(d);
    renderCfg();
    renderLedger();
  }

  /* ---------------------------- 动作执行 ---------------------------- */

  const getSeed = () => { try { return localStorage.getItem(LS_SEED) || ''; } catch { return ''; } };
  const setSeed = (v) => { try { localStorage.setItem(LS_SEED, v); } catch { /* noop */ } };
  const getItem = () => { try { return localStorage.getItem(LS_ITEM) || ''; } catch { return ''; } };
  const setItem = (v) => { try { localStorage.setItem(LS_ITEM, v); } catch { /* noop */ } };

  /** 用动作响应里的 state 覆盖（形状不对就不动） */
  function absorb(data) {
    if (!data || typeof data !== 'object') return false;
    if (data.state && Array.isArray(data.state.plots)) {
      lastState = { ...lastState, ...data, state: data.state };
      return true;
    }
    if (Array.isArray(data.plots)) {
      lastState = { ...lastState, state: { ...(lastState.state || {}), ...data } };
      return true;
    }
    return false;
  }

  /**
   * 动作后同步两边状态。
   * 关键：站点的 React 状态和我这套面板是两份，站点自己的轮询是 35s/75s。
   * 站点里挂了 document 'visibilitychange' → 强制重新拉 /farm/me 的监听，
   * 所以直接派发一个 visibilitychange 事件，让站点立刻刷新，不用手动 F5。
   */
  function pokePage() {
    try { document.dispatchEvent(new Event('visibilitychange')); } catch { /* noop */ }
    // 兜底：站点自己的「刷新地块」按钮
    try {
      const btn = [...document.querySelectorAll('button')]
        .find((b) => (b.textContent || '').trim() === '刷新地块' && !b.disabled);
      if (btn) btn.click();
    } catch { /* noop */ }
  }

  /** 立刻重绘自己 → 触发站点刷新 → 再确认拉一次 */
  async function syncAfterAction() {
    if (lastState) render(lastState);
    pokePage();
    await new Promise((r) => setTimeout(r, 600));
    try { await fetchState(true); } catch (e) { setLog(`<span class="err">复核失败：${(e && e.message) || e}</span>`); }
  }

  async function doAction(plotId, action) {
    if (busy) { setLog('<span class="err">上一条动作还没返回，稍等</span>'); return; }

    const d = lastState;
    const p = d && d.state && (d.state.plots || []).find((x) => x.plot_id === plotId);
    if (!p) { setLog('<span class="err">地块不存在</span>'); return; }
    if (!canDo(action, p, d)) { setLog('<span class="err">当前状态不允许该动作，已忽略</span>'); return; }

    if (action === 'shovel' && !confirm(`确认铲除 #${plotNo(p)} 的作物（生长 ${num(p.progress, 0)}%）？不可撤销。`)) return;
    if (action === 'uproot' && !confirm('确认铲除这块地的邪恶植物？不可撤销。')) return;

    const body = { action, plot_id: plotId };
    if (action === 'plant') {
      const cls = plotClassOf(p);
      const seeds = seedList(d).filter((x) => seedClassOk(d, x.id, cls));
      const picked = seeds.some((x) => x.id === getSeed()) ? getSeed() : (seeds[0] && seeds[0].id);
      if (!picked) { setLog(`<span class="err">仓库没有可种在${CLASS_LABEL[cls]}的种子</span>`); return; }
      body.crop_id = picked;
    }
    if (action === 'shovel') {
      // 前端：la('shovel', { crop_id, planted_at })；服务端用 planted_at 做并发校验
      body.crop_id = p.crop_id;
      if (p.planted_at != null) body.planted_at = p.planted_at;
    }
    if (action === 'fertilize') {
      const usable = usableItems(d, p);
      const pick = usable.some((x) => x.id === getItem()) ? getItem() : (usable[0] && usable[0].id);
      if (!pick) { setLog('<span class="err">这块地当前没有可用道具</span>'); return; }
      body.item_id = pick;
      body.action = itemActionOf(pick); // 药剂 treat / 陷阱 set_trap / 其余 fertilize
    }

    busy = true;
    card.dataset.busy = '1';
    setLog(`POST /farm/plot/action ${JSON.stringify(body)}`);
    try {
      const data = await apiPost('/farm/plot/action', body);
      const msg = (data && (data.message || data.detail)) || '操作完成';
      setLog(`<span class="ok">✓ ${msg}</span>`);
      if (data && typeof data === 'object') {
        setLog(`　响应键：<b>${Object.keys(data).join(', ') || '(空)'}</b>`);
      }
      if (data && Array.isArray(data.harvest_events) && data.harvest_events.length) {
        const txt = data.harvest_events
          .map((e) => (e.count != null ? `${e.crop_id || ''}×${e.count}` : (e.crop_id || '')))
          .join(', ');
        setLog(`　收获事件：<b>${txt}</b>`);
      }
      absorb(data);
      await syncAfterAction();
    } catch (e) {
      setLog(`<span class="err">✗ ${(e && e.message) || e}</span>`);
    } finally {
      busy = false;
      delete card.dataset.busy;
    }
  }

  async function doBatch(action) {
    if (busy) { setLog('<span class="err">忙</span>'); return; }
    busy = true;
    card.dataset.busy = '1';
    setLog(`POST /farm/plot/batch {"action":"${action}"}`);
    try {
      const data = await apiPost('/farm/plot/batch', { action });
      setLog(`<span class="ok">✓ ${(data && data.message) || '批量完成'}</span>`);
      if (data && typeof data === 'object') {
        setLog(`　响应键：<b>${Object.keys(data).join(', ') || '(空)'}</b>`);
      }
      absorb(data);
      await syncAfterAction();
    } catch (e) {
      setLog(`<span class="err">✗ ${(e && e.message) || e}</span>`);
    } finally {
      busy = false;
      delete card.dataset.busy;
    }
  }

  async function fetchState(quiet) {
    if (!quiet) setLog('GET /api/farm/me …');
    const data = await apiGet('/farm/me');
    lastState = data;
    render(data);
    try { if (hasUnsafe) unsafeWindow.__farmP0State = data; } catch { /* noop */ }
    if (!quiet) setLog('OK 已刷新');
    return data;
  }

  /**
   * 面板跟游戏保持同步：卡片展开且页面可见时每 20s 静默拉一次。
   * 只发 GET，频率比站点自身的 35s/75s 轮询还低，风险可控。
   */
  let refreshTimer = null;
  function startAutoRefresh() {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = setInterval(() => {
      if (document.hidden || busy) return;
      if (!card || !card.classList.contains('open')) return;
      fetchState(true).catch(() => { /* 静默 */ });
    }, 20000);
  }

  /* ---------------------------- 自动引擎 ---------------------------- */

  const CFG_KEY = 'fb_cfg';
  const DEFAULT_CFG = {
    master: false,   // 总开关，默认关
    harvest: true,
    water: true,
    debug: true,
    weed: true,
    batch: true,     // 可批量的用 /plot/batch
    plant: false,    // 播种默认关（要消耗种子）
    plantCrop: '',   // 指定种植的作物 id；空 = 自动挑性价比最高的当季作物
    fertAfterPlant: true, // 播种成功后立刻追加一次施肥
    fertItem: '',    // 指定肥料 id；空 = 自动（提质肥优先）
    sell: false,     // 定时卖仓库作物，默认关
    sellAt: '22:00', // 每天几点卖（本地时间）
    buy: false,      // 自动买种默认关（花金币）
    order: false,    // 自动交订单默认关（会消耗仓库库存）
    help: false,     // 帮邻居打理（零成本拿友谊点），默认关
    steal: false,    // 偷菜默认关（会进监狱/掉名誉）
    stealGuard: 30,  // 邻居防御拦截率超过该值就整户跳过：30 温和 / 50 宽松 / 70 激进
    neighborMax: 12, // 每轮最多「打开」几户（全量扫描不花请求，这里只限制真正访问的户数）
    stealMax: 6,     // 每轮最多偷几份
    fertilize: false,// 施肥默认关（要消耗道具）
    till: true,      // 翻土（含板结/枯烂），耗体力 1–2；默认开 —— 不翻土板结地块永远无法播种
    orchard: true,   // v3 果园：一键采收 + 修枝（默认开）
    workshop: true,  // v3 加工坊：到点一键领取（默认开）
    grandpa: true,   // v3 大爷爷每日奖励（默认开）
    max: 8,          // 每轮动作上限
  };
  const cfg = { ...DEFAULT_CFG };
  function loadCfg() {
    try { Object.assign(cfg, JSON.parse(localStorage.getItem(CFG_KEY) || '{}')); } catch { /* noop */ }
    // 迁移：早期版本默认 neighborMax 是 3/8，会把「全量扫描」死死卡在 3 户
    if (num(cfg.neighborMax, 0) < 8) cfg.neighborMax = 12;
    // 迁移（v0.14.1）：旧版默认 till=false（且板结未纳入翻土），旧配置里会存成 false，
    // 导致板结/枯烂地块永远卡住；一次性打开，之后用户手动关掉不再重置
    try {
      if (!localStorage.getItem('fb_till_migr')) {
        cfg.till = true;
        localStorage.setItem('fb_till_migr', '1');
        saveCfg();
        setLog('已自动开启「翻土」（板结地块需翻土才能播种；可手动关闭）');
      }
    } catch { /* noop */ }
  }
  function saveCfg() {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch { /* noop */ }
  }

  const eng = { timer: null, rounds: 0, fails: 0, pending: 0, nextAt: 0, reason: '' };
  const stat = {
    ok: 0, fail: 0, help: 0, steal: 0, units: 0, lastAt: 0, startAt: 0,
    byAbs: {},      // 动作 -> 次数（plant/water/weed/debug/harvest/fertilize/till/purify…）
    byCrop: {},     // crop_id -> 播种次数
    harvestRounds: 0,
    soldKinds: 0, soldUnits: 0, soldCoins: 0,
    softFails: 0,   // 4xx 业务失败（如库存不足），不计入熔断
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 网络错误 / 5xx / 429 重试一次；4xx 参数错误直接失败，重试没意义 */
  async function postWithRetry(path, body, tries = 2) {
    let last;
    for (let i = 0; i < tries; i++) {
      try { return await apiPost(path, body); }
      catch (e) {
        last = e;
        const msg = String((e && e.message) || '');
        const is4xx = /HTTP 4\d\d/.test(msg) && !/HTTP 429/.test(msg);
        if (is4xx || i === tries - 1) throw e;
        await sleep(800 + Math.random() * 700);
      }
    }
    throw last;
  }

  /** 某类地块能不能种这个作物：茶种只进茶田，普通种不进茶田（对应前端 gi()） */
  function seedClassOk(d, cropId, cls) {
    const c = (d.catalog || {})[cropId] || {};
    return !!c.tea === (cls === 'tea');
  }
  /**
   * 露天要应季；温室 / 茶田不看季节（温室吃反季无惩罚，茶田前端只用 tea 标记筛选）。
   * 站点季节字段可能是「四季」或包含多季的字符串（前端：season==='四季' || season.includes(当前季)）。
   */
  function seedSeasonOk(d, cropId, cls) {
    if (cls !== 'outdoor') return true;
    const c = (d.catalog || {})[cropId] || {};
    const s = c.season;
    if (!s || s === '四季') return true;
    const cur = (d.world || {}).season || '';
    return String(s).includes(cur);
  }

  /** 自动挑种子：该类地块有库存的种子里，按「售价/生长秒数」性价比最高 */
  function bestSeed(d, cls) {
    const seeds = ((d.state || {}).barn || {}).seeds || {};
    const list = Object.keys(seeds)
      .filter((k) => num(seeds[k], 0) > 0)
      .map((k) => ({ id: k, n: seeds[k], cat: (d.catalog || {})[k] || {} }))
      .filter((x) => !!x.cat.tea === (cls === 'tea'))
      .filter((x) => seedSeasonOk(d, x.id, cls));
    if (!list.length) return null;
    const score = (x) => num(x.cat.price, 0) / Math.max(1, num(x.cat.grow_seconds, 1));
    list.sort((a, b) => score(b) - score(a));
    return list[0].id;
  }

  /** 施肥：玩家指定的肥料优先，没指定就按 FERT_KEYS（提质 → 增产 → 堆肥 → 催熟 → 变异） */
  function fertItem(d) {
    const cons = (((d || {}).state || {}).barn || {}).consumables || {};
    if (cfg.fertItem && FERT_KEYS.includes(cfg.fertItem) && num(cons[cfg.fertItem], 0) > 0) return cfg.fertItem;
    for (const k of FERT_KEYS) {
      if (num(cons[k], 0) > 0) return k;
    }
    return null;
  }

  /**
   * 选种：玩家在面板里指定的作物优先（必须与该类地块匹配 + 有库存）。
   * 显式指定时不卡季节（游戏允许反季，只是 −25% 且可能枯萎）。
   */
  function chooseSeed(d, cls) {
    if (cfg.plantCrop) {
      const cat = (d.catalog || {})[cfg.plantCrop];
      if (!cat) return null;
      // 显式指定只作用于匹配的分区：指定茶种就只种茶田，露天/温室保持空着等你自己决定
      if (!seedClassOk(d, cfg.plantCrop, cls)) return null;
      const seeds = ((d.state || {}).barn || {}).seeds || {};
      return num(seeds[cfg.plantCrop], 0) > 0 ? cfg.plantCrop : null;
    }
    return bestSeed(d, cls);
  }

  /** 商店买种：指定作物优先（需匹配该类地块）；否则挑该类地块可种、当季、性价比最高的 */
  function bestBuy(d, cls) {
    const season = (d.world || {}).season;
    const shop = d.shop || {};
    const cat = d.catalog || {};
    const coins = num((d.state || {}).garden_coins, 0);

    if (cfg.plantCrop) {
      const c = cat[cfg.plantCrop];
      const sp = shop[cfg.plantCrop];
      if (c && sp && sp.kind === 'seed' && seedClassOk(d, cfg.plantCrop, cls)
        && num(sp.coins, 0) > 0 && num(sp.coins, 0) * 2 <= coins) {
        return { id: cfg.plantCrop, coins: num(sp.coins, 0), cat: c };
      }
      return null;
    }

    const cands = Object.keys(shop)
      .filter((k) => shop[k] && shop[k].kind === 'seed' && cat[k]
        && seedClassOk(d, k, cls) && seedSeasonOk(d, k, cls))
      .map((k) => ({ id: k, coins: num(shop[k].coins, 0), cat: cat[k] }))
      .filter((x) => x.coins > 0 && x.coins * 2 <= coins)
      .sort((a, b) =>
        num(b.cat.price, 0) / Math.max(1, num(b.cat.grow_seconds, 1))
        - num(a.cat.price, 0) / Math.max(1, num(a.cat.grow_seconds, 1)));
    return cands[0] || null;
  }

  /* ---------------- 仓库（v3）：storage 批次数组 ---------------- */
  const lotsOf = (d) => (d && Array.isArray(d.storage) ? d.storage : []);
  function lotCropId(l) {
    if (!l) return '';
    const it = String(l.item || '');
    // 加工品（前端：kind==='processed' → 直接比 item）；鱼/种子不参与作物订单
    if (l.kind === 'processed') return it;
    if (l.kind === 'fish' || l.kind === 'seed') return '';
    const i = it.lastIndexOf('_');
    return i > 0 ? it.slice(0, i) : it;
  }
  /**
   * 某作物的可用份数。reserveKey = 订单留料键 `${day}:${round}:${index}`：
   * 前端 ba(e, t, n) 的语义 —— 过期排除；reserved 且不是自己这张订单才排除。
   */
  function stockOf(d, crop, reserveKey) {
    const now = num(d.server_time, 0);
    return lotsOf(d)
      .filter((l) => l && l.item && num(l.expires_at, 0) > now)
      .filter((l) => !l.reserved || l.reserved === reserveKey)
      .filter((l) => lotCropId(l) === crop)
      .reduce((s, l) => s + num(l.count, 0), 0);
  }
  /** 普通品质、非巨大份数 —— 决定交订单能否 allow_rare=false（前端 ba(e,t,true)） */
  function normalStockOf(d, crop, reserveKey) {
    const now = num(d.server_time, 0);
    return lotsOf(d)
      .filter((l) => l && num(l.expires_at, 0) > now
        && (!l.reserved || l.reserved === reserveKey))
      .filter((l) => (l.kind === 'processed'
        ? l.item === crop
        : l.item === crop + '_normal' && !l.giant))
      .reduce((s, l) => s + num(l.count, 0), 0);
  }

  /** 能交的订单（库存够且未完成）。body 见前端：{order_id, day, round, earliest, allow_rare} */
  function orderOps(d) {
    const orders = ((d.state || {}).orders) || [];
    const day = num((d.world || {}).day, 0);
    const round = num((d.state || {}).order_round, 0);
    const ops = [];
    orders.forEach((o, i) => {
      if (!o || o.done) return;
      const reserveKey = `${day}:${round}:${i}`; // 前端 _a(t) = day:round:index
      const need = num(o.amount, 0);
      if (stockOf(d, o.crop_id, reserveKey) >= need) {
        ops.push({
          kind: 'order', index: i, allowRare: normalStockOf(d, o.crop_id, reserveKey) < need,
          note: `交订单 ${o.title || ''} ${o.crop_id}×${o.amount}`,
        });
      }
    });
    return ops;
  }

  /**
   * 生成一轮动作清单（纯函数，方便单测）。
   * 全局顺序：收获 > 除虫 > 除草 > 浇水 > 播种 > 清理枯烂
   * 可批量的动作在数量 ≥2 且工具等级够时合并成一次 /plot/batch 请求。
   */
  function planRound(d) {
    const s = d.state || {};
    const plots = Array.isArray(s.plots) ? s.plots : [];
    const tools = s.tools || {};
    const stamina = num(d.stamina, num(s.stamina, 0));
    const ops = [];

    const ready = plots.filter((p) => p.crop_id && num(p.progress, 0) >= 100
      && !p.rotten && p.mutation !== 'evil');
    const bugs = plots.filter((p) => p.has_bugs && !p.rotten && p.mutation !== 'evil');
    const weeds = plots.filter((p) => p.has_weeds && !p.rotten && p.mutation !== 'evil');
    const dry = plots.filter((p) => p.crop_id && p.soil_state === 'dry'
      && num(p.progress, 0) < 100 && !p.is_greenhouse && !p.rotten && p.mutation !== 'evil');
    const empty = plots.filter((p) => !p.crop_id && p.soil_state === 'tilled'
      && !p.rotten && !p.withered && p.mutation !== 'evil');
    const dead = plots.filter((p) => p.rotten || p.withered);
    // v3：收获会累积土壤负担（soil_load /4），满 4 后地块变 compacted 板结；
    // 板结/未翻的空地不翻土就无法播种（前端只认 soil_state === 'tilled' 可种）
    const hard = plots.filter((p) => !p.crop_id && !p.rotten && !p.withered
      && p.mutation !== 'evil' && p.soil_state !== 'tilled');

    if (cfg.harvest && ready.length) {
      if (cfg.batch && ready.length >= 2) ops.push({ kind: 'batch', action: 'harvest', note: `收获 ×${ready.length}` });
      else ready.forEach((p) => ops.push({ kind: 'single', action: 'harvest', plot_id: p.plot_id }));
    }

    if (cfg.debug && bugs.length) {
      if (cfg.batch && bugs.length >= 2 && num(tools.sprayer_level, 0) >= 3) {
        ops.push({ kind: 'batch', action: 'debug', note: `除虫 ×${bugs.length}` });
      } else bugs.forEach((p) => ops.push({ kind: 'single', action: 'debug', plot_id: p.plot_id }));
    }

    if (cfg.weed) weeds.forEach((p) => ops.push({ kind: 'single', action: 'weed', plot_id: p.plot_id }));

    if (cfg.water && dry.length) {
      if (cfg.batch && dry.length >= 2 && num(tools.watering_can_level, 0) >= 3) {
        ops.push({ kind: 'batch', action: 'water', note: `浇水 ×${dry.length}` });
      } else dry.forEach((p) => ops.push({ kind: 'single', action: 'water', plot_id: p.plot_id }));
    }

    if (cfg.plant && empty.length) {
      const byCls = { outdoor: [], greenhouse: [], tea: [] };
      empty.forEach((p) => { const c = plotClassOf(p); (byCls[c] || byCls.outdoor).push(p); });
      const stockOfSeed = (crop) => (crop ? num(((((d.state || {}).barn || {}).seeds) || {})[crop], 0) : 0);

      const plantOp = (p, crop) => {
        const cat = (d.catalog || {})[crop] || {};
        const off = !seedSeasonOk(d, crop, plotClassOf(p));
        return {
          kind: 'single', action: 'plant', plot_id: p.plot_id,
          extra: { crop_id: crop },
          note: `播种 ${CLASS_LABEL[plotClassOf(p)]}${plotNo(p)} ${cat.name || crop}${off ? '（反季 −25%）' : ''}`,
        };
      };

      const buys = new Map();
      const usedSeed = {}; // 露天与温室可能选到同一种子，库存要跨分区扣减
      for (const cls of ['outdoor', 'greenhouse', 'tea']) {
        const list = byCls[cls];
        if (!list.length) continue;
        const seed = chooseSeed(d, cls);
        if (seed) {
          // 按种子库存限流，避免一串「库存不足」
          const avail = Math.max(0, stockOfSeed(seed) - (usedSeed[seed] || 0));
          const n = Math.min(list.length, avail);
          list.slice(0, n).forEach((p) => ops.push(plantOp(p, seed)));
          usedSeed[seed] = (usedSeed[seed] || 0) + n;
        } else if (cfg.buy) {
          const pick = bestBuy(d, cls);
          if (pick) {
            const cur = buys.get(pick.id);
            buys.set(pick.id, { pick, plots: (cur ? cur.plots : 0) + list.length });
          }
        }
      }
      // 同一种子多个分区缺 → 合并成一次买种（前端 Za：amount 固定 1，数量由 fill_empty 决定）
      buys.forEach(({ pick, plots }) => {
        ops.push({
          kind: 'buy', item_id: pick.id, maxUnitPrice: pick.coins,
          note: `买种 ${pick.cat.name || pick.id}（补 ${plots} 块空地）`,
        });
      });
    }

    if (cfg.till && (dead.length || hard.length) && stamina >= 2) {
      // 锄头 ≥3 级每块 1 点体力，否则 2 点（前端文案：1–2 级每块 2 点）
      const hoeCost = num(tools.hoe_level, 1) >= 3 ? 1 : 2;
      const cap = Math.max(0, Math.floor(stamina / hoeCost));
      const seen = new Set();
      const tillQueue = dead.concat(hard).filter((p) => {
        if (seen.has(p.plot_id)) return false;
        seen.add(p.plot_id);
        return true;
      });
      tillQueue.slice(0, cap).forEach((p) => {
        const why = p.soil_state === 'compacted' ? '板结'
          : (p.rotten || p.withered) ? '枯烂' : '待翻土';
        ops.push({ kind: 'single', action: 'till', plot_id: p.plot_id,
          note: `翻土 ${CLASS_LABEL[plotClassOf(p)]}${plotNo(p)} ${why}` });
      });
    }

    if (cfg.fertilize) {
      const it = fertItem(d); // 玩家指定肥料优先；未指定按提质→增产→堆肥→催熟→变异
      if (it) {
        plots.filter((p) => p.crop_id && num(p.progress, 0) < 100
          && !p.rotten && p.mutation !== 'evil' && !p.fertilizer)
          .slice(0, 2)
          .forEach((p) => ops.push({
            kind: 'single', action: 'fertilize', plot_id: p.plot_id, extra: { item_id: it },
            note: `施肥 ${CLASS_LABEL[plotClassOf(p)]}${plotNo(p)}（${ITEM_NAMES[it] || it}）`,
          }));
      }
    }

    if (cfg.order) ops.push(...orderOps(d));

    // 果园（v3）：一键采收 + 修枝
    if (cfg.orchard) {
      const pl = (d.orchard && Array.isArray(d.orchard.plots)) ? d.orchard.plots : [];
      const ready = pl.filter((p) => p && num(p.ready, 0) > 0).length;
      if (ready) ops.push({ kind: 'orchard-harvest', note: `果园采收 ×${ready} 处` });
      pl.map((p, i) => ({ p, i }))
        .filter((x) => x.p && x.p.can_prune && !x.p.pruned_for_next_year)
        .slice(0, 3)
        .forEach((x) => ops.push({ kind: 'orchard-prune', plot_id: x.i, note: `果园修枝 #${x.i + 1}` }));
    }

    // 加工坊（v3）：stations / workshop_slots 里到点的成品一键领取
    if (cfg.workshop) {
      const now = num(d.server_time, 0);
      const ready = [];
      const collect = (arr) => {
        if (Array.isArray(arr)) arr.forEach((x) => { if (x && num(x.finish_at, 0) && num(x.finish_at, 0) <= now) ready.push(x); });
      };
      collect((d.state || {}).workshop_slots);
      Object.values((d.state || {}).stations || {}).forEach(collect);
      if (ready.length) ops.push({ kind: 'workshop', note: `加工领取 ×${ready.length} 批` });
    }

    // 大爷爷每日奖励（grandpa_day !== world.day 表示今天还没领）
    if (cfg.grandpa) {
      const st = d.state || {}; const w = d.world || {};
      if (st.grandpa_day !== w.day) ops.push({ kind: 'grandpa', note: '找大爷爷领今日奖励' });
    }

    return ops;
  }

  function emit(op) {
    const name = op.note || `${ACTIONS[op.action] ? ACTIONS[op.action].label : op.action} #${op.plot_id}`;
    return name;
  }

  /* ---------------------------- 邻居模块（P5） ---------------------------- */

  const nb = { at: 0, last: {} };   // last[uid] = 上次访问时间，用于公平排序
  let nbShownKeys = false;

  /** 偷菜前置检查：只有在开启偷菜时才需要拦（纯帮工不受禁闭影响） */
  function neighborBlocked(d) {
    if (!cfg.steal) return null;
    const now = num(d.server_time, 0);
    if (num((d.jail || {}).steal_until, 0) > now) return `偷菜禁闭至 ${fmtClock(d.jail.steal_until)}`;
    if ((d.reputation || {}).locked) return '名誉锁定';
    return null;
  }

  /**
   * 邻居列表（v3 接口带 offset / has_more 分页）：逐页拉到没有下一页为止。
   * 单页 24 户时只发 1 次 GET；超过一页也不会漏掉后面的邻居。
   */
  async function fetchNeighbors() {
    const all = [];
    const seen = new Set();
    let data = null;
    let offset = 0;
    for (let page = 0; page < 5; page += 1) {
      const res = await apiGet('/farm/neighbors', { offset });
      if (!data) data = res;
      const raw = (res && (res.neighbors || res.items || res.list)) || [];
      if (!Array.isArray(raw) || !raw.length) break;
      let added = 0;
      for (const n of raw) {
        const id = n && (n.id || n.user_id || n.uid);
        if (id && !seen.has(id)) { seen.add(id); all.push(n); added += 1; }
      }
      if (!added || !res.has_more) break;
      const next = num(res.offset, NaN);
      const nextOff = Number.isFinite(next) && next > offset ? next : offset + raw.length;
      if (nextOff <= offset) break;
      offset = nextOff;
    }
    return { data, list: all };
  }

  /**
   * 页面加载后自动探一次邻居列表（只发一个 GET）。
   * 探通 → 说明解析正确，帮工/偷菜直接可用；探不通 → 弹提示让人点「探测邻居」。
   * 目的是消除「必须由用户手动点一个隐藏按钮才能验证」的依赖。
   */
  let nbProbed = false;
  async function autoProbeNeighbors() {
    if (nbProbed) return;
    nbProbed = true;
    try {
      const res = await fetchNeighbors();
      if (res.list.length) {
        setLog(`邻居解析正常 · ${res.list.length} 个`);
        showToast(`邻居 ${res.list.length} 个，帮工/偷菜可用`);
      } else {
        setLog('邻居接口有响应，但没认出邻居数组');
        showToast('邻居结构未识别，请点「探测邻居」导出诊断信息', true);
      }
    } catch (e) {
      setLog(`<span class="err">邻居接口失败：${(e && e.message) || e}</span>`);
      showToast(`邻居接口失败：${(e && e.message) || e}`, true);
    }
  }

  /**
   * 访问邻居并执行一次互动。
   * 注意：访问响应里带的是「别人家的 plots」，绝对不能 absorb 进 lastState，
   * 否则会把自家菜地覆盖成邻居的。这里只取 message。
   */
  async function interact(uid, action, plotId) {
    try {
      const data = await postWithRetry(`/farm/visit/${encodeURIComponent(uid)}/interact`, {
        action, plot_id: plotId,
      });
      setLog(`　${action} #${plotId} · <b>${(data && data.message) || 'ok'}</b>`);
      if (action === 'steal') stat.steal += 1; else stat.help += 1;
      stat.lastAt = Date.now();
      return true;
    } catch (e) {
      stat.fail += 1;
      setLog(`<span class="err">　✗ ${action} #${plotId} · ${(e && e.message) || e}</span>`);
      return false;
    }
  }

  async function neighborPhase(d) {
    const why = neighborBlocked(d);
    if (why) { setLog(`跳过邻居：${why}`); return; }

    let res;
    try { res = await fetchNeighbors(); }
    catch (e) { setLog(`<span class="err">✗ 邻居列表：${(e && e.message) || e}</span>`); return; }

    if (!res.list.length) { setLog('邻居列表为空，或结构未识别（先用「探测邻居」看看）'); return; }

    // 第一次成功解析时，把邻居对象 + 内层 plots/defense 的字段名打进日志
    if (!nbShownKeys && res.list[0]) {
      nbShownKeys = true;
      const n0 = res.list[0];
      const pk = Array.isArray(n0.plots) && n0.plots[0] ? Object.keys(n0.plots[0]).join(',') : '(无)';
      const dk = n0.defense && typeof n0.defense === 'object' ? Object.keys(n0.defense).join(',') : '(无)';
      setLog(`邻居字段：<b>${Object.keys(n0).join(', ')}</b>`);
      setLog(`　plots[0] 字段：<b>${pk}</b>`);
      setLog(`　defense 字段：<b>${dk}</b>`);
    }

    // 摘要里字段很全（progress/can_steal/steal_remaining/soil_state…），
    // 所以「全量扫描」是零请求的 —— 每轮把 24 户全算一遍，不漏任何一户
    const summaryOf = (n) => (Array.isArray(n.plots) ? n.plots.filter((p) => p && typeof p === 'object') : []);
    // 前端 Sr(e)=!rotten && progress===100 && !!can_steal；Cr(e)=缺水可帮浇
    const ripeOf = (n) => summaryOf(n).filter((p) => !p.rotten && num(p.progress, 0) >= 100
      && !!p.can_steal && num(p.steal_remaining, 1) > 0);
    const needyOf = (n) => summaryOf(n).filter((p) => !p.rotten && (p.has_bugs || p.has_weeds
      || (p.crop_id && p.soil_state === 'dry' && num(p.progress, 0) < 100
        && p.mutation !== 'evil' && !p.is_greenhouse)));

    const total = res.list.length;
    const scored = [];
    let ripeTotal = 0;
    for (const n of res.list) {
      const r = ripeOf(n).length;
      const d2 = needyOf(n).length;
      ripeTotal += r;
      const wantS = cfg.steal && r > 0;
      const wantH = cfg.help && d2 > 0;
      // 可偷权重 ×2：偷菜收益远大于帮工
      if (wantS || wantH) scored.push({ n, r, d2, score: r * 2 + d2, uid: n.id || n.user_id || n.uid });
    }
    // 先按「活多」排，活一样多的按上次访问时间早的优先 —— 防止永远是同几户被选中
    scored.sort((a, b) => b.score - a.score || (nb.last[a.uid] || 0) - (nb.last[b.uid] || 0));

    const HELP_MAX = 6;
    const STEAL_MAX = num(cfg.stealMax, 6);
    const OPEN_CAP = num(cfg.neighborMax, 12);
    let helped = 0, stole = 0, opened = 0;

    setLog(`邻居 ${total} 户全扫 · ${scored.length} 户有待办 · 全服可偷 ${ripeTotal} 份`);

    for (const item of scored) {
      if (!cfg.master) break;
      if (stole >= STEAL_MAX && helped >= HELP_MAX) {
        setLog(`　配额已满（偷 ${stole}/${STEAL_MAX} · 帮 ${helped}/${HELP_MAX}）`);
        break;
      }
      if (opened >= OPEN_CAP) {
        setLog(`　达到本轮访问上限 ${OPEN_CAP} 户，剩余 ${scored.length - opened} 户进入下一轮`);
        break;
      }

      const n = item.n;
      const uid = n.id || n.user_id || n.uid;
      if (!uid) continue;
      const nm = n.name || n.nickname || n.display_name || String(uid).slice(0, 6);

      const sum = summaryOf(n);
      opened += 1;
      nb.last[uid] = Date.now();

      let farm;
      try { farm = await apiPost(`/farm/visit/${encodeURIComponent(uid)}/open`); }
      catch (e) {
        setLog(`<span class="err">✗ 打开 ${nm} 失败：${(e && e.message) || e}</span>`);
        continue;
      }

      const plots = (farm && farm.plots) || (farm && farm.state && farm.state.plots) || sum;
      // 站点前端就是从邻居列表项读 defense 的，所以优先用 n.defense
      const def = n.defense || (farm && farm.defense) || {};

      // 帮工：零体力零成本，还能拿友谊点
      if (cfg.help) {
        const needy = plots
          .filter((p) => p && !p.rotten && (p.has_bugs || p.has_weeds
            || (p.crop_id && p.soil_state === 'dry' && num(p.progress, 0) < 100
              && p.mutation !== 'evil' && !p.is_greenhouse)))
          .slice(0, 2);
        for (const p of needy) {
          if (!cfg.master || helped >= HELP_MAX) break;
          const act = p.has_bugs ? 'help_debug' : p.has_weeds ? 'help_weed' : 'help_water';
          if (await interact(uid, act, p.plot_id)) helped += 1;
          await sleep(650 + Math.random() * 550);
        }
      }

      // 偷菜：温和模式 —— 对方有防御就整户跳过，绝不硬闯
      if (cfg.steal && stole < STEAL_MAX) {
        const dogChance = num(def.dog && def.dog.chance, 0);
        // v3 防御支持多名守卫（guards[]，旧版单守卫字段 guard_chance 仍在）
        const guards = Array.isArray(def.guards) ? def.guards : [];
        const guardChance = Math.max(num(def.guard_chance, 0), ...guards.map((g) => num(g && g.chance, 0)));
        const combined = num(def.combined_chance, 0);
        const limit = num(cfg.stealGuard, 30);
        const risky = dogChance >= limit || guardChance >= limit || combined >= limit || !!def.has_traps;
        if (risky) {
          setLog(`　跳过偷菜：${nm} 有防御（狗 ${dogChance}% · 守卫 ${guardChance}%${combined ? ` · 综合 ${combined}%` : ''}${def.has_traps ? ' · 陷阱' : ''}）`);
        } else {
          const ripe = plots
            .filter((p) => p && !p.rotten && num(p.progress, 0) >= 100
              && !!p.can_steal && num(p.steal_remaining, 1) > 0)
            .slice(0, 2);
          if (!ripe.length) setLog(`　${nm} 无成熟可偷`);
          for (const p of ripe) {
            if (!cfg.master || stole >= STEAL_MAX) break;
            const trap = num(p.trap_chance, 0);
            setLog(`　偷 ${nm} #${p.plot_id} · 可偷 ${num(p.steal_remaining, 0)} 份${trap ? ` · 陷阱 ${trap}%` : ''}`);
            if (await interact(uid, 'steal', p.plot_id)) stole += 1;
            await sleep(750 + Math.random() * 650);
          }
        }
      }
      await sleep(400 + Math.random() * 400);
    }

    if (helped || stole) setLog(`<span class="ok">邻居小结：帮工 ${helped} · 偷菜 ${stole}</span>`);
    nb.at = Date.now();
  }

  /* ---------------------------- 定时卖菜 ---------------------------- */

  const LS_SELL_MARK = 'fb_sell_mark';
  const LS_SIZE = 'fb_panel_size';
  const SELL_GRACE_MIN = 10;   // 目标时间之后多少分钟内仍算"到点"
  let sellMark = '';
  let sellMissed = '';
  try { sellMark = localStorage.getItem(LS_SELL_MARK) || ''; } catch { /* noop */ }

  /**
   * 每天到点把仓库里的可售批次全卖掉（v3：storage[] 批次 + sell-batch）。
   * 可售 = count>0 && expires_at>now && !reserved && !bound（同前端 yt）。
   * 先 sell-batch-preview 拿 gross，再 sell-batch 带 min_total=gross 保底成交。
   */
  const SELL_CHUNK = 1000; // 前端 Tt：每笔 sell-batch 最多 1000 个批次
  async function maybeSell(d, force) {
    if (!cfg.sell && !force) return;
    if (!d) return;

    const st = num(d.server_time, Math.floor(Date.now() / 1000));
    const dt = new Date(st * 1000);
    const dayKey = dt.toDateString();

    if (!force) {
      const m = /^(\d{1,2}):(\d{2})$/.exec(String(cfg.sellAt || ''));
      if (!m) return;
      const nowMin = dt.getHours() * 60 + dt.getMinutes();
      const target = Number(m[1]) * 60 + Number(m[2]);
      const since = nowMin - target;      // 距目标时间过去了多少分钟
      // 必须在目标时间【之后 10 分钟窗口内】才卖：
      // 早于目标 → 等；晚于窗口（说明当时脚本没在跑）→ 今天算了，等明天
      if (since < 0) return;
      if (since > SELL_GRACE_MIN) {
        if (sellMissed !== dayKey) {
          sellMissed = dayKey;
          setLog(`定时卖菜：今天 ${cfg.sellAt} 已过（错过窗口），等下一个 ${cfg.sellAt}`);
        }
        return;
      }
      if (sellMark === dayKey) return;
    }

    // v3：仓库改成 storage 批次数组；可售 = 未过期、未留料、未绑定、有剩余份数（同前端 Et）
    const now = num(d.server_time, 0);
    const lots = lotsOf(d).filter((l) => l && num(l.count, 0) > 0
      && num(l.expires_at, 0) > now && !l.reserved && !l.bound);
    if (!lots.length) { if (force) setLog('仓库里没有可卖的批次'); return; }

    const keys = [...new Set(lots.map((l) => l.item))];
    setLog(`<span class="ok">▶ ${force ? '立即' : '定时'}卖菜 · ${keys.length} 种 / ${lots.length} 批</span>`);

    const chunks = [];
    for (let i = 0; i < lots.length; i += SELL_CHUNK) chunks.push(lots.slice(i, i + SELL_CHUNK));
    const coins0 = num((((lastState || d).state || {}).garden_coins), 0);
    let soldLots = 0;

    for (let ci = 0; ci < chunks.length; ci += 1) {
      const chunk = chunks[ci];
      const body = { lots: chunk.map((l) => ({ lot_id: l.id, amount: num(l.count, 0) })) };

      // 先预览拿报价（前端 sell-batch-preview → gross），再带 min_total 成交
      let pv;
      try {
        pv = await postWithRetry('/farm/barn/sell-batch-preview', body);
      } catch (e) {
        setLog(`<span class="err">✗ 卖菜预览失败：${(e && e.message) || e}</span>`);
        break;
      }
      const gross = num(pv && (pv.gross ?? pv.total ?? pv.wallet), 0);
      if (!(gross > 0)) {
        setLog(`<span class="err">卖菜预览没有有效报价，已取消（${JSON.stringify(pv && Object.keys(pv).slice(0, 8))}）</span>`);
        break;
      }
      setLog(`　第 ${ci + 1}/${chunks.length} 批 · 预估 ${gross} · 税 ${num(pv.tax, 0)} · 提存 ${num(pv.reserve, 0)} · 随身 ${num(pv.wallet, 0)}`);

      if (!cfg.master && !force) { setLog('已手动停止卖菜'); break; }
      // 预览成功后再标记当天已触发：预览失败（只读）可在窗口内重试；成交阶段失败当天不再重复卖
      if (!force && sellMark !== dayKey) {
        sellMark = dayKey;
        try { localStorage.setItem(LS_SELL_MARK, dayKey); } catch { /* noop */ }
      }
      try {
        const res = await postWithRetry('/farm/barn/sell-batch', { ...body, min_total: gross });
        setLog(`<span class="ok">✓ 卖菜成功 · ${(res && res.message) || 'ok'}</span>`);
        absorb(res);
        if (lastState) render(lastState);
      } catch (e) {
        setLog(`<span class="err">✗ 卖菜失败：${(e && e.message) || e}</span>`);
        break;
      }
      soldLots += chunk.length;
      await sleep(300);
    }

    if (!soldLots) return;
    try { await fetchState(true); } catch { /* noop */ }
    const gained = num((((lastState || {}).state || {}).garden_coins), 0) - coins0;
    stat.soldKinds += keys.length;
    stat.soldUnits += lots.slice(0, soldLots).reduce((t, l) => t + num(l.count, 0), 0);
    stat.soldCoins += Math.max(0, gained);
    setLog(`<span class="ok">卖菜完成：${keys.length} 种 / ${soldLots} 批${gained ? ` · +${gained} 金币` : ''}</span>`);
    renderLedger();
  }

  /**
   * 执行一个动作。返回 'ok' | 'soft' | 'hard'：
   *   soft = 4xx 业务失败（库存不足、参数不合法、每日上限…）→ 只记录，不熔断
   *   hard = 网络/5xx → 计入熔断计数
   */
  async function autoPost(op) {
    if (busy) return 'hard';
    busy = true;
    try {
      let data;
      if (op.kind === 'batch') data = await postWithRetry('/farm/plot/batch', { action: op.action });
      else if (op.kind === 'buy') {
        // 前端 Za：{item_id, amount: 1, fill_empty: true, max_unit_price} —— fill_empty 时 amount 恒为 1
        data = await postWithRetry('/farm/shop/buy', {
          item_id: op.item_id,
          amount: 1,
          fill_empty: true,
          max_unit_price: op.maxUnitPrice,
        });
      } else if (op.kind === 'order') {
        // 前端 fa(r) = {order_id, day, round}，提交再带 earliest / allow_rare
        const st = lastState || {};
        data = await postWithRetry('/farm/orders/submit', {
          order_id: op.index,
          day: num((st.world || {}).day, 0),
          round: num((st.state || {}).order_round, 0),
          earliest: true,
          allow_rare: !!op.allowRare,
        });
      } else if (op.kind === 'orchard-harvest') {
        data = await postWithRetry('/farm/orchard/harvest-all', {});
      } else if (op.kind === 'orchard-prune') {
        data = await postWithRetry('/farm/orchard/action', { action: 'prune', plot_id: op.plot_id });
      } else if (op.kind === 'workshop') {
        data = await postWithRetry('/farm/workshop/claim-all', {});
      } else if (op.kind === 'grandpa') {
        data = await postWithRetry('/farm/grandpa', {});
      } else {
        data = await postWithRetry('/farm/plot/action', {
          action: op.action, plot_id: op.plot_id, ...(op.extra || {}),
        });
      }
      const msg = (data && (data.message || data.detail)) || 'ok';
      setLog(`<span class="ok">⚙ ${emit(op)}</span> · <b>${msg}</b>`);

      stat.ok += 1;
      stat.lastAt = Date.now();
      const key = op.action || op.kind;
      stat.byAbs[key] = (stat.byAbs[key] || 0) + 1;
      if (op.action === 'plant') {
        const c = (op.extra || {}).crop_id || '?';
        stat.byCrop[c] = (stat.byCrop[c] || 0) + 1;
      }
      if (op.action === 'harvest') {
        stat.harvestRounds += 1;
        const evs = (data && data.harvest_events) || [];
        const got = evs.reduce((t, e) => t + num(e && e.count, 0), 0);
        stat.units += got || (op.kind === 'batch' ? 0 : 1);
      }
      absorb(data);
      if (lastState) render(lastState);
      return 'ok';
    } catch (e) {
      const m = String((e && e.message) || e);
      const soft = /HTTP 4\d\d/.test(m);
      if (soft) stat.softFails += 1; else stat.fail += 1;
      setLog(`<span class="err">✗ ${emit(op)} · ${m}${soft ? '（业务性失败，不计入熔断）' : ''}</span>`);
      return soft ? 'soft' : 'hard';
    } finally {
      busy = false;
    }
  }

  /** 下一轮等待秒数：取所有 next_change_at / ready_at 的最小值，夹在 8–90s */
  function nextWait(d) {
    if (!d || !d.state) return 30;
    const now = num(d.server_time, Math.floor(Date.now() / 1000));
    const cands = [];
    for (const p of d.state.plots || []) {
      const nc = num(p.next_change_at, 0);
      const ra = num(p.ready_at, 0);
      if (nc > now) cands.push(nc);
      if (ra > now && num(p.progress, 0) < 100) cands.push(ra);
    }
    const w = cands.length ? Math.min(...cands) - now + 2 : 45;
    return Math.max(8, Math.min(90, w));
  }

  function schedule(extraWait) {
    if (eng.timer) { clearTimeout(eng.timer); eng.timer = null; }
    if (!cfg.master) { eng.nextAt = 0; renderCfg(); return; }
    const wait = extraWait != null ? extraWait : nextWait(lastState);
    eng.nextAt = Date.now() + wait * 1000;
    eng.timer = setTimeout(() => { runRound('定时'); }, wait * 1000);
    renderCfg();
  }

  async function runRound(reason) {
    if (!cfg.master) { renderCfg(); return; }
    if (busy) { schedule(10); return; }
    // 不再因 document.hidden 暂停：切标签 / 最小化后仍继续跑。
    // 浏览器对后台页 setTimeout 有节流（隐藏 ≥5 分钟后最小约 1 分钟一次），
    // 所以后台节奏会变慢，但不会被掐断；切回来时 visibilitychange 会立刻补一轮。

    eng.reason = reason || '';
    eng.lastRun = Date.now();
    let d;
    try {
      d = await fetchState(true);
    } catch (e) {
      eng.fails += 1;
      setLog(`<span class="err">✗ 拉取状态失败：${(e && e.message) || e}</span>`);
      if (eng.fails >= 3) {
        cfg.master = false; saveCfg(); renderCfg();
        setLog('<span class="err">连续失败 3 次，已自动关闭总开关</span>');
        return;
      }
      schedule(20);
      return;
    }

    const ops = planRound(d);
    eng.pending = ops.length;
    let didTill = false, didHarvest = false, didBuy = false;

    if (!ops.length) {
      eng.reason = '无事可做';
    } else {
      eng.rounds += 1;
      setLog(`<span class="ok">▶ 第 ${eng.rounds} 轮 · ${ops.length} 项</span>`);
      const queue = ops.slice();
      let done = 0;
      while (queue.length) {
        if (!cfg.master) { setLog('已手动停止'); break; }
        if (done >= cfg.max) {
          setLog(`本轮达上限 ${cfg.max}，剩 ${queue.length} 项留待下一轮`);
          break;
        }
        const op = queue.shift();
        const res = await autoPost(op);
        done += 1;
        if (res === 'ok' && op.action === 'till') didTill = true;
        if (res === 'ok' && op.action === 'harvest') didHarvest = true;
        if (res === 'ok' && op.kind === 'buy') didBuy = true;
        if (res === 'ok') eng.fails = 0;
        else if (res === 'hard') {
          eng.fails += 1;
          if (eng.fails >= 3) {
            cfg.master = false; saveCfg(); renderCfg();
            setLog('<span class="err">连续网络/服务端失败 3 次，已自动关闭总开关（4xx 业务失败不算）</span>');
            break;
          }
        }
        // 4xx 业务失败（如种子不够）不熔断、不重试，继续下一项
        if (res === 'soft' && op.action === 'plant') {
          let dropped = 0;
          for (let i = queue.length - 1; i >= 0; i -= 1) {
            if (queue[i].action === 'plant') { queue.splice(i, 1); dropped += 1; }
          }
          if (dropped) setLog(`　种子不足，本轮放弃剩余 ${dropped} 块播种（自动运行继续）`);
        }
        // 播种成功 → 立刻追加一次施肥（插到队首，紧接着做）
        if (res === 'ok' && cfg.fertAfterPlant && op.action === 'plant') {
          const it = fertItem(lastState);
          if (it) {
            queue.unshift({
              kind: 'single', action: 'fertilize', plot_id: op.plot_id,
              extra: { item_id: it }, note: `施肥 #${op.plot_id}（${ITEM_NAMES[it] || it}）`,
            });
          } else {
            setLog('　仓库没有肥料，跳过种后施肥');
          }
        }
        await sleep(650 + Math.random() * 550);
      }
      eng.pending = queue.length;
    }

    // 邻居阶段必须独立于「自家有没有活」——自家菜地在生长期时最容易漏掉这块
    if (!nbProbed) { await autoProbeNeighbors(); }
    if ((cfg.help || cfg.steal) && Date.now() - nb.at > 3 * 60 * 1000) {
      try { await neighborPhase(d); }
      catch (e) { setLog(`<span class="err">✗ 邻居阶段：${(e && e.message) || e}</span>`); }
    }

    try { await fetchState(true); } catch { /* noop */ }
    try { await maybeSell(lastState); } catch (e) { setLog(`<span class="err">✗ 卖菜：${(e && e.message) || e}</span>`); }
    // 翻土/收获/买种之后状态刚变（出现可播种空地或新种子），12s 后立刻补一轮
    schedule(eng.pending > 0 || didTill || didHarvest || didBuy ? 12 : undefined);
  }

  function startEngine() {
    loadCfg();
    renderCfg();
    if (cfg.master) schedule(3);
  }

  function stopEngine() {
    if (eng.timer) { clearTimeout(eng.timer); eng.timer = null; }
    eng.nextAt = 0;
    renderCfg();
  }

  /* ------------------------ 拖动 & 位置记忆 ------------------------ */

  function loadPos() {
    try {
      const o = JSON.parse(localStorage.getItem(LS_POS) || 'null');
      if (o && typeof o.x === 'number' && typeof o.y === 'number') return o;
    } catch { /* noop */ }
    return null;
  }
  function savePos(x, y) {
    try { localStorage.setItem(LS_POS, JSON.stringify({ x, y })); } catch { /* noop */ }
  }
  function applyPos(pos) {
    if (!pos) return;
    const w = 46, h = 46;
    const x = Math.min(Math.max(6, pos.x), window.innerWidth - w - 6);
    const y = Math.min(Math.max(6, pos.y), window.innerHeight - h - 6);
    wrapEl.style.left = x + 'px';
    wrapEl.style.top = y + 'px';
    wrapEl.style.right = 'auto';
    wrapEl.style.bottom = 'auto';

    // 卡片朝向：球在左半边 → 卡片向右展开；在右半边 → 向左展开，避免跑出屏幕
    if (card) {
      const rightHalf = x + w / 2 > window.innerWidth / 2;
      card.style.left = rightHalf ? 'auto' : '0';
      card.style.right = rightHalf ? '0' : 'auto';
      card.classList.toggle('anchor-right', rightHalf);
      card.classList.toggle('anchor-left', !rightHalf);
    }
  }

  function loadSize() {
    try {
      const o = JSON.parse(localStorage.getItem(LS_SIZE) || 'null');
      if (o && o.w > 0 && o.h > 0) return o;
    } catch { /* noop */ }
    return null;
  }
  function applySize(sz) {
    if (!card || !sz) return;
    const w = Math.min(Math.max(300, sz.w), window.innerWidth - 24);
    const h = Math.min(Math.max(240, sz.h), window.innerHeight - 90);
    card.style.width = w + 'px';
    card.style.height = h + 'px';
    card.style.maxHeight = 'none';
  }

  /** 卡片顶角拖拽：右锚定拖左上角、左锚定拖右上角，宽高同时可调 */
  function bindResize() {
    const rz = card && card.querySelector('.rz');
    if (!rz) return;
    rz.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const r = card.getBoundingClientRect();
      const startW = r.width, startH = r.height;
      const sx = e.clientX, sy = e.clientY;
      const anchoredRight = card.classList.contains('anchor-right');
      try { rz.setPointerCapture(e.pointerId); } catch { /* noop */ }

      const onMove = (ev) => {
        const dx = ev.clientX - sx, dy = ev.clientY - sy;
        let w = anchoredRight ? startW - dx : startW + dx;
        let h = startH - dy;
        w = Math.min(Math.max(300, w), window.innerWidth - 24);
        h = Math.min(Math.max(240, h), window.innerHeight - 90);
        card.style.width = w + 'px';
        card.style.height = h + 'px';
        card.style.maxHeight = 'none';
      };
      const onUp = () => {
        rz.removeEventListener('pointermove', onMove);
        rz.removeEventListener('pointerup', onUp);
        try { rz.releasePointerCapture(e.pointerId); } catch { /* noop */ }
        try {
          localStorage.setItem(LS_SIZE, JSON.stringify({
            w: Math.round(card.getBoundingClientRect().width),
            h: Math.round(card.getBoundingClientRect().height),
          }));
        } catch { /* noop */ }
      };
      rz.addEventListener('pointermove', onMove);
      rz.addEventListener('pointerup', onUp);
    });
  }

  function bindDrag() {
    let dragging = false, moved = false, sx = 0, sy = 0, ox = 0, oy = 0;

    ballEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      dragging = true; moved = false;
      const r = wrapEl.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      try { ballEl.setPointerCapture(e.pointerId); } catch { /* noop */ }
      ballEl.classList.add('drag');
    });
    ballEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!moved && Math.abs(dx) + Math.abs(dy) > 4) moved = true;
      if (moved) applyPos({ x: ox + dx, y: oy + dy });
    });
    ballEl.addEventListener('pointerup', (e) => {
      if (!dragging) return;
      dragging = false;
      ballEl.classList.remove('drag');
      try { ballEl.releasePointerCapture(e.pointerId); } catch { /* noop */ }
      if (moved) {
        const r = wrapEl.getBoundingClientRect();
        savePos(Math.round(r.left), Math.round(r.top));
      } else {
        card.classList.toggle('open');
      }
    });
  }

  /* ---------------------------- 组装 ---------------------------- */

  function buildPanel() {
    if (document.getElementById('farm-p0-root')) return;

    root = document.createElement('div');
    root.id = 'farm-p0-root';
    const shadow = root.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = CSS;

    wrapEl = document.createElement('div');
    wrapEl.className = 'wrap';
    wrapEl.innerHTML = `
      <button class="ball" title="菜园管家（拖动可移动，点击展开）"><span>🌱</span><i></i></button>
      <div class="toast"></div>
      <div class="card">
        <div class="rz" title="拖动调整大小"></div>
        <header>
          <b>菜园管家</b><span class="badge">手动</span>
          <span class="x rst" data-reset="1" title="重置面板位置">↺</span>
          <span class="x" title="收起">✕</span>
        </header>
        <div class="body">
          <div class="kpi"></div>
          <div class="world"></div>
          <div class="todo"></div>
          <div class="row">
            <button class="act" data-act="refresh">刷新</button>
            <button class="act ghost" data-act="harvestAll">全园收获</button>
            <button class="act ghost" data-act="waterAll">全园浇水</button>
            <button class="act ghost" data-act="debugAll">一键除虫</button>
          </div>
          <div class="row tight">
            <button class="act ghost" data-act="buySeed">买种子</button>
            <button class="act ghost" data-act="submitOrder">交订单</button>
            <button class="act ghost" data-act="probeNb">探测邻居</button>
            <button class="act ghost" data-act="helpOnce">帮工一轮</button>
            <button class="act ghost" data-act="sellNow">立即卖掉</button>
          </div>
          <div class="tabs">
            <button data-tab="open" class="on">露天田</button>
            <button data-tab="house">温室</button>
            <button data-tab="tea">茶田</button>
          </div>
          <div class="grid"></div>
          <div class="sel-bar"></div>
          <div class="auto">
            <div class="hd2">
              <label><input type="checkbox" data-c="master"> 自动运行</label>
              <span class="dot"></span>
            </div>
            <div class="sws">
              <label><input type="checkbox" data-c="harvest">收获</label>
              <label><input type="checkbox" data-c="water">浇水</label>
              <label><input type="checkbox" data-c="debug">除虫</label>
              <label><input type="checkbox" data-c="weed">除草</label>
              <label><input type="checkbox" data-c="batch">批量</label>
              <label><input type="checkbox" data-c="plant">播种</label>
              <label><input type="checkbox" data-c="buy">买种</label>
              <label><input type="checkbox" data-c="order">交单</label>
              <label><input type="checkbox" data-c="help">帮工</label>
              <label><input type="checkbox" data-c="steal">偷菜</label>
              <select class="mini" data-cfg="stealGuard" title="偷菜防御阈值：对方拦截率超此值整户跳过">
                <option value="30">温和</option>
                <option value="50">宽松</option>
                <option value="70">激进</option>
              </select>
              <label><input type="checkbox" data-c="fertilize">施肥</label>
              <label><input type="checkbox" data-c="fertAfterPlant">种后肥</label>
              <label><input type="checkbox" data-c="sell">定时卖</label>
              <label><input type="checkbox" data-c="till">翻土</label>
              <label><input type="checkbox" data-c="orchard">果园</label>
              <label><input type="checkbox" data-c="workshop">加工</label>
              <label><input type="checkbox" data-c="grandpa">爷爷</label>
            </div>
            <div class="pickrow">
              <span>种</span>
              <select class="mini" data-cfg="plantCrop" title="指定要种的作物；自动=按性价比挑当季最优">
                <option value="">自动 · 性价比</option>
              </select>
              <span>肥</span>
              <select class="mini" data-cfg="fertItem" title="指定用哪种肥料；自动=提质肥优先">
                <option value="">自动 · 提质优先</option>
              </select>
              <input class="mini time" type="time" data-cfg="sellAt" title="每天几点卖仓库里的作物">
            </div>
            <div class="eng"></div>
            <details class="ledger">
              <summary>本次运行清单</summary>
              <div class="lbody"></div>
            </details>
          </div>
          <details>
            <summary>结构导出 / 简报</summary>
            <div class="row">
              <button class="act" data-act="digest">复制结构摘要</button>
              <button class="act ghost" data-act="raw">下载原始 JSON</button>
            </div>
            <div class="row">
              <button class="act ghost" data-act="copyLog">复制日志</button>
              <button class="act ghost" data-act="diag">诊断包</button>
            </div>
            <textarea id="out" readonly placeholder="导出结果会出现在这里"></textarea>
            <p class="hint">除动作按钮外，本脚本只发 GET。</p>
          </details>
          <div class="log"></div>
        </div>
      </div>`;

    shadow.append(style, wrapEl);
    (document.body || document.documentElement).appendChild(root);

    card = wrapEl.querySelector('.card');
    outEl = wrapEl.querySelector('#out');
    logEl = wrapEl.querySelector('.log');
    kpiEl = wrapEl.querySelector('.kpi');
    worldEl = wrapEl.querySelector('.world');
    todoEl = wrapEl.querySelector('.todo');
    gridEl = wrapEl.querySelector('.grid');
    tabsEl = wrapEl.querySelector('.tabs');
    selEl = wrapEl.querySelector('.sel-bar');
    cfgEl = wrapEl.querySelector('.auto');
    ledgerEl = wrapEl.querySelector('.ledger .lbody');
    ballEl = wrapEl.querySelector('.ball');

    wrapEl.querySelector('header .x:not(.rst)').onclick = () => card.classList.remove('open');
    wrapEl.querySelector('header .x.rst').onclick = () => {
      try { localStorage.removeItem(LS_POS); } catch { /* noop */ }
      applyPos({ x: 16, y: window.innerHeight - 84 });
      setLog('面板位置已重置到左下角');
    };

    tabsEl.querySelectorAll('button').forEach((b) => {
      b.onclick = () => {
        activeTab = b.dataset.tab;
        try { localStorage.setItem(LS_TAB, activeTab); } catch { /* noop */ }
        if (lastState) render(lastState);
      };
    });

    // 地块点击 → 选中
    gridEl.addEventListener('click', (e) => {
      const cell = e.target.closest('.cell');
      if (!cell) return;
      const id = Number(cell.dataset.id);
      selectedId = selectedId === id ? null : id;
      if (lastState) render(lastState);
    });

    wrapEl.querySelectorAll('button[data-act]').forEach((btn) => {
      btn.onclick = async () => {
        const act = btn.dataset.act;
        try {
          if (act === 'refresh') { btn.disabled = true; await fetchState(); }
          else if (act === 'harvestAll') await doBatch('harvest');
          else if (act === 'waterAll') await doBatch('water');
          else if (act === 'debugAll') await doBatch('debug');
          else if (act === 'buySeed') {
            const d = lastState || (await fetchState());
            // 按当前页签对应的地块类买；该类没了再依次试其他类
            const curTabCls = activeTab === 'house' ? 'greenhouse' : activeTab === 'tea' ? 'tea' : 'outdoor';
            let pick = null, cls = curTabCls;
            for (const c of [curTabCls, 'outdoor', 'greenhouse', 'tea']) {
              pick = bestBuy(d, c); if (pick) { cls = c; break; }
            }
            if (!pick) { setLog('<span class="err">没有买得起的种子（或金币不足两份）</span>'); return; }
            setLog(`POST /farm/shop/buy {"item_id":"${pick.id}","fill_empty":true}（${CLASS_LABEL[cls]}）`);
            const data = await apiPost('/farm/shop/buy', {
              item_id: pick.id, amount: 1, fill_empty: true, max_unit_price: pick.coins,
            });
            setLog(`<span class="ok">✓ ${(data && data.message) || '已购买'}</span>`);
            absorb(data);
            await syncAfterAction();
          } else if (act === 'submitOrder') {
            const d = lastState || (await fetchState());
            const ops = orderOps(d);
            if (!ops.length) { setLog('<span class="err">没有库存够的未完成订单</span>'); return; }
            const op = ops[0];
            const body = {
              order_id: op.index,
              day: num((d.world || {}).day, 0),
              round: num((d.state || {}).order_round, 0),
              earliest: true, allow_rare: !!op.allowRare,
            };
            setLog(`POST /farm/orders/submit ${JSON.stringify(body)}`);
            const data = await apiPost('/farm/orders/submit', body);
            setLog(`<span class="ok">✓ ${(data && data.message) || '已提交'}</span>`);
            absorb(data);
            await syncAfterAction();
          } else if (act === 'sellNow') {
            const d = lastState || (await fetchState());
            await maybeSell(d, true);
          } else if (act === 'probeNb') {
            setLog('GET /farm/neighbors …');
            let res = null, err = null;
            try { res = await fetchNeighbors(); } catch (e) { err = e; }
            const list = (res && res.list) || [];
            const data = (res && res.data) || { error: String((err && err.message) || err) };

            const txt = JSON.stringify({
              _meta: { generatedAt: new Date().toISOString(), script: `farm-helper/${VER}`, what: 'neighbors' },
              ok: !err,
              count: list.length,
              firstItemKeys: list.length ? Object.keys(list[0] || {}) : [],
              topLevelKeys: Object.keys(data || {}),
              ...digest('root', data),
            }, null, 2);

            outEl.value = txt;
            const det = wrapEl.querySelector('details');
            if (det) det.open = true;

            let how = '请手动复制';
            if (hasGMClip) { try { GM_setClipboard(txt, 'text'); how = '已复制'; } catch { /* noop */ } }

            if (err) {
              setLog(`<span class="err">✗ 邻居接口：${(err && err.message) || err}</span>`);
              showToast(`邻居接口失败：${(err && err.message) || err}`, true);
            } else {
              setLog(`邻居导出完成 · ${list.length} 个 · ${how}`);
              showToast(list.length
                ? `邻居 ${list.length} 个，结构${how}`
                : `有响应但没认出邻居数组，结构${how}`, list.length === 0);
            }
          } else if (act === 'helpOnce') {
            const d = lastState || (await fetchState());
            const savedHelp = cfg.help, savedSteal = cfg.steal;
            cfg.help = true; cfg.steal = false; cfg.master = true;
            try { await neighborPhase(d); } finally { cfg.help = savedHelp; cfg.steal = savedSteal; cfg.master = false; }
            renderCfg();
          } else if (act === 'copyLog') {
            const txt = (logEl ? logEl.innerText : '') || '(空)';
            outEl.value = txt;
            if (hasGMClip) { try { GM_setClipboard(txt, 'text'); } catch { /* noop */ } }
            setLog('日志已复制');
          } else if (act === 'diag') {
            const d = lastState || (await fetchState());
            const m = summarize(d);
            const txt = JSON.stringify({
              _meta: { generatedAt: new Date().toISOString(), script: `farm-helper/${VER}`, what: 'diagnostic' },
              cfg: { ...cfg },
              stat: { ...stat },
              eng: { rounds: eng.rounds, fails: eng.fails, pending: eng.pending, reason: eng.reason },
              world: { season: m.season, seasonDay: m.seasonDay, weather: m.weather, day: m.day },
              me: {
                level: m.level, exp: m.exp, stamina: m.stamina, coins: m.coins, friend: m.friend,
                unlocked: m.unlocked, greenhouse: m.greenhouse,
                tools: m.tools, jail: m.jail, defense: m.defense,
              },
              plots: m.plots.map((p) => {
                const st = plotState(p);
                return {
                  id: p.plot_id, crop: p.crop_id, gh: p.is_greenhouse, st: st.key,
                  pct: p.progress, soil: p.soil_state, marks: st.marks,
                  ready: p.ready_at, next: p.next_change_at, steal: p.steal_remaining,
                  quality: p.quality, fert: p.fertilizer, off: p.off_season,
                };
              }),
              log: ((logEl && logEl.innerText) || '').split('\n').slice(0, 40),
            }, null, 2);
            outEl.value = txt;
            if (hasGMClip) { try { GM_setClipboard(txt, 'text'); } catch { /* noop */ } }
            setLog(`诊断包 ${(txt.length / 1024).toFixed(1)}KB 已生成`);
          } else if (act === 'digest') {
            const d = lastState || (await fetchState());
            const txt = JSON.stringify({
              _meta: { generatedAt: new Date().toISOString(), script: `farm-helper/${VER}` },
              ...digest('root', d),
            }, null, 2);
            outEl.value = txt;
            let how = '请手动复制';
            if (hasGMClip) { try { GM_setClipboard(txt, 'text'); how = '已复制'; } catch { /* noop */ } }
            setLog(`摘要 ${(txt.length / 1024).toFixed(1)}KB ${how}`);
          } else if (act === 'raw') {
            const d = lastState || (await fetchState());
            const blob = new Blob([JSON.stringify(d, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `farm-me-${Date.now()}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 3000);
            setLog('原始 JSON 已下载');
          }
        } catch (e) {
          setLog(`<span class="err">${(e && e.message) || e}</span>`);
        } finally {
          btn.disabled = false;
        }
      };
    });

    try { activeTab = localStorage.getItem(LS_TAB) || 'open'; } catch { /* noop */ }
    // 自动开关
    cfgEl.querySelectorAll('input[data-c]').forEach((i) => {
      i.addEventListener('change', () => {
        const k = i.dataset.c;
        cfg[k] = i.checked;
        saveCfg();
        if (k === 'master') {
          if (i.checked) { setLog('<span class="ok">自动已启动（切后台/最小化也会继续，系统睡眠除外）</span>'); schedule(2); }
          else { setLog('自动已停止'); stopEngine(); }
        } else {
          renderCfg();
          if (cfg.master) schedule(2);
        }
      });
    });

    // 从后台切回来时立刻补一轮
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && cfg.master && Date.now() - (eng.lastRun || 0) > 4000) schedule(2);
    });

    // 偷菜防御阈值 / 指定作物 / 指定肥料
    cfgEl.querySelectorAll('select[data-cfg]').forEach((s) => {
      s.addEventListener('change', () => {
        const key = s.dataset.cfg;
        const isStr = key === 'plantCrop' || key === 'fertItem';
        cfg[key] = isStr ? s.value : Number(s.value);
        saveCfg();
        if (key === 'plantCrop') {
          const name = s.value ? (s.options[s.selectedIndex].textContent || s.value) : '自动';
          setLog(`种植作物 → ${name}`);
          if (cfg.master) schedule(2);
        } else if (key === 'fertItem') {
          const name = s.value ? (s.options[s.selectedIndex].textContent || s.value) : '自动（提质优先）';
          setLog(`施肥种类 → ${name}`);
        } else {
          setLog(`偷菜阈值 → ${s.options[s.selectedIndex].text}（防守方拦截率 ≥${s.value}% 就跳过）`);
        }
        renderCfg();
      });
    });

    // 定时卖菜时间
    cfgEl.querySelectorAll('input[data-cfg]').forEach((inp) => {
      inp.addEventListener('change', () => {
        cfg[inp.dataset.cfg] = inp.value;
        saveCfg();
        setLog(`定时卖菜时间 → 每天 ${inp.value}`);
        renderCfg();
      });
    });

    bindDrag();
    bindResize();
    applySize(loadSize());
    // 默认放左下角：站点右侧是「邻居菜地」侧栏，默认放那儿会挡住
    applyPos(loadPos() || { x: 16, y: window.innerHeight - 84 });
    startAutoRefresh();
    startEngine();

    setLog(`v${VER} 已注入 · ${hasGMClip ? 'GM 沙箱' : '页面上下文'} · token ${getToken() ? '有' : '无'}`);
    selEl.innerHTML = '<div class="empty">点任意地块，这里会出现可执行的动作</div>';

    if (new URLSearchParams(location.search).get('tab') === 'farm') {
      card.classList.add('open');
      fetchState()
        .then(() => { setTimeout(() => { autoProbeNeighbors(); }, 2500); })
        .catch((e) => setLog(`<span class="err">${(e && e.message) || e}</span>`));
    } else {
      setLog('就绪（切到菜园标签页后自动抓取）');
    }
  }

  function showFatal(e) {
    log('FATAL', e);
    try {
      const box = document.createElement('div');
      box.textContent = `菜园管家启动失败：${(e && e.message) || e}`;
      box.setAttribute('style',
        'position:fixed;left:12px;bottom:12px;z-index:2147483001;padding:8px 12px;' +
        'background:#2a1216;color:#ff9b9b;border:1px solid #7a2b34;border-radius:8px;' +
        'font:12px/1.5 -apple-system,"Microsoft YaHei",sans-serif;');
      (document.body || document.documentElement).appendChild(box);
    } catch { /* noop */ }
  }

  function boot() {
    try { buildPanel(); log(`v${VER} injected, gm=${hasGMClip}`); } catch (e) { showFatal(e); }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
