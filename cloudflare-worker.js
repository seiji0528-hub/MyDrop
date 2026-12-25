// MyDrop：裏ページの高画質写真を、本人だけが読み書きできるようにするCloudflare Worker「mydrop-r2」
// 設定（変更なし）: R2バインディング BUCKET ／ シークレット PRIVATE_CODE（裏ページのパスワード）
//
// ・アップロード、削除、使用量 … Supabaseにログインした本人だけ
// ・裏ページを開く … 本人のログイン ＋ 裏ページのパスワード
// ・写真の表示 … 本人にだけ渡す、1〜2日で切れる鍵（URLの ?t=）

// どれも秘密の値ではない（アプリの config.js にも書いてある）
const SUPABASE_URL = 'https://doeevvuikcxovqihkefw.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_G4qfcMYF67VfFqInuhUDpw_UlYAYTJp';
const OWNER_ID = '90ea80e0-f22f-4e7c-b7c5-6f69894d1338'; // 使ってよいただ1人のユーザーID

const MAX_BYTES = 35 * 1024 * 1024;
const KEY_PATTERN = /^(thumb\/)?[a-z0-9]+\.(jpg|png|webp|gif|heic|heif|avif)$/;
const VIEW_SECRET_KEY = '_system/view-secret'; // KEY_PATTERNに合わないので、外からは読めない

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, X-Code, Content-Type',
  'Access-Control-Max-Age': '86400',
};
function reply(status, body) {
  return new Response(JSON.stringify(body), {
    status, headers: { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// ログイン中の本人か、Supabaseに問い合わせて確かめる
async function isOwner(request) {
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ') || auth.length < 20) return false;
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { Authorization: auth, apikey: SUPABASE_ANON_KEY },
  });
  if (!res.ok) return false;
  const user = await res.json();
  return user.id === OWNER_ID;
}

// 写真を表示するための鍵。元になる秘密の値は、最初に1回だけ自動で作り、非公開バケットに置く
let viewKeyPromise = null;
function viewKey(env) {
  if (!viewKeyPromise) {
    viewKeyPromise = (async () => {
      let obj = await env.BUCKET.get(VIEW_SECRET_KEY);
      if (!obj) {
        // 同時に2回作られても、先に置かれた方だけが残る
        await env.BUCKET.put(VIEW_SECRET_KEY, crypto.getRandomValues(new Uint8Array(32)), {
          onlyIf: { etagDoesNotMatch: '*' },
        });
        obj = await env.BUCKET.get(VIEW_SECRET_KEY);
      }
      return crypto.subtle.importKey('raw', await obj.arrayBuffer(), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
    })();
    viewKeyPromise.catch(() => { viewKeyPromise = null; });
  }
  return viewKeyPromise;
}
async function makeViewToken(env) {
  // 同じ日のうちは同じ鍵になるので、ブラウザが写真を読み込み直さずに済む
  const exp = String((Math.floor(Date.now() / 86400000) + 2) * 86400);
  const sig = await crypto.subtle.sign('HMAC', await viewKey(env), new TextEncoder().encode(exp));
  return exp + '.' + [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function isValidViewToken(env, token) {
  const m = /^(\d{10})\.([0-9a-f]{64})$/.exec(token || '');
  if (!m || Number(m[1]) * 1000 < Date.now()) return false;
  const sig = Uint8Array.from(m[2].match(/../g), h => parseInt(h, 16));
  return crypto.subtle.verify('HMAC', await viewKey(env), sig, new TextEncoder().encode(m[1]));
}

async function totalBytes(env) {
  let bytes = 0, count = 0, cursor;
  do {
    const page = await env.BUCKET.list({ cursor });
    for (const o of page.objects) { bytes += o.size; count++; }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return { bytes, count };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      const url = new URL(request.url);

      if (url.pathname === '/usage' && request.method === 'GET') {
        if (!(await isOwner(request))) return reply(401, { error: 'login' });
        // 裏ページを開くときは、パスワードも一緒に送られてくる
        const code = request.headers.get('X-Code');
        if (code !== null && (!env.PRIVATE_CODE || code !== env.PRIVATE_CODE)) return reply(401, { error: 'code' });
        return reply(200, { ...(await totalBytes(env)), viewToken: await makeViewToken(env) });
      }

      if (url.pathname.startsWith('/file/')) {
        const key = url.pathname.slice('/file/'.length);
        if (!KEY_PATTERN.test(key)) return reply(404, { error: 'not found' });

        if (request.method === 'GET') {
          if (!(await isValidViewToken(env, url.searchParams.get('t')))) return reply(401, { error: 'expired' });
          const obj = await env.BUCKET.get(key);
          if (!obj) return reply(404, { error: 'not found' });
          return new Response(obj.body, {
            headers: {
              ...CORS,
              'Content-Type': (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream',
              'Cache-Control': 'private, max-age=86400',
              'X-Content-Type-Options': 'nosniff',
            },
          });
        }

        if (!(await isOwner(request))) return reply(401, { error: 'login' });
        if (request.method === 'PUT') {
          if (Number(request.headers.get('Content-Length') || 0) > MAX_BYTES) return reply(413, { error: 'too large' });
          const type = request.headers.get('Content-Type') || '';
          await env.BUCKET.put(key, request.body, {
            httpMetadata: { contentType: type.startsWith('image/') ? type : 'application/octet-stream' },
          });
          return reply(200, { ok: true });
        }
        if (request.method === 'DELETE') {
          await env.BUCKET.delete(key);
          return reply(200, { ok: true });
        }
      }
      return reply(404, { error: 'not found' });
    } catch (e) {
      console.error(e);
      return reply(500, { error: 'server' });
    }
  },
};
