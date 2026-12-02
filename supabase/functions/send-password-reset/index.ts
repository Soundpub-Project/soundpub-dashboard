// Retired: native GoTrue handles account recovery and email confirmation.
Deno.serve((req) => new Response(req.method === 'OPTIONS' ? null : JSON.stringify({ error: 'Legacy auth endpoint retired; use GoTrue.' }), {
  status: req.method === 'OPTIONS' ? 204 : 410,
  headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Content-Type': 'application/json' },
}))
