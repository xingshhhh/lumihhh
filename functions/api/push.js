/**
 * Lumi 到点提醒 · Web Push（Cloudflare Pages Functions）
 *
 * 路由：
 *   POST /api/push?action=subscribe  保存推送订阅（body: subscription, lastActive, name）
 *   POST /api/push?action=touch      更新"最后活跃时间"（每次聊天调用）
 *   POST /api/push?action=unsubscribe 取消订阅
 *   GET|POST /api/push?action=tick   定时检查：被外部 cron 每隔几分钟调用一次，
 *                                    发现某人很久没来就给他发一条推送
 *
 * 存储：Cloudflare KV（绑定名 LUMI_SYNC，与云同步共用）
 *   push_sub:<id>  = JSON { endpoint, keys, lastActive, name, lastNotified }
 *
 * 隐私：只存推送端点与"最后活跃时间"，不存任何对话内容。
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

// VAPID（应用服务器身份密钥）。改自己的值即可，前端必须用同一个公钥。
const VAPID_PUBLIC = "BGtuCe77w-tn3pQH9zLg_3olNIe5DwwauJkYcTo8fGFVYjxYEzvNfn3BYPP-zRnsjVcrGcH0isy1PUwh2vWsfII";
const VAPID_PRIVATE = "OZlSU0bcgQiwVWZMNZveY9ixoDGR5d146fJOikXo-nM";
const VAPID_SUBJECT = "mailto:lumi@example.com";

// 到点阈值：最后活跃超过这个时长才提醒（默认 5 小时，和页面内逻辑一致）
const IDLE_MS = 5 * 60 * 60 * 1000;
// 两次提醒最小间隔（避免刷屏）
const RENOTIFY_MS = 6 * 60 * 60 * 1000;

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({}, CORS, { "Content-Type": "application/json" })
  });
}

/* ---------- base64url 工具 ---------- */
function b64uToBytes(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function bytesToB64u(bytes) {
  let s = "";
  const arr = new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i++) s += String.fromCharCode(arr[i]);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function concatBytes() {
  const parts = Array.prototype.slice.call(arguments);
  let len = 0;
  parts.forEach(function (p) { len += p.length; });
  const out = new Uint8Array(len);
  let off = 0;
  parts.forEach(function (p) { out.set(p, off); off += p.length; });
  return out;
}

/* ---------- VAPID：把私钥导入成可签名的 key ---------- */
async function importVapidPrivate() {
  const d = b64uToBytes(VAPID_PRIVATE);
  const pub = b64uToBytes(VAPID_PUBLIC);      // 65 字节：04 || X || Y
  const x = pub.slice(1, 33), y = pub.slice(33, 65);
  return crypto.subtle.importKey(
    "jwk",
    {
      kty: "EC", crv: "P-256",
      d: bytesToB64u(d),
      x: bytesToB64u(x),
      y: bytesToB64u(y),
      ext: true
    },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"]
  );
}
async function vapidAuthHeader(endpoint) {
  const aud = new URL(endpoint).origin;
  const header = bytesToB64u(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = bytesToB64u(new TextEncoder().encode(JSON.stringify({
    aud: aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: VAPID_SUBJECT
  })));
  const signingInput = header + "." + payload;
  const key = await importVapidPrivate();
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    new TextEncoder().encode(signingInput)
  );
  const jwt = signingInput + "." + bytesToB64u(new Uint8Array(sig));
  return "vapid t=" + jwt + ", k=" + VAPID_PUBLIC;
}

/* ---------- 加密 payload（RFC 8291 aes128gcm）---------- */
async function encryptPayload(subscription, payloadText) {
  const uaPublic = b64uToBytes(subscription.keys.p256dh);   // 65B
  const authSecret = b64uToBytes(subscription.keys.auth);   // 16B

  // 1) 生成临时 ECDH 密钥对
  const localKeys = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]
  );
  const localPubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", localKeys.publicKey)); // 65B

  // 2) 与订阅方公钥做 ECDH
  const uaKey = await crypto.subtle.importKey(
    "raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []
  );
  const shared = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaKey }, localKeys.privateKey, 256
  ));

  // 3) HKDF：auth secret 作为 salt，先派生出 PRK
  const prkKey = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveBits"]);
  const keyInfo = concatBytes(
    new TextEncoder().encode("WebPush: info\0"),
    uaPublic, localPubRaw
  );
  const ikm = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: authSecret, info: keyInfo },
    prkKey, 256
  ));

  // 4) 再派生 CEK 与 NONCE
  const ikmKey = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt, info: new TextEncoder().encode("Content-Encoding: aes128gcm\0") },
    ikmKey, 128
  ));
  const nonce = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: salt, info: new TextEncoder().encode("Content-Encoding: nonce\0") },
    ikmKey, 96
  ));

  // 5) AES-GCM 加密（末尾加 0x02 分隔符，符合 aes128gcm 记录格式）
  const aesKey = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const plain = concatBytes(new TextEncoder().encode(payloadText), new Uint8Array([2]));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce, tagLength: 128 }, aesKey, plain));

  // 6) 组装 aes128gcm 头：salt(16) | rs(4) | idlen(1) | keyid(65) | cipher
  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096);
  return concatBytes(salt, rs, new Uint8Array([localPubRaw.length]), localPubRaw, cipher);
}

async function sendPush(subscription, obj) {
  const body = await encryptPayload(subscription, JSON.stringify(obj));
  const auth = await vapidAuthHeader(subscription.endpoint);
  const res = await fetch(subscription.endpoint, {
    method: "POST",
    headers: {
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      "TTL": "86400",
      "Authorization": auth
    },
    body: body
  });
  return res.status;   // 201 成功，404/410 表示订阅失效
}

/* ---------- 主入口 ---------- */
export async function onRequest(context) {
  const { request, env } = context;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  const url = new URL(request.url);
  const action = url.searchParams.get("action") || "";
  const kv = env && env.LUMI_SYNC;
  if (!kv) return json({ ok: false, error: "云端存储未配置（KV 绑定 LUMI_SYNC）" }, 503);

  if (action === "subscribe") {
    let body = {};
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: "body 不是 JSON" }, 400); }
    const sub = body.subscription;
    if (!sub || !sub.endpoint || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
      return json({ ok: false, error: "订阅信息不完整" }, 400);
    }
    const id = String(body.id || "").slice(0, 40) || bytesToB64u(crypto.getRandomValues(new Uint8Array(12)));
    const rec = {
      endpoint: sub.endpoint,
      keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth },
      lastActive: Number(body.lastActive) || Date.now(),
      name: String(body.name || "TA").slice(0, 20),
      lastNotified: 0,
      // 用户本地时区偏移（分钟，东八区=480）：用来判断对方那边是不是深夜
      tzOffset: Number.isFinite(Number(body.tzOffset)) ? Number(body.tzOffset) : 480,
      // 对话模式：assistant 才做夜间免打扰；roleplay 不限时间
      mode: body.mode === "assistant" ? "assistant" : "roleplay"
    };
    await kv.put("push_sub_" + id, JSON.stringify(rec));
    return json({ ok: true, id: id });
  }

  if (action === "touch") {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const id = String(body.id || "");
    if (!id) return json({ ok: false, error: "缺少 id" }, 400);
    const raw = await kv.get("push_sub_" + id);
    if (!raw) return json({ ok: false, error: "订阅不存在" }, 404);
    let rec; try { rec = JSON.parse(raw); } catch (e) { return json({ ok: false, error: "记录损坏" }, 500); }
    rec.lastActive = Date.now();
    rec.lastNotified = 0;            // 回来了就重置提醒冷却
    if (body.name) rec.name = String(body.name).slice(0, 20);
    if (body.mode) rec.mode = body.mode === "assistant" ? "assistant" : "roleplay";   // 同步当前模式
    if (Number.isFinite(Number(body.tzOffset))) rec.tzOffset = Number(body.tzOffset);
    await kv.put("push_sub_" + id, JSON.stringify(rec));
    return json({ ok: true });
  }

  if (action === "unsubscribe") {
    let body = {};
    try { body = await request.json(); } catch (e) {}
    const id = String(body.id || "");
    if (id) await kv.delete("push_sub_" + id);
    return json({ ok: true });
  }

  if (action === "mute") {
    // 用户说"这个点别推送"：记下免打扰时段 / 单次静音
    let body = {};
    try { body = await request.json(); } catch (e) { return json({ ok: false, error: "body 不是 JSON" }, 400); }
    const id = String(body.id || "");
    if (!id) return json({ ok: false, error: "缺少 id" }, 400);
    const raw = await kv.get("push_sub_" + id);
    if (!raw) return json({ ok: false, error: "订阅不存在" }, 404);
    let rec; try { rec = JSON.parse(raw); } catch (e) { return json({ ok: false, error: "记录损坏" }, 500); }
    if (body.quiet && Number.isFinite(Number(body.quiet.from)) && Number.isFinite(Number(body.quiet.to))) {
      rec.quiet = { from: Number(body.quiet.from), to: Number(body.quiet.to) };
    } else {
      delete rec.quiet;
    }
    rec.muteUntil = Number(body.muteUntil) || 0;
    if (Number.isFinite(Number(body.tzOffset))) rec.tzOffset = Number(body.tzOffset);
    await kv.put("push_sub_" + id, JSON.stringify(rec));
    return json({ ok: true, quiet: rec.quiet || null, muteUntil: rec.muteUntil });
  }

  if (action === "tick") {
    // 定时检查：只允许带正确 key 的调用（防止被外部刷）
    const needKey = env && env.PUSH_TICK_KEY;
    if (needKey) {
      const gotKey = url.searchParams.get("key") || "";
      if (gotKey !== needKey) return json({ ok: false, error: "无权调用" }, 403);
    }
    const now = Date.now();
    // 节流：60 分钟内只真正执行一次，被外部频繁调用也无害
    const lastTick = Number(await kv.get("push_last_tick") || 0);
    if (now - lastTick < 60 * 60 * 1000) {
      return json({ ok: true, skipped: true, reason: "距离上次检查不足 1 小时" });
    }
    await kv.put("push_last_tick", String(now));
    let cursor = null, checked = 0, sent = 0, removed = 0;
    do {
      const listOpts = { prefix: "push_sub_" };
      if (cursor) listOpts.cursor = cursor;
      const page = await kv.list(listOpts);
      for (const k of page.keys) {
        checked++;
        const raw = await kv.get(k.name);
        if (!raw) continue;
        let rec; try { rec = JSON.parse(raw); } catch (e) { continue; }
        const idle = now - (rec.lastActive || 0);
        const sinceNotify = now - (rec.lastNotified || 0);
        if (idle < IDLE_MS) continue;                    // 还没到点
        if (rec.lastNotified && sinceNotify < RENOTIFY_MS) continue;  // 刚提醒过

        // 按对方本地时间判断：只有「助手模式」深夜静默；「角色扮演」不限时间
        const tz = Number.isFinite(Number(rec.tzOffset)) ? Number(rec.tzOffset) : 480;
        const localMin = ((new Date(now).getUTCHours() * 60 + new Date(now).getUTCMinutes() + tz) % 1440 + 1440) % 1440;
        const localHour = Math.floor(localMin / 60);
        const isAssistant = rec.mode === "assistant";

        // 用户明确说过的时间优先：单次静音 / 自定义免打扰时段
        if (rec.muteUntil && now < Number(rec.muteUntil)) continue;
        if (rec.quiet) {
          const f = Number(rec.quiet.from), t = Number(rec.quiet.to);
          const inRange = f <= t ? (localHour >= f && localHour < t) : (localHour >= f || localHour < t);
          if (inRange) continue;
        } else if (isAssistant && (localHour >= 23 || localHour < 7)) {
          continue;   // 用户没说 → 助手模式默认 23:00~07:00 不打扰（与聊天睡眠时段一致）
        }

        try {
          const status = await sendPush(rec, {
            title: isAssistant ? (rec.name + " 提醒你") : (rec.name + " 在等你"),
            body: isAssistant
              ? "之前聊的事还没说完，等你回来接着看"
              : "好久没聊了，我有点想你了……回来说句话吧",
            tag: "lumi-waiting"
          });
          if (status === 404 || status === 410) {
            await kv.delete(k.name); removed++;           // 订阅已失效，清掉
          } else {
            rec.lastNotified = now;
            await kv.put(k.name, JSON.stringify(rec));
            sent++;
          }
        } catch (e) { /* 单条失败不影响其它 */ }
      }
      cursor = page.list_complete ? null : page.cursor;
    } while (cursor);
    return json({ ok: true, checked: checked, sent: sent, removed: removed });
  }

  // 返回公钥，供前端订阅时使用
  if (action === "vapid") return json({ ok: true, publicKey: VAPID_PUBLIC });

  return json({ ok: false, error: "未知 action" }, 400);
}
