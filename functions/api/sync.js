/**
 * Lumi 云同步中转（Cloudflare Pages Functions）
 *
 * 路由：POST /api/sync
 * 存储：Cloudflare KV（需在 Pages 项目 Settings → Functions → KV bindings
 *      绑定一个命名空间，变量名必须是 LUMI_SYNC）
 *
 * 隐私：这里只存密文。加密/解密全在浏览器里做（AES-GCM + PBKDF2），
 *      密码和 API Key 永远不会发到这里，服务端看不到明文。
 *
 * 请求体：
 *   { action: "get"|"put", room: <16位十六进制>, data?: <密文字符串> }
 *   room 由浏览器用同步码做 SHA-256 后取前 16 位生成，明文同步码不落云端。
 */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: Object.assign({}, CORS, { "Content-Type": "application/json" })
  });
}

export async function onRequest(context) {
  const request = context.request;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS });
  }
  if (request.method !== "POST") {
    return json({ ok: false, error: "仅支持 POST" }, 405);
  }

  const kv = context.env && context.env.LUMI_SYNC;
  if (!kv) {
    return json({ ok: false, error: "云端存储未配置：请在 Cloudflare Pages → Settings → Functions → KV bindings 绑定名为 LUMI_SYNC 的 KV 命名空间" }, 503);
  }

  let body = {};
  try { body = await request.json(); } catch (e) {
    return json({ ok: false, error: "body 不是 JSON" }, 400);
  }

  const action = String(body.action || "");
  const room = String(body.room || "");

  // room 必须是 16 位十六进制（由浏览器哈希生成），防止乱写他人命名空间
  if (!/^[0-9a-f]{16}$/.test(room)) {
    return json({ ok: false, error: "同步码格式不正确" }, 400);
  }
  const key = "lumi_sync_" + room;

  try {
    if (action === "get") {
      const data = await kv.get(key);
      return json({ ok: true, data: data || null });
    }
    if (action === "put") {
      const data = String(body.data || "");
      if (!data) return json({ ok: false, error: "数据为空" }, 400);
      if (data.length > 8 * 1024 * 1024) {
        return json({ ok: false, error: "数据过大（上限 8MB）" }, 413);
      }
      await kv.put(key, data);
      return json({ ok: true });
    }
    return json({ ok: false, error: "未知操作" }, 400);
  } catch (e) {
    return json({ ok: false, error: "云端读写失败：" + (e && e.message || e) }, 500);
  }
}
