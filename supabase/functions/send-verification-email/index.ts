import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1'

const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
}
const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status, headers })

// Compatibility endpoint: never issue profile tokens or trust client-supplied identity.
Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers })
  if (req.method !== 'POST') return reply(405, { error: 'Method not allowed' })

  const bearer = req.headers.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1]
  if (!bearer) return reply(401, { error: 'Authentication required' })

  try {
    const url = Deno.env.get('SUPABASE_URL')!
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const auth = createClient(url, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
    const { data: { user }, error: authError } = await auth.auth.getUser(bearer)
    if (authError || !user?.id || !user.email) return reply(401, { error: 'Authentication required' })

    const body = await req.json().catch(() => ({}))
    if (!body || typeof body !== 'object' || Array.isArray(body)) return reply(400, { error: 'Invalid request' })
    if ((body.userId !== undefined && body.userId !== user.id) ||
        (body.email !== undefined && (typeof body.email !== 'string' || body.email.toLowerCase() !== user.email.toLowerCase()))) {
      return reply(403, { error: 'Account mismatch' })
    }
    if (user.email_confirmed_at) return reply(409, { error: 'Email already confirmed' })

    const db = createClient(url, serviceKey, {
      db: { schema: Deno.env.get('DATABASE_SCHEMA') || Deno.env.get('SUPABASE_DB_SCHEMA') || 'Soundpub' },
      auth: { autoRefreshToken: false, persistSession: false },
    })
    // Trusted, persistent throttle; errors fail closed. No isResend bypass.
    const { data: limit, error: limitError } = await db.rpc('check_rate_limit', {
      p_identifier: user.id,
      p_action_type: 'email_verification',
      p_max_attempts: 5,
      p_window_minutes: 60,
    })
    if (limitError || !limit || typeof limit.allowed !== 'boolean') {
      console.error('Verification rate limit unavailable', limitError)
      return reply(503, { error: 'Verification temporarily unavailable' })
    }
    if (!limit.allowed) return reply(429, { error: 'Too many verification emails sent', retry_after_seconds: limit.retry_after_seconds || 3600 })

    const { error: resendError } = await auth.auth.resend({ type: 'signup', email: user.email })
    if (resendError) {
      console.error('GoTrue verification resend failed', resendError)
      return reply(503, { error: 'Verification temporarily unavailable' })
    }
    return reply(200, { success: true, message: 'Verification email sent' })
  } catch (error) {
    console.error('Verification request failed', error)
    return reply(503, { error: 'Verification temporarily unavailable' })
  }
})
