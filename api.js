// =====================================================================
// ToDo API 層：畫面（index.html）只透過這裡讀寫資料，不直接碰資料庫。
//   畫面 index.html  →  api.js（本檔）  →  Supabase（登入 /auth/v1、資料 /rest/v1）
// 換 Supabase 專案：改 config.js。
// 換成別種後端：只要改寫本檔，維持下面「對外提供的函式」名稱與資料格式即可，畫面不用動。
//
// 畫面使用的資料格式（JS 物件）與資料表欄位的對照：
//   task : id, title, due(due_date), note, done(is_done), doneAt(done_at), trashed(is_trashed),
//          trashedAt(trashed_at), archivedAt(archived_at), created(created_at), subs[]
//   sub  : id, title, due(due_date), note, done(is_done), doneAt(done_at), sortOrder(sort_order)
//   tier : id, name, max(max_days), color, hideDone(hide_done)
//   label: id, name, color, sortOrder(sort_order)；task.labels = 這個任務掛的標籤 id 陣列（來自 task_labels）
//   task.seriesId(series_id)：屬於哪個重複系列（空白 = 一般任務）
//   series: id, title, note, unit(repeat_unit), weekday, monthDay(month_day), start(start_date), end(end_date),
//           subs[]：{id, title, note, offset(offset_days), sortOrder}，labels[]：標籤 id（來自 series_labels）
//   settings : groupBy(group_by), ui(ui_theme), leadDays(series_lead_days)
// 時間在畫面端一律用毫秒數字（Date.now()），日期用 'YYYY-MM-DD' 字串。
// =====================================================================
(() => {
  const C = window.TODO_CONFIG;
  const BASE = C.projectUrl.replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
  const REST = BASE + '/rest/v1';
  const AUTH = BASE + '/auth/v1';
  const SESSION_KEY = 'todo-session';

  class ApiError extends Error {
    constructor(message, status, code) { super(message); this.status = status; this.code = code; }
    get needsLogin() { return this.status === 401 || this.code === 'no_session'; }
  }

  /* ---------------- 登入狀態（只存登入憑證，不存任何待辦資料） ---------------- */
  const readStored = () => { try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch (e) { return null; } };
  let session = readStored();
  // 同一台電腦開了兩個視窗（例如安裝的 App＋瀏覽器分頁）時，共用同一份登入憑證：
  // 另一個視窗換了新憑證或登出，這裡立刻跟著更新，才不會拿已作廢的舊憑證去換而被整組登出。
  addEventListener('storage', e => { if (e.key === SESSION_KEY || e.key === null) session = readStored(); });
  function setSession(s) {
    session = s;
    try { s ? localStorage.setItem(SESSION_KEY, JSON.stringify(s)) : localStorage.removeItem(SESSION_KEY); } catch (e) {}
  }
  function keepSession(j) {
    setSession({
      access_token: j.access_token,
      refresh_token: j.refresh_token,
      expires_at: j.expires_at || Math.floor(Date.now() / 1000) + (j.expires_in || 3600),
      email: j.user?.email || session?.email || '',
    });
  }

  async function authPost(path, body) {
    let r;
    try {
      r = await fetch(AUTH + path, { method: 'POST', headers: { apikey: C.publishableKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    } catch (e) { throw new ApiError('連不上伺服器，請檢查網路。', 0, 'network'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      const raw = j.error_description || j.msg || j.message || '';
      const msg = /invalid login credentials/i.test(raw) ? '帳號或密碼不正確。' : (raw || `登入失敗（${r.status}）`);
      throw new ApiError(msg, r.status, j.error_code || j.error || 'auth');
    }
    return j;
  }

  let refreshing = null;
  function refresh() {
    if (refreshing) return refreshing;
    // 另一個視窗可能已經換好新憑證：直接沿用，不要拿舊的去換
    const stored = readStored();
    if (stored?.refresh_token && stored.refresh_token !== session?.refresh_token) {
      session = stored;
      if (session.expires_at - 60 >= Date.now() / 1000) return Promise.resolve();
    }
    if (!session?.refresh_token) return Promise.reject(new ApiError('請重新登入。', 401, 'no_session'));
    const used = session.refresh_token;
    refreshing = authPost('/token?grant_type=refresh_token', { refresh_token: used })
      .then(keepSession)
      .catch(e => {
        if (e.status >= 400 && e.status < 500) {
          // 被拒絕時再確認一次：若另一個視窗剛好換好了，就用它的，不要把大家都登出
          const now = readStored();
          if (now?.refresh_token && now.refresh_token !== used) { session = now; return; }
          setSession(null);
          throw new ApiError('登入已過期，請重新登入。', 401, 'no_session');
        }
        // 斷網或伺服器暫時故障：憑證可能仍然有效，不要求重新登入
        throw new ApiError('連不上伺服器，請檢查網路。', e.status || 0, 'network');
      })
      .finally(() => { refreshing = null; });
    return refreshing;
  }
  async function accessToken() {
    if (!session) throw new ApiError('請先登入。', 401, 'no_session');
    if (session.expires_at - 60 < Date.now() / 1000) await refresh();
    return session.access_token;
  }

  /* ---------------- 共用的資料請求 ---------------- */
  async function rest(method, path, { body, prefer, count } = {}, retry = true) {
    const headers = {
      apikey: C.publishableKey,
      Authorization: 'Bearer ' + await accessToken(),
      'Accept-Profile': C.schema,
      'Content-Profile': C.schema,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (prefer || count) headers.Prefer = [prefer, count && 'count=exact'].filter(Boolean).join(',');
    let r;
    try {
      r = await fetch(REST + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) { throw new ApiError('連不上伺服器，請檢查網路。', 0, 'network'); }
    if (r.status === 401 && retry) { await refresh(); return rest(method, path, { body, prefer, count }, false); }
    const text = await r.text();
    let j = null;
    try { j = text ? JSON.parse(text) : null; } catch (e) { j = null; }
    if (!r.ok) {
      let msg = (j && (j.message || j.hint)) || `伺服器錯誤（${r.status}）`;
      if (j?.code === '23505') msg = '有重複的資料（例如兩個層級的天數上限相同）。';
      if (j?.code === '42501') msg = '沒有權限存取資料表，請確認 schema.sql 已執行，且 todo schema 已加入 Exposed schemas。';
      if (j?.code === 'PGRST106') msg = 'todo schema 尚未開放給 API，請到 Supabase 的 API 設定加入 Exposed schemas。';
      if (j?.code === 'PGRST205' || j?.code === '42P01') msg = /label/.test(j?.message || '') ? '找不到標籤資料表，請先在 Supabase 執行 supabase/004_labels.sql。' : '找不到資料表，請先在 Supabase 執行 schema.sql。';
      if ((j?.code === 'PGRST204' || j?.code === '42703') && /archived_at/.test(j?.message || '')) msg = '資料表還沒有「封存」欄位，請先在 Supabase 執行 supabase/003_tasks_archived_at.sql。';
      if (/series/.test(j?.message || '') && ['PGRST205', '42P01', 'PGRST204', '42703', 'PGRST200'].includes(j?.code)) msg = '還沒有重複事項的資料表，請先在 Supabase 執行 supabase/005_recurring.sql。';
      if (j?.code === '23505' && /series/.test(j?.message || '')) msg = '這個重複事項在那一天已經有一筆了。';
      throw new ApiError(msg, r.status, j?.code);
    }
    if (count) { const m = /\/(\d+)$/.exec(r.headers.get('content-range') || ''); return { rows: j || [], total: m ? Number(m[1]) : null }; }
    return j;
  }
  /** 讀取全部資料列：Supabase 每次最多回傳 1000 筆（Max Rows），超過時分批讀到完為止 */
  async function restAll(path) {
    const PAGE = 1000, sep = path.includes('?') ? '&' : '?';
    const all = []; let total = Infinity;
    while (all.length < total) {
      const { rows, total: t } = await rest('GET', `${path}${sep}limit=${PAGE}&offset=${all.length}`, { count: true });
      if (t != null) total = t;
      if (!rows.length) break;
      all.push(...rows);
    }
    return all;
  }
  const inList = ids => 'in.(' + ids.map(encodeURIComponent).join(',') + ')';
  const iso = ms => (ms == null ? null : new Date(ms).toISOString());
  const ms = s => (s == null ? null : Date.parse(s));

  /* ---------------- 欄位對照（畫面格式 ⇄ 資料表） ---------------- */
  const fromSub = r => ({ id: r.id, title: r.title, due: r.due_date, note: r.note ?? '', done: r.is_done, doneAt: ms(r.done_at), sortOrder: r.sort_order });
  const fromTask = r => ({
    id: r.id, title: r.title, due: r.due_date, note: r.note ?? '', done: r.is_done, doneAt: ms(r.done_at),
    trashed: r.is_trashed, trashedAt: ms(r.trashed_at), archivedAt: ms(r.archived_at), created: ms(r.created_at), seriesId: r.series_id ?? null,
    subs: (r.subtasks || []).map(fromSub).sort((a, b) => a.sortOrder - b.sortOrder),
  });
  const fromTier = r => ({ id: r.id, name: r.name, max: r.max_days, color: r.color, hideDone: r.hide_done });
  const fromLabel = r => ({ id: r.id, name: r.name, color: r.color, sortOrder: r.sort_order });
  const fromSeries = r => ({
    id: r.id, title: r.title, note: r.note ?? '', unit: r.repeat_unit, weekday: r.weekday, monthDay: r.month_day,
    start: r.start_date, end: r.end_date, created: ms(r.created_at),
    subs: (r.series_subtasks || []).map(x => ({ id: x.id, title: x.title, note: x.note ?? '', offset: x.offset_days, sortOrder: x.sort_order })).sort((a, b) => a.sortOrder - b.sortOrder),
    labels: (r.series_labels || []).map(x => x.label_id),
  });
  const seriesRow = x => ({
    id: x.id, title: x.title, note: x.note || '', repeat_unit: x.unit,
    weekday: x.unit === 'week' ? x.weekday : null, month_day: x.unit === 'month' ? x.monthDay : null,
    start_date: x.start, end_date: x.end,
  });

  const TASK_COLS = { title: 'title', due: 'due_date', note: 'note', done: 'is_done', doneAt: 'done_at', trashed: 'is_trashed', trashedAt: 'trashed_at', archivedAt: 'archived_at', created: 'created_at', seriesId: 'series_id' };
  const SUB_COLS = { title: 'title', due: 'due_date', note: 'note', done: 'is_done', doneAt: 'done_at', sortOrder: 'sort_order' };
  const TIER_COLS = { name: 'name', max: 'max_days', color: 'color', hideDone: 'hide_done' };
  const SET_COLS = { groupBy: 'group_by', ui: 'ui_theme', leadDays: 'series_lead_days' };
  const TIME_KEYS = new Set(['doneAt', 'trashedAt', 'archivedAt', 'created']);
  function toRow(obj, cols) {
    const row = {};
    for (const [k, col] of Object.entries(cols)) if (k in obj) row[col] = TIME_KEYS.has(k) ? iso(obj[k]) : obj[k];
    return row;
  }
  // archived_at 沒有值時不送出，避免還沒執行 003 SQL 時，連一般的新增都失敗
  // series_id 也一樣：一般任務不送，還沒執行 005 SQL 時才不會影響一般任務
  const taskRow = t => { const r = { id: t.id, ...toRow(t, TASK_COLS) }; if (r.archived_at == null) delete r.archived_at; if (r.series_id == null) delete r.series_id; return r; };
  // 一次新增多筆時，每一筆的欄位必須相同：缺的欄位補 null
  const sameKeys = rows => { const keys = [...new Set(rows.flatMap(Object.keys))]; return rows.map(r => Object.fromEntries(keys.map(k => [k, r[k] ?? null]))); };
  // 可有可無的資料（標籤、重複事項）：資料表還沒建立時不影響其他功能
  const optional = p => p.then(v => ({ ok: true, v }), e => { if (e.needsLogin || !(e.status >= 400 && e.status < 500)) throw e; return { ok: false, v: [] }; });
  const subRow = (taskId, s) => ({ id: s.id, task_id: taskId, ...toRow(s, SUB_COLS) });
  const tierRow = t => ({ id: t.id, name: t.name, max_days: t.max, color: t.color, hide_done: !!t.hideDone });

  /* ---------------- 新使用者的預設資料 ---------------- */
  const newId = () => (crypto.randomUUID ? crypto.randomUUID()
    : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, c => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16)));
  const defaultTiers = () => [
    { id: newId(), name: '已逾期', max: -1, color: '#D64545', hideDone: false },
    { id: newId(), name: '今天到期', max: 0, color: '#E8642E', hideDone: false },
    { id: newId(), name: '三天內', max: 3, color: '#EE9A2A', hideDone: false },
    { id: newId(), name: '本週內', max: 7, color: '#CFAE1F', hideDone: false },
    { id: newId(), name: '還早', max: null, color: '#4E9A78', hideDone: false },
  ];

  /* ---------------- 對外提供的函式 ---------------- */
  const TodoAPI = window.TodoAPI = {
    ApiError, newId, defaultTiers,

    get isLoggedIn() { return !!session; },
    get email() { return session?.email || ''; },
    async signIn(email, password) { keepSession(await authPost('/token?grant_type=password', { email, password })); },
    async signOut() {
      const s = session; setSession(null);
      if (s) { try { await fetch(AUTH + '/logout', { method: 'POST', headers: { apikey: C.publishableKey, Authorization: 'Bearer ' + s.access_token } }); } catch (e) {} }
    },

    /** 讀取全部資料；新使用者第一次登入時，建立預設層級與個人設定 */
    async loadAll() {
      const [taskRows, tierRows, setRows, seriesRes] = await Promise.all([
        restAll('/tasks?select=*,subtasks(*)&order=created_at.asc,id.asc'),
        rest('GET', '/tiers?select=*'),
        rest('GET', '/user_settings?select=*'),
        optional(restAll('/task_series?select=*,series_subtasks(*),series_labels(label_id)&order=created_at.asc,id.asc')),
      ]);
      // 標籤：還沒執行 004_labels.sql 時不影響其他功能，只是標籤功能暫時不能用
      let labelRows = [], linkRows = [], labelsReady = true;
      try {
        [labelRows, linkRows] = await Promise.all([
          rest('GET', '/labels?select=*&order=sort_order.asc,created_at.asc'),
          restAll('/task_labels?select=task_id,label_id&order=task_id.asc,label_id.asc'),
        ]);
      } catch (e) {
        if (e.needsLogin || !(e.status >= 400 && e.status < 500)) throw e;
        labelsReady = false;
      }
      const linksByTask = new Map();
      for (const l of linkRows) { if (!linksByTask.has(l.task_id)) linksByTask.set(l.task_id, []); linksByTask.get(l.task_id).push(l.label_id); }
      let tiers = tierRows.map(fromTier);
      if (!tiers.length) {
        tiers = defaultTiers();
        await rest('POST', '/tiers', { body: tiers.map(tierRow), prefer: 'return=minimal' });
      }
      let s = setRows[0];
      if (!s) {
        let ui = 'tech-light';
        try { ui = localStorage.getItem('todo-ui') || ui; } catch (e) {}
        const made = await rest('POST', '/user_settings', { body: { group_by: 'earliest', ui_theme: ui }, prefer: 'return=representation' });
        s = made[0];
      }
      return {
        tasks: taskRows.map(r => ({ ...fromTask(r), labels: linksByTask.get(r.id) || [] })),
        labels: labelRows.map(fromLabel), labelsReady,
        series: seriesRes.v.map(fromSeries), seriesReady: seriesRes.ok,
        settings: { tiers, groupBy: s.group_by, ui: s.ui_theme, userId: s.user_id, leadDays: s.series_lead_days ?? 3 },
      };
    },

    /** 新增母任務（可連同子任務一起新增，用於復原永久刪除與匯入） */
    async createTask(t) {
      await rest('POST', '/tasks', { body: taskRow(t), prefer: 'return=minimal' });
      if (t.subs?.length) await rest('POST', '/subtasks', { body: t.subs.map(s => subRow(t.id, s)), prefer: 'return=minimal' });
      if (t.labels?.length) await rest('POST', '/task_labels', { body: t.labels.map(id => ({ task_id: t.id, label_id: id })), prefer: 'resolution=ignore-duplicates,return=minimal' });
    },
    /** 一次新增多筆母任務（含子任務、標籤），重複事項產生每一次時使用；每 200 筆送一次 */
    async createTasks(list) {
      for (let i = 0; i < list.length; i += 200) {
        const part = list.slice(i, i + 200);
        await rest('POST', '/tasks', { body: sameKeys(part.map(taskRow)), prefer: 'return=minimal' });
        const subs = part.flatMap(t => (t.subs || []).map(x => subRow(t.id, x)));
        if (subs.length) await rest('POST', '/subtasks', { body: sameKeys(subs), prefer: 'return=minimal' });
        const links = part.flatMap(t => (t.labels || []).map(id => ({ task_id: t.id, label_id: id })));
        if (links.length) await rest('POST', '/task_labels', { body: links, prefer: 'resolution=ignore-duplicates,return=minimal' });
      }
    },
    updateTask: (id, patch) => rest('PATCH', '/tasks?id=eq.' + encodeURIComponent(id), { body: toRow(patch, TASK_COLS), prefer: 'return=minimal' }),
    /** 一次修改多筆母任務（全部封存用） */
    updateTasks: (ids, patch) => (ids.length ? rest('PATCH', '/tasks?id=' + inList(ids), { body: toRow(patch, TASK_COLS), prefer: 'return=minimal' }) : Promise.resolve()),
    deleteTasks: ids => (ids.length ? rest('DELETE', '/tasks?id=' + inList(ids), { prefer: 'return=minimal' }) : Promise.resolve()),

    createSub: (taskId, s) => rest('POST', '/subtasks', { body: subRow(taskId, s), prefer: 'return=minimal' }),
    updateSub: (id, patch) => rest('PATCH', '/subtasks?id=eq.' + encodeURIComponent(id), { body: toRow(patch, SUB_COLS), prefer: 'return=minimal' }),
    deleteSub: id => rest('DELETE', '/subtasks?id=eq.' + encodeURIComponent(id), { prefer: 'return=minimal' }),

    updateTier: (id, patch) => rest('PATCH', '/tiers?id=eq.' + encodeURIComponent(id), { body: toRow(patch, TIER_COLS), prefer: 'return=minimal' }),
    /** 儲存整組層級：先刪除被移除的，再一次新增／更新其餘的 */
    async saveTiers(tiers, previous) {
      const keep = new Set(tiers.map(t => t.id));
      const removed = previous.filter(t => !keep.has(t.id)).map(t => t.id);
      if (removed.length) await rest('DELETE', '/tiers?id=' + inList(removed), { prefer: 'return=minimal' });
      await rest('POST', '/tiers?on_conflict=id', { body: tiers.map(tierRow), prefer: 'resolution=merge-duplicates,return=minimal' });
    },

    /** 標籤：儲存整組（先刪除被移除的，再一次新增／更新其餘的；順序存在 sort_order） */
    async saveLabels(labels, previous) {
      const keep = new Set(labels.map(l => l.id));
      const removed = previous.filter(l => !keep.has(l.id)).map(l => l.id);
      if (removed.length) await rest('DELETE', '/labels?id=' + inList(removed), { prefer: 'return=minimal' });
      if (labels.length) await rest('POST', '/labels?on_conflict=id', { body: labels.map((l, i) => ({ id: l.id, name: l.name, color: l.color, sort_order: i })), prefer: 'resolution=merge-duplicates,return=minimal' });
    },
    addTaskLabel: (taskId, labelId) => rest('POST', '/task_labels', { body: { task_id: taskId, label_id: labelId }, prefer: 'resolution=ignore-duplicates,return=minimal' }),
    removeTaskLabel: (taskId, labelId) => rest('DELETE', '/task_labels?task_id=eq.' + encodeURIComponent(taskId) + '&label_id=eq.' + encodeURIComponent(labelId), { prefer: 'return=minimal' }),

    /* ---------- 重複事項 ---------- */
    async createSeries(x) {
      await rest('POST', '/task_series', { body: seriesRow(x), prefer: 'return=minimal' });
      await TodoAPI.saveSeriesTemplate(x, true);
    },
    updateSeries: x => { const { id, ...row } = seriesRow(x); return rest('PATCH', '/task_series?id=eq.' + encodeURIComponent(id), { body: row, prefer: 'return=minimal' }); },
    /** 子任務範本與標籤範本：整組換掉 */
    async saveSeriesTemplate(x, isNew = false) {
      const q = 'series_id=eq.' + encodeURIComponent(x.id);
      if (!isNew) await Promise.all([rest('DELETE', '/series_subtasks?' + q, { prefer: 'return=minimal' }), rest('DELETE', '/series_labels?' + q, { prefer: 'return=minimal' })]);
      if (x.subs.length) await rest('POST', '/series_subtasks', { body: x.subs.map((t, i) => ({ id: t.id, series_id: x.id, title: t.title, note: t.note || '', offset_days: t.offset ?? null, sort_order: i })), prefer: 'return=minimal' });
      if (x.labels.length) await rest('POST', '/series_labels', { body: x.labels.map(id => ({ series_id: x.id, label_id: id })), prefer: 'resolution=ignore-duplicates,return=minimal' });
    },
    /** 刪除規則；已完成的那幾次由資料庫自動變回一般任務（series_id 設為空白） */
    deleteSeries: id => rest('DELETE', '/task_series?id=eq.' + encodeURIComponent(id), { prefer: 'return=minimal' }),
    /** 刪除某個重複系列在 fromDate（含）以後、尚未完成的每一次（含垃圾桶裡的） */
    deleteUndoneOccurrences: (seriesId, fromDate) => rest('DELETE', '/tasks?series_id=eq.' + encodeURIComponent(seriesId) + '&is_done=eq.false&due_date=gte.' + fromDate, { prefer: 'return=minimal' }),

    updateSettings: (userId, patch) => rest('PATCH', '/user_settings?user_id=eq.' + encodeURIComponent(userId), { body: toRow(patch, SET_COLS), prefer: 'return=minimal' }),
  };
})();
