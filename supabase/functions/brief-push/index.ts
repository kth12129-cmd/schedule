import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

/* 알림 글은 항상 짧게: 한 줄 n자 이내, 넘치면 … */
const cut = (s: unknown, n: number) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };

async function cfg(k: string) {
  const { data } = await admin.from("push_config").select("v").eq("k", k).maybeSingle();
  return data?.v as string | undefined;
}
async function vapid() {
  let pub = await cfg("vapid_public"), priv = await cfg("vapid_private");
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    await admin.from("push_config").upsert([{ k: "vapid_public", v: k.publicKey }, { k: "vapid_private", v: k.privateKey }]);
    pub = k.publicKey; priv = k.privateKey;
  }
  webpush.setVapidDetails("mailto:kth12129@gmail.com", pub, priv);
  return pub;
}
const WD = ["일", "월", "화", "수", "목", "금", "토"];
function kst() {
  const d = new Date(Date.now() + 9 * 3600e3);
  const day = d.toISOString().slice(0, 10);
  return { day, min: d.getUTCHours() * 60 + d.getUTCMinutes(), wd: WD[d.getUTCDay()], m: d.getUTCMonth() + 1, dd: d.getUTCDate() };
}
function payload(data: any, t: ReturnType<typeof kst>) {
  const items = (data?.items || []).filter((i: any) => !i.done && (i.date === t.day || (i.endDate && i.date <= t.day && t.day <= i.endDate)));
  items.sort((a: any, b: any) => (a.time || "99:99") < (b.time || "99:99") ? -1 : 1);
  const title = items.length ? `오늘 ${items.length}건 · ${t.m}/${t.dd}(${t.wd})` : `오늘 일정이 등록되지 않았습니다`;
  /* 시간을 지정한 일정만 시간을 앞에 붙이고, 지정하지 않은 일정은 제목만 보여줌 */
  const body = items.length
    ? items.slice(0, 4).map((i: any) => `${i.time ? i.time + "  " : ""}${cut(i.title, 14)}`).join("\n") + (items.length > 4 ? `\n외 ${items.length - 4}건` : "")
    : "금일 일정을 등록해주세요.";
  return { title, body, url: "./?brief=1", tag: "brief-" + t.day };
}
async function sendTo(userId: string, pl: unknown, ttl = 6 * 3600) {
  const { data: subs } = await admin.from("push_subs").select("*").eq("user_id", userId);
  let ok = 0; const errs: string[] = [];
  for (const s of subs || []) {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(pl), { TTL: ttl, urgency: "high" });
      ok++;
    } catch (e: any) {
      errs.push(String(e?.statusCode || e?.message || e).slice(0, 120));
      if (e?.statusCode === 404 || e?.statusCode === 410) await admin.from("push_subs").delete().eq("endpoint", s.endpoint);
    }
  }
  return { subs: subs?.length || 0, ok, errs };
}

/* 일정 직전 알림: 개별 일정의 rem(분 전, 시간·분 다이얼로 정한 값), 없으면 중요 일정의 기본값(settings.impRem, 기본 30분).
   vib: once|twice|long|none, rep: N분마다 반복(0이면 1회), tu: 받을 팀원 id 목록(없으면 팀 전체) */
const toMin = (s: string) => { const [h, m] = String(s).split(":").map(Number); return h * 60 + m; };
const VIB: Record<string, number[] | undefined> = { once: [220], twice: [200, 120, 200], long: [400, 160, 400, 160, 400, 160, 400], none: undefined };
async function teamOf(uid: string, only?: string[]): Promise<string[]> {
  const { data: me } = await admin.from("team_members").select("team_id").eq("user_id", uid).maybeSingle();
  if (!me) return [];
  const { data: mem } = await admin.from("team_members").select("user_id").eq("team_id", me.team_id).neq("user_id", uid);
  const ids = (mem || []).map((x: any) => x.user_id);
  /* 상대가 승인한 사람에게만 보냄: notify_consent(requester=보내는 사람, target=받는 사람, approved) */
  const { data: ok } = await admin.from("notify_consent").select("target").eq("requester", uid).eq("status", "approved");
  const allowed = new Set((ok || []).map((x: any) => x.target));
  const okIds = ids.filter((x: string) => allowed.has(x));
  return only && only.length ? okIds.filter((x: string) => only.includes(x)) : okIds;
}
async function nameOf(uid: string) {
  const { data } = await admin.from("team_members").select("name").eq("user_id", uid).maybeSingle();
  return (data?.name || "").trim() || "팀원";
}
async function reminders(rows: any[], t: ReturnType<typeof kst>) {
  let sent = 0;
  /* 알림을 눌러 반복을 멈춘 기록(오늘) */
  const { data: stops } = await admin.from("push_item_log").select("user_id,item_id").eq("day", t.day).like("item_id", "stop:%");
  const stopped = new Set((stops || []).map((x: any) => x.user_id + "|" + x.item_id));
  for (const r of rows) {
    const st = r.data?.settings || {};
    const dflt = st.impRem === undefined ? 30 : Number(st.impRem) || 0;
    for (const i of r.data?.items || []) {
      if (i.done || !i.time || i.date !== t.day) continue;
      const rem = i.rem === undefined || i.rem === null ? (i.pri ? dflt : 0) : Number(i.rem) || 0;
      if (!rem) continue;
      const start = toMin(i.time), fire = start - rem;
      if (t.min >= start) continue;
      const rep = Number(i.rep) >= 1 ? Math.floor(Number(i.rep)) : 0;
      /* k번째 알림 시각 = fire + k*rep. 반복이 없으면 처음 한 번만(기존과 같음) */
      let k = 0;
      if (rep) {
        if (t.min < fire) continue;
        k = Math.floor((t.min - fire) / rep);
        if (t.min - (fire + k * rep) >= 3) continue;
      } else if (t.min < fire || t.min >= fire + 6) continue;
      const key = k === 0 ? String(i.id) : `${i.id}#${k}`;
      const { error } = await admin.from("push_item_log").insert({ user_id: r.user_id, item_id: key, day: t.day });
      if (error) continue; /* 이미 보냄 */
      const left = start - t.min;
      const vk = VIB[i.vib || "once"] !== undefined || i.vib === "none" ? (i.vib || "once") : "once";
      const vib = VIB[vk];
      const head = `${i.time} ${cut(i.title, 18)}`;
      const sk = `${r.user_id}:${i.id}`; /* 알림을 누르면 앱이 열리며 이 키로 반복을 멈춤 */
      const url = rep ? `./?stop=${encodeURIComponent(sk)}` : "./";
      const isStopped = (uid: string) => k > 0 && stopped.has(uid + "|stop:" + sk);
      if (!isStopped(r.user_id)) {
        const res = await sendTo(r.user_id, { title: head, body: `${left}분 후`, url, tag: "rem-" + i.id, vibrate: vib, silent: vk === "none" }, 1800);
        sent += res.ok;
      }
      const toTeam = i.tn === 1 || i.tn === true || ((i.tn === undefined || i.tn === null) && i.pri && st.impTeam && i.share);
      if (toTeam) {
        const who = await nameOf(r.user_id);
        const only = Array.isArray(i.tu) ? i.tu.map(String) : undefined;
        for (const m of await teamOf(r.user_id, only)) {
          if (isStopped(m)) continue;
          const x = await sendTo(m, { title: head, body: `${who} · ${left}분 후`, url, tag: "rem-" + r.user_id + i.id, vibrate: vib, silent: vk === "none" }, 1800);
          sent += x.ok;
        }
      }
    }
  }
  return sent;
}

/* ── 의견 알림: 접수(관리자) · 조치 완료(작성자) · 댓글 · 3일 간격 미조치 요약 ── */
const kd = (iso: string) => new Date(new Date(iso).getTime() + 9 * 3600e3);
const dayTxt = (iso: string) => { const n = Math.floor((Date.now() - new Date(iso).getTime()) / 864e5); return n <= 0 ? "오늘" : `${n}일`; };
function remindText(rows: any[]) {
  const title = `미조치 의견 ${rows.length}건`;
  if (rows.length <= 3) {
    return { title, body: rows.map((r, i) => `${i + 1}. ${cut(r.title, 13)}  ${dayTxt(r.created_at)}`).join("\n") };
  }
  const months = new Set(rows.map((r) => kd(r.created_at).getUTCMonth()));
  const cnt = new Map<string, number>();
  for (const r of rows.slice().sort((a, b) => a.created_at < b.created_at ? -1 : 1)) {
    const d = kd(r.created_at);
    const key = months.size === 1 ? `${Math.min(5, Math.floor((d.getUTCDate() - 1) / 7) + 1)}주` : `${d.getUTCMonth() + 1}월`;
    cnt.set(key, (cnt.get(key) || 0) + 1);
  }
  const lead = months.size === 1 ? `${[...months][0] + 1}월 ` : "";
  return { title, body: `${lead}${[...cnt].map(([k, n]) => `${k} ${n}건`).join(" · ")} 미완료` };
}
async function vocJobs(t: ReturnType<typeof kst>, force = false) {
  let sent = 0;
  const { data: aid } = await admin.rpc("voc_admin_id");
  const V = [220];
  if (force) {
    const { data: pend } = await admin.from("voc_posts").select("title,created_at").in("status", ["new", "review"]);
    if (aid && pend) {
      const m = pend.length ? remindText(pend) : { title: "의견 현황", body: "미조치 요청이 없습니다." };
      const r = await sendTo(aid, { title: m.title, body: m.body, url: "./?voc=1", tag: "voc-status", vibrate: V }, 86400);
      return { pending: pend.length, ...r };
    }
    return { pending: 0, subs: 0, ok: 0 };
  }
  const { data: np } = await admin.from("voc_posts").select("id,author,user_id,title").eq("notified_new", false).limit(20);
  for (const p of np || []) {
    await admin.from("voc_posts").update({ notified_new: true }).eq("id", p.id);
    if (aid && p.user_id !== aid) sent += (await sendTo(aid, { title: `의견 접수 · ${cut(p.author, 6)}`, body: cut(p.title, 18), url: "./?voc=1", tag: "voc-new-" + p.id, vibrate: V }, 86400)).ok;
  }
  const { data: dp } = await admin.from("voc_posts").select("id,author,user_id,title").eq("status", "done").eq("done_notified", false).limit(20);
  for (const p of dp || []) {
    await admin.from("voc_posts").update({ done_notified: true }).eq("id", p.id);
    sent += (await sendTo(p.user_id, { title: "요청사항 반영 완료", body: `${cut(p.author, 6)}님 의견 감사합니다!\n${cut(p.title, 18)}`, url: "./?voc=1", tag: "voc-done-" + p.id, vibrate: V }, 86400)).ok;
  }
  await admin.from("voc_posts").update({ done_notified: false }).neq("status", "done").eq("done_notified", true);
  const { data: cm } = await admin.from("voc_comments").select("id,post_id,user_id,author").eq("notified", false).limit(30);
  for (const c of cm || []) {
    await admin.from("voc_comments").update({ notified: true }).eq("id", c.id);
    const { data: p } = await admin.from("voc_posts").select("user_id,title").eq("id", c.post_id).maybeSingle();
    if (!p) continue;
    for (const to of new Set([p.user_id, aid].filter((x) => x && x !== c.user_id))) {
      sent += (await sendTo(to as string, { title: `새 댓글 · ${cut(c.author, 6)}`, body: cut(p.title, 18), url: "./?voc=1", tag: "voc-cm-" + c.id, vibrate: V }, 86400)).ok;
    }
  }
  if (aid && t.min >= 540 && t.min < 570) {
    const last = await cfg("voc_remind_last");
    const gap = last ? (Date.parse(t.day) - Date.parse(last)) / 864e5 : 99;
    if (gap >= 3) {
      const lim = new Date(Date.now() - 3 * 864e5).toISOString();
      const { data: pend } = await admin.from("voc_posts").select("title,created_at").in("status", ["new", "review"]).lte("created_at", lim);
      if (pend && pend.length) {
        await admin.from("push_config").upsert({ k: "voc_remind_last", v: t.day });
        const m = remindText(pend);
        sent += (await sendTo(aid, { title: m.title, body: m.body, url: "./?voc=1", tag: "voc-remind", vibrate: V }, 43200)).ok;
      }
    }
  }
  return sent;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const pub = await vapid();
  if (req.method === "GET") return json({ pub });

  const t = kst();
  const ck = req.headers.get("x-cron-key");
  if (ck) {
    if (ck !== (await cfg("cron_key"))) return json({ error: "forbidden" }, 403);
    let body: any = {}; try { body = await req.json(); } catch (_) {}
    if (body?.vocnow) return json(await vocJobs(t, true));
    const { data: rows } = await admin.from("app_state").select("user_id,data");
    let sent = 0; const detail: unknown[] = [];
    for (const r of rows || []) {
      if (body?.test) { const res = await sendTo(r.user_id, payload(r.data, t)); detail.push(res); sent += res.ok; continue; }
      const st = r.data?.settings || {};
      /* 아침 알림: 끄기(false)를 직접 누른 경우만 제외. 한 번도 안 건드렸으면 기기를 연결한 사람에게 기본으로 보냄 */
      if (st.briefOn === false) continue;
      const [h, m] = String(st.briefTime || "07:30").split(":").map(Number);
      const target = h * 60 + m;
      if (t.min < target || t.min >= target + 30) continue;
      const { data: lg } = await admin.from("push_log").select("day").eq("user_id", r.user_id).eq("day", t.day).maybeSingle();
      if (lg) continue;
      const res = await sendTo(r.user_id, payload(r.data, t));
      /* 실제로 한 기기라도 보냈을 때만 "보냄"으로 기록 — 실패하면 30분 안에 다시 시도 */
      if (res.ok) await admin.from("push_log").insert({ user_id: r.user_id, day: t.day });
      else if (res.subs) detail.push({ user: r.user_id.slice(0, 8), brief: res.errs });
      sent += res.ok;
    }
    if (!body?.test) {
      try { sent += await reminders(rows || [], t); } catch (e) { detail.push(String(e)); }
      try { sent += (await vocJobs(t)) as number; } catch (e) { detail.push("voc:" + String(e)); }
    }
    return json({ sent, detail });
  }

  const jwt = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(jwt);
  if (!u?.user) return json({ error: "unauthorized" }, 401);
  let ub: any = {}; try { ub = await req.json(); } catch (_) {}
  /* 반복 알림 멈추기: 알림을 눌러 앱이 열리면 이 사용자에게는 오늘 더 보내지 않음 */
  if (ub?.stop) {
    await admin.from("push_item_log").insert({ user_id: u.user.id, item_id: "stop:" + String(ub.stop).slice(0, 120), day: t.day });
    return json({ ok: true });
  }
  const { data: row } = await admin.from("app_state").select("data").eq("user_id", u.user.id).maybeSingle();
  const res = await sendTo(u.user.id, payload(row?.data, t));
  return json(res);
});
