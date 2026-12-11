/**
 * Minimal Cloudflare Worker reverse proxy for Supabase Auth & REST API.
 *
 * When direct access to `*.supabase.co` is blocked or unstable on a reader's
 * network, deploying this Worker gives you an HTTPS endpoint you can paste into
 * Settings -> Custom sync service address.
 *
 * Deploy steps (Cloudflare Dashboard or Wrangler):
 *   1. Create a new Worker and paste this entire file.
 *   2. Deploy it (optionally bind your own custom domain for reliable access).
 *   3. Paste the Worker URL (e.g. https://your-worker.example.com) into
 *      Essay Reader -> Settings -> Account & sync -> Custom sync service address.
 */

const UPSTREAM = 'https://ejnrmtkcigjwbubcxbgy.supabase.co';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, accept, prefer, x-client-info',
  'Access-Control-Max-Age': '86400',
};

export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const incoming = new URL(request.url);
    if (!incoming.pathname.startsWith('/auth/v1/') && !incoming.pathname.startsWith('/rest/v1/')) {
      return new Response('Not found', { status: 404, headers: CORS_HEADERS });
    }

    const target = `${UPSTREAM}${incoming.pathname}${incoming.search}`;
    const headers = new Headers(request.headers);
    headers.delete('host');

    const upstreamRes = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
    });

    const outHeaders = new Headers(upstreamRes.headers);
    for (const [k, v] of Object.entries(CORS_HEADERS)) outHeaders.set(k, v);

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      statusText: upstreamRes.statusText,
      headers: outHeaders,
    });
  },
};
