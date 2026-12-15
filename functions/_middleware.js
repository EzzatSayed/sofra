import { handle, J } from './_core.js';

// Cloudflare Pages: one function serves the whole API.
// Everything else falls through to the static build (index.html at the root).
export async function onRequest(context){
  const url = new URL(context.request.url);
  const p = url.pathname;
  if (p === '/health' || p === '/api' || p.startsWith('/api/')){
    const rest = p.replace(/^\/api/, '') || '/';
    const req = new Request(url.origin + rest + url.search, context.request);
    try {
      return await handle(req, context.env);
    } catch(e){
      return J({error:'server', message:String(e && e.message || e).slice(0,140)}, 500, req);
    }
  }
  return context.next();
}
