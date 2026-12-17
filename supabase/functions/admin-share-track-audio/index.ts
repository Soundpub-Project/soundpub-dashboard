import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "no-store",
};

const reply = (body: Record<string, unknown>, status = 200) => Response.json(body, { status, headers: cors });

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response(null, { headers: cors });
  if (request.method !== "POST") return reply({ error: "Method not allowed" }, 405);

  const token = request.headers.get("Authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return reply({ error: "Sesi login diperlukan." }, 401);

  const url = Deno.env.get("SUPABASE_URL");
  const publicUrl = Deno.env.get("SUPABASE_PUBLIC_URL") || url;
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !publicUrl || !anonKey) return reply({ error: "Penyimpanan audio belum dikonfigurasi." }, 500);

  const options = {
    db: { schema: "soundpub" },
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  };
  const db = createClient(url, anonKey, options);
  const { data: { user } } = await db.auth.getUser(token);
  if (!user) return reply({ error: "Sesi login tidak valid." }, 401);

  const { data: admin, error: roleError } = await db.rpc("is_admin", { user_id: user.id });
  if (roleError) return reply({ error: "Gagal memeriksa akses audio." }, 500);
  if (!admin) return reply({ error: "Link audio hanya tersedia untuk admin." }, 403);

  const body = await request.json().catch(() => null);
  if (typeof body?.track_id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(body.track_id)) {
    return reply({ error: "ID track tidak valid." }, 400);
  }

  const { data: track, error: trackError } = await db.from("tracks")
    .select("audio_url").eq("id", body.track_id).maybeSingle();
  if (trackError) return reply({ error: "Gagal membaca data audio." }, 500);
  if (!track?.audio_url) return reply({ error: "Audio tidak ditemukan." }, 404);

  const { data: path, error: pathError } = await db.rpc("release_media_path", {
    reference: track.audio_url, bucket: "track-audio",
  });
  if (pathError) return reply({ error: "Gagal membaca lokasi penyimpanan audio." }, 500);
  if (typeof path !== "string" || !path) {
    if (track.audio_url.startsWith("https://storage.googleapis.com/")) {
      return reply({ url: track.audio_url, expires_in: null });
    }
    return reply({ error: "Audio belum tersedia di penyimpanan SoundPub." }, 404);
  }

  // Use the same caller session for signing, so Storage RLS still applies.
  let objectPath: string;
  try {
    objectPath = path.split("/").map(decodeURIComponent).join("/");
  } catch {
    return reply({ error: "Lokasi penyimpanan audio tidak valid." }, 400);
  }
  const storage = createClient(publicUrl, anonKey, options).storage;
  const { data, error } = await storage.from("track-audio").createSignedUrl(objectPath, 900);
  if (error || !data?.signedUrl) return reply({ error: "Link audio tidak berhasil dibuat." }, 404);
  return reply({ url: data.signedUrl, expires_in: 900 });
});
