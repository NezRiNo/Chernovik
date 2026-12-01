/*
 * Слой данных. Один интерфейс, две реализации:
 *   Live: Supabase (когда в config.js заданы URL и ключ)
 *   Demo: localStorage (когда ключей нет, удобно для разработки и показа)
 * app.js работает только через window.DB и ничего не знает о том, что внутри.
 */
(function () {
  const cfg = window.APP_CONFIG || {};
  const isLive = !!(cfg.SUPABASE_URL && cfg.SUPABASE_ANON_KEY && window.supabase);
  const sb = isLive ? window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY) : null;

  const KINDS = ['like'];
  const safeCount = (value) => { const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
  const countKinds = (rows = []) => rows.reduce((a, r) => { if (KINDS.includes(r.kind)) a[r.kind] = safeCount(a[r.kind]) + 1; return a; }, { like: 0 });
  const RU = {
    'Invalid login credentials': 'Неверный ник или пароль',
    'User already registered': 'Этот ник уже занят',
    'Database error saving new user': 'Этот ник уже занят или не подходит',
    'Signup requires a valid password': 'Пароль слишком простой',
  };
  const check = (error) => {
    if (!error) return;
    const m = error.message || String(error);
    throw new Error(RU[m] || (/Password should be/i.test(m) ? 'Пароль слишком простой: минимум 8 символов' : m));
  };
  // Вход по нику без почты: ник превращается в служебный адрес, письма на него не уходят.
  const nickEmail = (nick) => nick.trim().toLowerCase() + '@' + (cfg.NICK_EMAIL_DOMAIN || 'users.chernovik.app');
  const WORK_SELECT = '*, author:profiles!works_author_id_fkey(id, nick, uni, avatar), reactions(kind), comments(count)';

  /* ================= Live (Supabase) ================= */
  const Live = {
    mode: 'live',

    async init() {
      const { data } = await sb.auth.getSession();
      return this._me(data.session);
    },
    async _me(session) {
      if (!session) return null;
      const { data } = await sb.from('profiles').select('*').eq('id', session.user.id).maybeSingle();
      return data || null;
    },
    async signUp({ nick, password, uni, avatar }) {
      const { data, error } = await sb.auth.signUp({ email: nickEmail(nick), password, options: { data: { nick, uni, avatar } } });
      check(error);
      if (!data.session) throw new Error('Не удалось войти сразу после регистрации. Сообщите редакции: в Supabase должно быть отключено подтверждение почты');
      return { user: await this._me(data.session) };
    },
    async signIn({ nick, password }) {
      const { data, error } = await sb.auth.signInWithPassword({ email: nickEmail(nick), password });
      check(error);
      return this._me(data.session);
    },
    async signOut() { await sb.auth.signOut(); },
    async deleteAccount() {
      const { error } = await sb.rpc('delete_my_account');
      check(error);
      await sb.auth.signOut();
    },
    async updateProfile(id, patch) {
      const { error } = await sb.from('profiles').update(patch).eq('id', id);
      check(error);
    },
    async getPublicProfile(id) { const { data, error } = await sb.from('profiles').select('id, nick, uni, avatar, bio').eq('id', id).maybeSingle(); check(error); return data; }, 
    async followInfo(authorId, uid) {
      const [{ count, error: countError }, { data, error }] = await Promise.all([
        sb.from('author_follows').select('*', { count: 'exact', head: true }).eq('author_id', authorId),
        uid ? sb.from('author_follows').select('author_id').eq('follower_id', uid).eq('author_id', authorId).maybeSingle() : Promise.resolve({ data: null, error: null }),
      ]);
      check(countError); check(error);
      const { count: followingCount, error: followingError } = await sb.from('author_follows').select('*', { count: 'exact', head: true }).eq('follower_id', authorId);
      check(followingError);
      return { followers: count || 0, followingCount: followingCount || 0, following: !!data };
    },
    async toggleFollow(authorId, uid) {
      if (!uid || uid === authorId) throw new Error('Нельзя подписаться на этот профиль');
      const { data, error } = await sb.from('author_follows').select('author_id').eq('follower_id', uid).eq('author_id', authorId).maybeSingle();
      check(error);
      const result = data
        ? await sb.from('author_follows').delete().eq('follower_id', uid).eq('author_id', authorId)
        : await sb.from('author_follows').insert({ follower_id: uid, author_id: authorId });
      check(result.error);
    },
    async listFollowing(uid) {
      const { data, error } = await sb.from('author_follows').select('author:profiles!author_follows_author_id_fkey(id,nick,uni,avatar)').eq('follower_id', uid).order('created_at', { ascending: false });
      check(error); return (data || []).map((x) => x.author).filter(Boolean);
    },
    async listProfiles() {
      const { data, error } = await sb.from('profiles').select('id, nick, uni, avatar, role, created_at').order('created_at');
      check(error);
      return data || [];
    },
    async setProfileRole(id, role) {
      const { error } = await sb.rpc('set_profile_role', { target_profile: id, new_role: role });
      check(error);
    },
    async getSiteSettings() { const { data, error } = await sb.from('site_settings').select('settings').eq('id', 'main').maybeSingle(); check(error); return data ? data.settings : {}; },
    async saveSiteSettings(settings) { const { data: auth } = await sb.auth.getUser(); const { error } = await sb.from('site_settings').upsert({ id: 'main', settings, updated_by: auth.user.id }, { onConflict: 'id' }); check(error); },

    _work(r) { return { ...r, author: r.author || {}, comment_count: (r.comments || []).reduce((n, x) => n + Number(x.count || 0), 0), counts: countKinds(r.reactions) }; },
    async listWorks(o = {}) {
      let q = sb.from('works').select(WORK_SELECT).order('created_at', { ascending: false });
      if (o.status) q = q.eq('status', o.status);
      if (o.form) q = q.eq('form', o.form);
      if (o.uni) q = q.eq('uni', o.uni);
      if (o.authorId) q = q.eq('author_id', o.authorId);
      if (o.limit) q = q.limit(o.limit);
      const { data, error } = await q;
      check(error);
      return data.map((r) => this._work(r));
    },
    async getWork(id) {
      const { data, error } = await sb.from('works').select(WORK_SELECT).eq('id', id).maybeSingle();
      check(error);
      return data ? this._work(data) : null;
    },
    async _upload(file, uid, bucket = 'work-media') {
      const path = `${uid}/${Date.now()}-${Math.random().toString(36).slice(2,8)}-${file.name.replace(/[^\w.-]/g, '_')}`;
      const { error } = await sb.storage.from(bucket).upload(path, file, { contentType: file.type, upsert: false });
      check(error);
      return sb.storage.from(bucket).getPublicUrl(path).data.publicUrl;
    },
    async saveWork(w, files, audio, uid) {
      const row = { title: w.title, form: w.form, uni: w.uni, body: w.body, description: w.description, tags: w.tags || [] };
      const attachments = Array.isArray(w.attachments) ? (audio ? w.attachments.filter((x) => x.type !== 'audio') : [...w.attachments]) : [];
      for (const file of (files || [])) attachments.push({ type: 'image', url: await this._upload(file, uid), name: file.name, mime_type: file.type });
      if (audio) attachments.push({ type: 'audio', url: await this._upload(audio, uid), name: audio.name, mime_type: audio.type });
      row.attachments = attachments;
      const firstImage = attachments.find((x) => x.type === 'image');
      row.cover_url = firstImage ? firstImage.url : null;
      if (w.id) {
        const { error } = await sb.from('works').update({ ...row, status: 'review', editor_note: null }).eq('id', w.id);
        check(error);
        return w.id;
      }
      const { data, error } = await sb.from('works').insert({ ...row, author_id: uid }).select('id').single();
      check(error);
      return data.id;
    },
    async deleteWork(id) {
      const { error } = await sb.from('works').delete().eq('id', id);
      check(error);
    },
    async setStatus(id, status, note) {
      const { error } = await sb.from('works').update({
        status, editor_note: note || null,
        published_at: status === 'published' ? new Date().toISOString() : null,
      }).eq('id', id);
      check(error);
    },
    async incViews(id) { await sb.rpc('increment_views', { work_id: id }); },

    async listComments(workId, uid) {
      const { data, error } = await sb.from('comments').select('*, author:profiles!comments_author_id_fkey(nick, avatar)')
        .eq('work_id', workId).eq('hidden', false).order('created_at');
      check(error);
      const ids = (data || []).map((c) => c.id);
      if (!ids.length) return [];
      const { data: likes, error: likesError } = await sb.from('comment_reactions').select('comment_id, user_id').in('comment_id', ids);
      check(likesError);
      const byComment = {};
      (likes || []).forEach((r) => {
        byComment[r.comment_id] = byComment[r.comment_id] || { count: 0, mine: false };
        byComment[r.comment_id].count++;
        if (r.user_id === uid) byComment[r.comment_id].mine = true;
      });
      return data.map((c) => ({ ...c, like_count: (byComment[c.id] || {}).count || 0, liked_by_me: !!(byComment[c.id] || {}).mine }));
    },
    async addComment(workId, body, uid, parentId = null) {
      const { error } = await sb.from('comments').insert({ work_id: workId, author_id: uid, body, parent_id: parentId });
      check(error);
    },
    async toggleCommentLike(commentId, uid, on) {
      const q = sb.from('comment_reactions');
      const { error } = on
        ? await q.delete().match({ comment_id: commentId, user_id: uid })
        : await q.insert({ comment_id: commentId, user_id: uid });
      check(error);
    },
    async reactions(workId, uid) {
      const { data, error } = await sb.from('reactions').select('kind, user_id').eq('work_id', workId);
      check(error);
      return { counts: countKinds(data), mine: data.filter((r) => r.user_id === uid).map((r) => r.kind) };
    },
    async toggleReaction(workId, kind, uid, on) {
      const q = sb.from('reactions');
      const { error } = on
        ? await q.delete().match({ work_id: workId, user_id: uid, kind })
        : await q.insert({ work_id: workId, user_id: uid, kind });
      check(error);
    },

    async report({ type, id, reason, note }, uid) {
      const { error } = await sb.from('reports').insert({
        reporter_id: uid, target_type: type, target_id: id, reason, note: note || '',
      });
      check(error);
    },
    async listReports() {
      const { data, error } = await sb.from('reports')
        .select('*, reporter:profiles!reports_reporter_id_fkey(nick)').eq('status', 'new').order('created_at');
      check(error);
      return Promise.all(data.map(async (r) => {
        const table = r.target_type === 'work' ? 'works' : 'comments';
        const col = r.target_type === 'work' ? 'title' : 'body';
        const { data: t } = await sb.from(table).select(col).eq('id', r.target_id).maybeSingle();
        return { ...r, label: t ? t[col] : '(уже удалено)' };
      }));
    },
    async resolveReport(r, hide) {
      if (hide) {
        if (r.target_type === 'comment') {
          const { error } = await sb.from('comments').update({ hidden: true }).eq('id', r.target_id);
          check(error);
        } else {
          await this.setStatus(r.target_id, 'fix', 'Снято по жалобе: ' + r.reason);
        }
      }
      const { error } = await sb.from('reports').update({ status: 'done' }).eq('id', r.id);
      check(error);
    },
  };

  /* ================= Demo (localStorage) ================= */
  const KEY = 'chernovik_demo_v4';
  const day = 864e5;
  const seed = () => ({
    session: null,
    siteSettings: {},
    users: [
      { id: 'u1', nick: 'mila_writes', uni: 'НГУ', bio: 'Пишу короткую прозу о городе и людях.', socials: { telegram: '@mila_writes' }, role: 'author', password: 'demo1234' },
      { id: 'u2', nick: 'artem_l', uni: 'НГТУ (НЭТИ)', bio: '', socials: {}, role: 'author', password: 'demo1234' },
      { id: 'ed', nick: 'redaktor', uni: 'НГУ', bio: 'Редакция журнала', socials: {}, role: 'reviewer', password: 'demo1234' },
      { id: 'adm', nick: 'admin_demo', uni: 'НГУ', bio: 'Демо-администратор', socials: {}, role: 'admin', password: 'demo1234' },
    ],
    works: [
      { id: 'w1', author_id: 'u1', title: 'Последняя маршрутка до Академа', form: 'Проза', uni: 'НГУ', status: 'published', views: 1240, base: { like: 24, hit: 12, more: 7 }, created_at: Date.now() - 2 * day, description: 'Рассказ о ночной дороге домой.',
        body: 'Последняя маршрутка до Академа уходила в 00:40, и я знала, что сегодня на ней поедут только свои: студенты с последней пары, девушка с виолончелью и человек, который читал одну и ту же страницу весь маршрут.\n\nЗа окном Новосибирск становился всё тише, а в салоне разговоры только начинались. Кто-то делился наушником, кто-то шёпотом пересказывал конспект. Мы проезжали мост, и город внизу казался чужим и очень добрым.' },
      { id: 'w2', author_id: 'u2', title: 'Письма из общежития', form: 'Стихи', uni: 'НГТУ (НЭТИ)', status: 'published', views: 410, base: { like: 18, hit: 9, more: 4 }, created_at: Date.now() - 3 * day, description: '',
        body: 'Чайник вскипел, а я не заметил,\nкак за окном догорел ноябрь.\nВ коридоре гудит соседский ветер,\nпахнет борщом и чужой тетрадью.' },
      { id: 'w3', author_id: 'u2', title: 'Город после дождя', form: 'Иллюстрация', uni: 'СГУПС', status: 'published', views: 305, base: { like: 31, hit: 14, more: 3 }, created_at: Date.now() - 4 * day, description: 'Цифровая иллюстрация, 2026.', body: 'Серия из трёх иллюстраций о мокром асфальте и жёлтых окнах.' },
      { id: 'w4', author_id: 'u1', title: 'Лестницы', form: 'Фото', uni: 'НГАСУ (Сибстрин)', status: 'published', views: 520, base: { like: 20, hit: 8, more: 6 }, created_at: Date.now() - 5 * day, description: '', body: 'Фотосерия о том, как студенты поднимаются на пары и спускаются с них. Двенадцать кадров, ни одного постановочного.' },
      { id: 'w5', author_id: 'u2', title: 'Как я полюбил сессию', form: 'Проза', uni: 'НГПУ', status: 'published', views: 260, base: { like: 11, hit: 5, more: 2 }, created_at: Date.now() - 6 * day, description: '', body: 'Сессия началась в понедельник, а закончилась, как мне кажется, в другой жизни.' },
      { id: 'w6', author_id: 'u1', title: 'Демо №3, гараж', form: 'Музыка', uni: 'СибГУТИ', status: 'published', views: 190, base: { like: 9, hit: 6, more: 5 }, created_at: Date.now() - 7 * day, description: 'Ссылка на трек в описании.', body: 'Три минуты гаражного звука, записанного ночью в общежитии.' },
      { id: 'w7', author_id: 'u2', title: 'Нулевая пара', form: 'Стихи', uni: 'НГТУ (НЭТИ)', status: 'review', views: 0, base: {}, created_at: Date.now() - day / 2, description: 'Написал по дороге на 8:30.', body: 'Нулевая пара, как нулевой километр: дальше только дорога…' },
    ],
    comments: [
      { id: 'c1', work_id: 'w1', author_id: 'u2', body: 'Очень точно про последний рейс. Хочу продолжения!', hidden: false, created_at: Date.now() - day },
      { id: 'c2', work_id: 'w1', author_id: 'ed', body: 'Очень понравился финал.', hidden: false, created_at: Date.now() - day / 2 },
    ],
    reactions: [],
    commentReactions: [],
    follows: [],
    reports: [{ id: 'r1', reporter_id: 'u1', target_type: 'comment', target_id: 'c2', reason: 'Другое', note: 'Пример жалобы для демонстрации', status: 'new', created_at: Date.now() - 3600e3 }],
  });

  let DB;
  const load = () => { try { const s = JSON.parse(localStorage.getItem(KEY)); if (s) return s; } catch (e) { /* пусто */ } return seed(); };
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(DB)); } catch (e) { /* хранилище недоступно */ } };
  const uid = () => 'x' + Math.random().toString(36).slice(2, 10);
  const user = (id) => DB.users.find((u) => u.id === id);
  const pub = ({ id, nick, uni, avatar }) => ({ id, nick, uni, avatar });
  const withMe = (u) => (u ? { ...u } : null);

  const Demo = {
    mode: 'demo',

    async init() { DB = load(); return withMe(user(DB.session)); },
    async signUp({ nick, password, uni, avatar }) {
      if (DB.users.some((u) => u.nick.toLowerCase() === nick.toLowerCase())) throw new Error('Этот ник уже занят');
      const u = { id: uid(), nick, uni, avatar: avatar || 'a1', bio: '', socials: {}, role: 'author', password };
      DB.users.push(u); DB.session = u.id; save();
      return { user: withMe(u) };
    },
    async signIn({ nick, password }) {
      const u = DB.users.find((x) => x.nick.toLowerCase() === nick.trim().toLowerCase() && x.password === password);
      if (!u) throw new Error('Неверный ник или пароль');
      DB.session = u.id; save();
      return withMe(u);
    },
    async signOut() { DB.session = null; save(); },
    async deleteAccount(id) {
      DB.works = DB.works.filter((w) => w.author_id !== id);
      const removedComments = new Set(DB.comments.filter((c) => c.author_id === id).map((c) => c.id));
      DB.comments = DB.comments.filter((c) => !removedComments.has(c.id) && !removedComments.has(c.parent_id));
      DB.commentReactions = (DB.commentReactions || []).filter((r) => r.user_id !== id && DB.comments.some((c) => c.id === r.comment_id));
      DB.reactions = DB.reactions.filter((r) => r.user_id !== id);
      DB.reports = DB.reports.filter((r) => r.reporter_id !== id);
      DB.follows = (DB.follows || []).filter((f) => f.follower_id !== id && f.author_id !== id);
      DB.users = DB.users.filter((u) => u.id !== id);
      DB.session = null; save();
    },
    async updateProfile(id, patch) { Object.assign(user(id), patch); save(); },
    async getPublicProfile(id) { const u = user(id); return u ? pub(u) : null; },
    async followInfo(authorId, uidMe) {
      const follows = DB.follows || [];
      return { followers: follows.filter((x) => x.author_id === authorId).length, followingCount: follows.filter((x) => x.follower_id === authorId).length, following: !!(uidMe && follows.some((x) => x.author_id === authorId && x.follower_id === uidMe)) };
    },
    async toggleFollow(authorId, uidMe) {
      if (!uidMe || uidMe === authorId) throw new Error('Нельзя подписаться на этот профиль');
      DB.follows = DB.follows || [];
      const i = DB.follows.findIndex((x) => x.author_id === authorId && x.follower_id === uidMe);
      if (i >= 0) DB.follows.splice(i,1); else DB.follows.push({ author_id: authorId, follower_id: uidMe, created_at: Date.now() });
      save();
    },
    async listFollowing(uidMe) {
      return (DB.follows || []).filter((x) => x.follower_id === uidMe).map((x) => pub(user(x.author_id))).filter(Boolean);
    },
    async listProfiles() { return DB.users.map(({ id, nick, uni, avatar, role, created_at }) => ({ id, nick, uni, avatar, role, created_at })); },
    async getSiteSettings() { return DB.siteSettings || {}; },
    async saveSiteSettings(settings) { if (!user(DB.session) || user(DB.session).role !== 'admin') throw new Error('Недостаточно прав'); DB.siteSettings = { ...settings }; save(); },
    async setProfileRole(id, role) {
      if (!user(DB.session) || user(DB.session).role !== 'admin') throw new Error('Недостаточно прав');
      if (!['author', 'reviewer', 'admin'].includes(role)) throw new Error('Неизвестная роль');
      if (id === DB.session) throw new Error('Нельзя менять собственную роль');
      const target = user(id);
      if (!target) throw new Error('Пользователь не найден');
      if (target.role === 'admin' && role !== 'admin' && DB.users.filter((u) => u.role === 'admin').length <= 1) throw new Error('Нельзя снять роль с последнего администратора');
      target.role = role; save();
    },

    _work(w) {
      const mine = DB.reactions.filter((r) => r.work_id === w.id);
      const c = countKinds(mine);
      KINDS.forEach((k) => { c[k] = safeCount(c[k]) + safeCount((w.base || {})[k]); });
      return { ...w, tags: Array.isArray(w.tags) ? w.tags : [], created_at: new Date(w.created_at).toISOString(), author: pub(user(w.author_id)), comment_count: DB.comments.filter((x) => x.work_id === w.id && !x.hidden).length, counts: c };
    },
    async listWorks(o = {}) {
      return DB.works
        .filter((w) => (!o.status || w.status === o.status) && (!o.form || w.form === o.form) && (!o.uni || w.uni === o.uni) && (!o.authorId || w.author_id === o.authorId))
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, o.limit || 999)
        .map((w) => this._work(w));
    },
    async getWork(id) { const w = DB.works.find((x) => x.id === id); return w ? this._work(w) : null; },
    async saveWork(w, files, audio, uidMe) {
      const toDataUrl = (file) => new Promise((resolve) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.readAsDataURL(file); });
      const attachments = Array.isArray(w.attachments) ? (audio ? w.attachments.filter((x) => x.type !== 'audio') : [...w.attachments]) : [];
      const totalSize = (files || []).reduce((sum, file) => sum + file.size, 0) + (audio ? audio.size : 0);
      if (totalSize > 3 * 1024 * 1024) throw new Error('В демо-режиме общий размер новых вложений не должен превышать 3 МБ. Для больших файлов подключите Supabase.');
      for (const file of (files || [])) {
        attachments.push({ type: 'image', url: await toDataUrl(file), name: file.name, mime_type: file.type });
      }
      if (audio) {
        attachments.push({ type: 'audio', url: await toDataUrl(audio), name: audio.name, mime_type: audio.type });
      }
      const base = { title: w.title, form: w.form, uni: w.uni, body: w.body, description: w.description, tags: w.tags || [], attachments };
      const firstImage = attachments.find((x) => x.type === 'image');
      if (w.id) {
        const x = DB.works.find((y) => y.id === w.id);
        Object.assign(x, base, { status: 'review', editor_note: null }, firstImage ? { cover_url: firstImage.url } : {});
        save(); return x.id;
      }
      const n = { id: uid(), author_id: uidMe, ...base, cover_url: firstImage ? firstImage.url : null, status: 'review', views: 0, base: {}, created_at: Date.now() };
      DB.works.push(n); save(); return n.id;
    },
    async deleteWork(id, uidMe) {
      const w = DB.works.find((x) => x.id === id);
      if (!w) throw new Error('Работа не найдена');
      const actor = user(uidMe);
      if (!actor || (w.author_id !== uidMe && actor.role !== 'admin')) throw new Error('Недостаточно прав для удаления этой работы');
      DB.works = DB.works.filter((x) => x.id !== id);
      DB.comments = DB.comments.filter((x) => x.work_id !== id);
      DB.commentReactions = (DB.commentReactions || []).filter((x) => DB.comments.some((c) => c.id === x.comment_id));
      DB.reactions = DB.reactions.filter((x) => x.work_id !== id);
      DB.reports = DB.reports.filter((x) => !(x.target_type === 'work' && x.target_id === id));
      save();
    },
    async setStatus(id, status, note) {
      const w = DB.works.find((x) => x.id === id);
      w.status = status; w.editor_note = note || null; save();
    },
    async incViews(id) { const w = DB.works.find((x) => x.id === id); if (w && w.status === 'published') { w.views++; save(); } },

    async listComments(workId, uidMe) {
      return DB.comments.filter((c) => c.work_id === workId && !c.hidden)
        .map((c) => {
          const likes = (DB.commentReactions || []).filter((r) => r.comment_id === c.id);
          const author = user(c.author_id) || {};
          return { ...c, parent_id: c.parent_id || null, like_count: likes.length, liked_by_me: likes.some((r) => r.user_id === uidMe), created_at: new Date(c.created_at).toISOString(), author: { nick: author.nick || 'автор', avatar: author.avatar } };
        });
    },
    async addComment(workId, body, uidMe, parentId = null) {
      DB.comments.push({ id: uid(), work_id: workId, author_id: uidMe, body, parent_id: parentId, hidden: false, created_at: Date.now() }); save();
    },
    async toggleCommentLike(commentId, uidMe, on) {
      DB.commentReactions = DB.commentReactions || [];
      DB.commentReactions = DB.commentReactions.filter((r) => !(r.comment_id === commentId && r.user_id === uidMe));
      if (!on) DB.commentReactions.push({ comment_id: commentId, user_id: uidMe });
      save();
    },
    async reactions(workId, uidMe) {
      const rows = DB.reactions.filter((r) => r.work_id === workId && r.kind === 'like');
      const w = DB.works.find((x) => x.id === workId);
      const counts = countKinds(rows);
      KINDS.forEach((k) => { counts[k] = safeCount(counts[k]) + safeCount(((w && w.base) || {})[k]); });
      return { counts, mine: rows.filter((r) => r.user_id === uidMe).map((r) => r.kind) };
    },
    async toggleReaction(workId, kind, uidMe, on) {
      DB.reactions = DB.reactions.filter((r) => !(r.work_id === workId && r.user_id === uidMe && r.kind === kind));
      if (!on) DB.reactions.push({ work_id: workId, user_id: uidMe, kind });
      save();
    },

    async report({ type, id, reason, note }, uidMe) {
      DB.reports.push({ id: uid(), reporter_id: uidMe, target_type: type, target_id: id, reason, note: note || '', status: 'new', created_at: Date.now() }); save();
    },
    async listReports() {
      return DB.reports.filter((r) => r.status === 'new').map((r) => {
        const t = r.target_type === 'work' ? DB.works.find((w) => w.id === r.target_id) : DB.comments.find((c) => c.id === r.target_id);
        return { ...r, reporter: { nick: user(r.reporter_id).nick }, label: t ? (t.title || t.body) : '(уже удалено)' };
      });
    },
    async resolveReport(r, hide) {
      if (hide) {
        if (r.target_type === 'comment') DB.comments.find((c) => c.id === r.target_id).hidden = true;
        else await this.setStatus(r.target_id, 'fix', 'Снято по жалобе: ' + r.reason);
      }
      DB.reports.find((x) => x.id === r.id).status = 'done'; save();
    },
    // Только для демо: быстрый вход редактором без пароля.
    async demoEditor() { DB.session = 'ed'; save(); return withMe(user('ed')); },
  };

  window.DB = isLive ? Live : Demo;
})();
