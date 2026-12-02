import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
const getDatabaseSchema = () => Deno.env.get('DATABASE_SCHEMA') || Deno.env.get('SUPABASE_DB_SCHEMA') || 'Soundpub'

const createSoundpubClient = (supabaseUrl: string, supabaseKey: string, options: any = {}) => {
  const existingDb = options.db || {}
  return createClient(supabaseUrl, supabaseKey, {
    ...options,
    db: { ...existingDb, schema: getDatabaseSchema() },
  })
}


const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

function base64urlDecode(str: string) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWT format");
  return JSON.parse(new TextDecoder().decode(base64urlDecode(parts[1])));
}

async function importRSAKey(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"]
  );
}

async function verifyJwt(
  token: string,
  realmUrl: string
): Promise<Record<string, unknown>> {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid JWT");

  const header = JSON.parse(
    new TextDecoder().decode(base64urlDecode(parts[0]))
  );
  if (header.alg !== "RS256") throw new Error("Invalid JWT algorithm");
  const kid = header.kid;
  if (!kid) throw new Error("No kid in JWT header");

  const jwksUrl = `${realmUrl}/protocol/openid-connect/certs`;
  const jwksResp = await fetch(jwksUrl);
  if (!jwksResp.ok) throw new Error(`Failed to fetch JWKS: ${jwksResp.status}`);
  const jwks = await jwksResp.json();

  const jwk = jwks.keys?.find(
    (k: Record<string, string>) => k.kid === kid && k.kty === "RSA"
  );
  if (!jwk) throw new Error(`No matching JWK for kid: ${kid}`);

  const key = await importRSAKey(jwk);
  const signatureBytes = base64urlDecode(parts[2]);
  const dataBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);

  const valid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    signatureBytes,
    dataBytes
  );
  if (!valid) throw new Error("Invalid JWT signature");

  const payload = decodeJwtPayload(token);

  if (payload.iss !== realmUrl) {
    throw new Error(`Invalid issuer: ${payload.iss}`);
  }

  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(payload.exp) || (payload.exp as number) <= now) {
    throw new Error("Token expired");
  }
  if (!Number.isSafeInteger(payload.iat) || (payload.iat as number) > now + 60) {
    throw new Error("Invalid token issued-at time");
  }
  if (payload.nbf !== undefined &&
      (!Number.isSafeInteger(payload.nbf) || (payload.nbf as number) > now + 30)) {
    throw new Error("Token not yet valid");
  }

  return payload;
}

class SsoExchangeError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

function hasAudience(payload: Record<string, unknown>, allowed: string[]): boolean {
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  return audiences.every((aud) => typeof aud === "string") && audiences.some((aud) => allowed.includes(aud));
}

async function verifyIdentityToken(
  idToken: string,
  accessToken: string,
  accessClaims: Record<string, unknown>,
  realmUrl: string,
  clientId: string,
  fromCodeExchange: boolean,
): Promise<Record<string, unknown>> {
  const identity = await verifyJwt(idToken, realmUrl);
  const hasMultipleAudiences = Array.isArray(identity.aud) && identity.aud.length > 1;
  if (!hasAudience(identity, [clientId]) ||
      (identity.azp !== undefined && identity.azp !== clientId) ||
      (hasMultipleAudiences && identity.azp !== clientId)) {
    throw new SsoExchangeError("Invalid audience", 401);
  }

  if (idToken === accessToken || (identity.typ !== undefined && identity.typ !== "ID") ||
      typeof accessClaims.sub !== "string" || !accessClaims.sub.trim() || identity.sub !== accessClaims.sub ||
      (typeof identity.sid === "string" && typeof accessClaims.sid === "string" && identity.sid !== accessClaims.sid)) {
    throw new SsoExchangeError("Invalid ICCN token pair", 401);
  }

  if (identity.at_hash !== undefined) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(accessToken));
    const half = String.fromCharCode(...new Uint8Array(digest, 0, 16));
    const expectedHash = btoa(half).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    if (identity.at_hash !== expectedHash) throw new SsoExchangeError("Invalid ICCN token pair", 401);
  } else if (!fromCodeExchange &&
      (typeof identity.sid !== "string" || !identity.sid || identity.sid !== accessClaims.sid)) {
    throw new SsoExchangeError("Invalid ICCN token pair", 401);
  }

  return identity;
}

async function exchangeAuthorizationCode(
  realmUrl: string,
  clientId: string,
  code: string,
  redirectUri: string,
  codeVerifier?: string | null,
  clientSecret?: string | null
): Promise<{ accessToken: string; idToken?: string }> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code,
  });

  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  if (codeVerifier) {
    body.set("code_verifier", codeVerifier);
  }

  const tokenResp = await fetch(`${realmUrl}/protocol/openid-connect/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });

  const tokenData = await tokenResp.json().catch(() => ({}));
  if (!tokenResp.ok || typeof tokenData?.access_token !== "string" || !tokenData.access_token) {
    const providerError = tokenData?.error;
    const isClientError = providerError === "invalid_client" || providerError === "unauthorized_client";
    const isInvalidGrant = providerError === "invalid_grant";
    console.warn("ICCN code exchange failed", {
      status: tokenResp.status,
      code: isClientError || isInvalidGrant ? providerError : "unexpected_response",
    });
    if (isInvalidGrant) throw new SsoExchangeError("Kode login ICCN sudah tidak berlaku. Mulai login ICCN lagi.", 401);
    throw new SsoExchangeError("Login ICCN sedang tidak tersedia. Coba lagi nanti.", 502);
  }

  return {
    accessToken: tokenData.access_token,
    idToken: typeof tokenData.id_token === "string" ? tokenData.id_token : undefined,
  };
}

function resolveSsoClientId(configuredClientId: string | undefined, realm: string): string {
  const clientId = configuredClientId?.trim();

  if (!clientId || clientId === realm || clientId === "playground" || clientId === "PORTALICCN" ||
    (realm === "PORTALICCN" && clientId === "Soundpub")) {
    console.warn(
      "SSO_CLIENT_ID is missing or uses a legacy value; using soundpub"
    );
    return "soundpub";
  }

  return clientId;
}

async function waitForProfile(
  supabaseAdmin: ReturnType<typeof createSoundpubClient>,
  userId: string,
  maxRetries = 10,
  delayMs = 300
): Promise<boolean> {
  for (let i = 0; i < maxRetries; i++) {
    const { data } = await supabaseAdmin
      .from("profiles")
      .select("id")
      .eq("id", userId)
      .maybeSingle();
    if (data) return true;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  return false;
}

async function syncProfile(
  supabaseAdmin: ReturnType<typeof createSoundpubClient>,
  userId: string,
  updates: Record<string, unknown>
): Promise<void> {
  const { error } = await supabaseAdmin
    .from("profiles")
    .update(updates)
    .eq("id", userId);

  if (error) {
    console.error("Profile update error:", error);
    throw new Error(`Failed to update profile: ${error.message}`);
  }

  const { data: verify } = await supabaseAdmin
    .from("profiles")
    .select("sso_provider, parent_label_id")
    .eq("id", userId)
    .single();

  if (!verify?.sso_provider || !verify?.parent_label_id) {
    throw new Error(
      `Profile sync verification failed: sso_provider=${verify?.sso_provider}, parent_label_id=${verify?.parent_label_id}`
    );
  }
}

async function ensureArtistRole(
  supabaseAdmin: ReturnType<typeof createSoundpubClient>,
  userId: string
): Promise<void> {
  const { data: currentRole } = await supabaseAdmin
    .from("user_roles")
    .select("role")
    .eq("user_id", userId)
    .maybeSingle();

  if (currentRole?.role === "user") {
    await supabaseAdmin
      .from("user_roles")
      .update({ role: "artist" })
      .eq("user_id", userId);
  }
}

async function ensureArtistEntry(
  supabaseAdmin: ReturnType<typeof createSoundpubClient>,
  labelId: string,
  name: string
): Promise<void> {
  const { data: existingArtist } = await supabaseAdmin
    .from("artists")
    .select("id")
    .eq("label_id", labelId)
    .eq("name", name)
    .maybeSingle();

  if (!existingArtist) {
    await supabaseAdmin.from("artists").insert({
      label_id: labelId,
      name: name,
    });
  }
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

async function resolveIccnMediaLabelId(
  supabaseAdmin: ReturnType<typeof createSoundpubClient>,
  configuredLabelId: string | null
): Promise<string> {
  if (isUuid(configuredLabelId)) {
    return configuredLabelId;
  }

  console.warn(
    configuredLabelId
      ? "Invalid ICCN_MEDIA_LABEL_ID secret, falling back to ICCN profile lookup"
      : "Missing ICCN_MEDIA_LABEL_ID secret, falling back to ICCN profile lookup"
  );

  const { data: labelProfile, error } = await supabaseAdmin
    .from("profiles")
    .select("id")
    .eq("email", "halo.iccn@gmail.com")
    .maybeSingle();

  if (error) {
    console.error("ICCN label lookup error:", error);
    throw new Error(`Failed to resolve ICCN Media label: ${error.message}`);
  }

  if (!isUuid(labelProfile?.id)) {
    throw new Error("ICCN Media label is not configured correctly");
  }

  return labelProfile.id;
}

function getErrorStatus(message: string): number {
  if (
    message.startsWith("Invalid JWT") ||
    message.startsWith("Invalid issuer") ||
    message.startsWith("Invalid azp") ||
    message.startsWith("Token expired") ||
    message.startsWith("No kid in JWT header")
  ) {
    return 401;
  }

  return 500;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const { keycloak_token, keycloak_id_token, code, redirect_uri, code_verifier } = await req.json();
    if (!keycloak_token && !code) {
      return new Response(
        JSON.stringify({ error: "keycloak_token or code is required" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const configuredClientId = Deno.env.get("SSO_CLIENT_ID");
    const realm = Deno.env.get("SSO_REALM") || "playground";
    const clientId = resolveSsoClientId(configuredClientId, realm);
    let realmUrl = Deno.env.get("SSO_REALM_URL") || "";
    if (!realmUrl) {
      const base = Deno.env.get("SSO_BASE_URL") || "https://sso.iccn.or.id";
      realmUrl = `${base.replace(/\/$/, "")}/realms/${realm}`;
    } else if (!/\/realms\//.test(realmUrl)) {
      realmUrl = `${realmUrl.replace(/\/$/, "")}/realms/${realm}`;
    } else {
      realmUrl = realmUrl.replace(/\/$/, "");
    }
    console.log("SSO: using realmUrl:", realmUrl);
    console.log("SSO: using clientId:", JSON.stringify(clientId), "len:", clientId.length);

    const fromCodeExchange = !keycloak_token;
    const { accessToken, idToken } = fromCodeExchange
      ? await exchangeAuthorizationCode(realmUrl, clientId, code, redirect_uri, code_verifier ?? null, Deno.env.get("SSO_CLIENT_SECRET"))
      : { accessToken: keycloak_token, idToken: typeof keycloak_id_token === "string" ? keycloak_id_token : undefined };

    const payload = await verifyJwt(accessToken, realmUrl);

    // Validate azp (authorized party) matches our client ID
    if (payload.azp !== clientId) {
      return new Response(
        JSON.stringify({ error: `Invalid azp: ${payload.azp}` }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    const expectedAudience = Deno.env.get("SSO_EXPECTED_AUDIENCE")?.trim();
    const hasAccessAudience = hasAudience(payload, expectedAudience ? [expectedAudience] : [clientId, "account"]);
    if (expectedAudience && !hasAccessAudience) throw new SsoExchangeError("Invalid audience", 401);
    const identity = idToken && (fromCodeExchange || !hasAccessAudience)
      ? await verifyIdentityToken(idToken, accessToken, payload, realmUrl, clientId, fromCodeExchange)
      : undefined;
    if (!hasAccessAudience && !identity) {
      console.warn("ICCN token audience could not be confirmed", { idTokenPresent: !!idToken });
      throw new SsoExchangeError("Invalid audience", 401);
    }

    const resourceAccess = payload.resource_access as Record<string, { roles?: string[] }> | undefined;
    const clientRoles = resourceAccess?.[clientId]?.roles;
    if (!Array.isArray(clientRoles) || !clientRoles.some((role) => typeof role === "string" && role.trim())) {
      return new Response(
        JSON.stringify({ error: "No access role for this application" }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const email = identity?.email ?? payload.email;
    const emailVerified = identity?.email_verified ?? (email === payload.email ? payload.email_verified : undefined);
    const ssoSubject = payload.sub;
    if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        typeof ssoSubject !== "string" || !ssoSubject.trim()) {
      return new Response(JSON.stringify({ error: "Valid SSO identity required" }),
        { status: 401, headers: { ...corsHeaders, "Content-Type": "application/json" } });
    }
    if (emailVerified !== true) {
      return new Response(
        JSON.stringify({ error: "Verified email required" }),
        { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }
    const fullnameFromSso = (identity?.fullname as string) || (payload.fullname as string) || null;
    const name =
      fullnameFromSso ||
      (identity?.name as string) || (payload.name as string) ||
      (payload.preferred_username as string) ||
      email.split("@")[0];
    const avatarFromSso = (payload.avatar as string) || null;
    const phoneFromSso = (payload.phone as string) || null;
    const cityFromSso = (payload.city as string) || null;
    const provinceFromSso = (payload.province as string) || null;
    const ssoUserId = ssoSubject;
    const ssoUserType = (payload.type as string) || null;

    if (!email) {
      return new Response(
        JSON.stringify({ error: "No email in token" }),
        { status: 400, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

    if (!supabaseUrl || !serviceRoleKey) {
      console.error("Missing backend admin configuration secrets");
      return new Response(
        JSON.stringify({ error: "Backend admin configuration is missing" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const supabaseAdmin = createSoundpubClient(supabaseUrl, serviceRoleKey, {
      auth: { autoRefreshToken: false, persistSession: false },
    });

    const iccnMediaLabelId = await resolveIccnMediaLabelId(
      supabaseAdmin,
      Deno.env.get("ICCN_MEDIA_LABEL_ID") ?? null
    );

    const { data: existingProfile } = await supabaseAdmin
      .from("profiles")
      .select("id, email, sso_provider, parent_label_id, avatar_url, phone, city, province, sso_user_id, sso_user_type, artist_profile_completed, status")
      .eq("email", email)
      .maybeSingle();

    let userId: string;

    if (existingProfile) {
      const privilegedRoles = ["admin", "superadmin"];
      const { data: currentRole } = await supabaseAdmin
        .from("user_roles").select("role").eq("user_id", existingProfile.id).maybeSingle();
      if (privilegedRoles.includes(String(currentRole?.role || "").toLowerCase()) ||
          String(existingProfile.status || "").toLowerCase() !== "active") {
        return new Response(JSON.stringify({ error: "Account cannot be linked automatically" }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      if (existingProfile.sso_provider && existingProfile.sso_provider !== "iccn") {
        return new Response(JSON.stringify({ error: "Account uses another identity provider" }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      if (existingProfile.sso_user_id && existingProfile.sso_user_id !== ssoUserId) {
        return new Response(JSON.stringify({ error: "SSO identity mismatch" }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      if (String(existingProfile.email).toLowerCase() !== email.toLowerCase()) {
        return new Response(JSON.stringify({ error: "Account email mismatch" }),
          { status: 403, headers: { ...corsHeaders, "Content-Type": "application/json" } });
      }
      userId = existingProfile.id;

      // Only update fields that are NOT already set â€” never overwrite existing data
      const updates: Record<string, unknown> = {};
      if (!existingProfile.sso_provider) updates.sso_provider = "iccn";
      if (!existingProfile.parent_label_id) updates.parent_label_id = iccnMediaLabelId;
      if (!existingProfile.avatar_url && avatarFromSso) updates.avatar_url = avatarFromSso;
      if (!(existingProfile as Record<string, unknown>).phone && phoneFromSso) updates.phone = phoneFromSso;
      if (!(existingProfile as Record<string, unknown>).city && cityFromSso) updates.city = cityFromSso;
      if (!(existingProfile as Record<string, unknown>).province && provinceFromSso) updates.province = provinceFromSso;
      if (!(existingProfile as Record<string, unknown>).sso_user_id && ssoUserId) updates.sso_user_id = ssoUserId;
      if (!(existingProfile as Record<string, unknown>).sso_user_type && ssoUserType) updates.sso_user_type = ssoUserType;

      if (Object.keys(updates).length > 0) {
        // Preserve existing values â€” only fill in what's missing
        updates.sso_provider = updates.sso_provider || existingProfile.sso_provider;
        updates.parent_label_id = updates.parent_label_id || existingProfile.parent_label_id;

        await syncProfile(supabaseAdmin, userId, updates);
      }

      await ensureArtistRole(supabaseAdmin, userId);
      await ensureArtistEntry(supabaseAdmin, iccnMediaLabelId, name);
    } else {
      const randomPassword = crypto.randomUUID() + crypto.randomUUID();
      const { data: newUser, error: createError } =
        await supabaseAdmin.auth.admin.createUser({
          email,
          password: randomPassword,
          email_confirm: true,
          user_metadata: { full_name: name, password_set: false },
        });

      if (createError || !newUser?.user) {
        console.error("Error creating user:", createError);
        return new Response(
          JSON.stringify({ error: "Failed to create user" }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      userId = newUser.user.id;

      const profileReady = await waitForProfile(supabaseAdmin, userId);
      if (!profileReady) {
        console.error("Profile not created by trigger after max retries");
        return new Response(
          JSON.stringify({ error: "Profile creation timeout" }),
          { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
        );
      }

      await syncProfile(supabaseAdmin, userId, {
        full_name: name,
        sso_provider: "iccn",
        parent_label_id: iccnMediaLabelId,
        password_set: false,
        artist_profile_completed: false,
        ...(avatarFromSso ? { avatar_url: avatarFromSso } : {}),
        ...(phoneFromSso ? { phone: phoneFromSso } : {}),
        ...(cityFromSso ? { city: cityFromSso } : {}),
        ...(provinceFromSso ? { province: provinceFromSso } : {}),
        ...(ssoUserId ? { sso_user_id: ssoUserId } : {}),
        ...(ssoUserType ? { sso_user_type: ssoUserType } : {}),
      });

      await supabaseAdmin
        .from("user_roles")
        .update({ role: "artist" })
        .eq("user_id", userId);

      await ensureArtistEntry(supabaseAdmin, iccnMediaLabelId, name);
    }

    const { data: linkData, error: linkError } =
      await supabaseAdmin.auth.admin.generateLink({
        type: "magiclink",
        email,
      });

    if (linkError || !linkData) {
      console.error("Error generating link:", linkError);
      return new Response(
        JSON.stringify({ error: "Failed to generate session" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    const { data: sessionData, error: sessionError } =
      await supabaseAdmin.auth.verifyOtp({
        token_hash: linkData.properties.hashed_token,
        type: "magiclink",
      });

    if (sessionError || !sessionData?.session) {
      console.error("Error verifying OTP:", sessionError);
      return new Response(
        JSON.stringify({ error: "Failed to create session" }),
        { status: 500, headers: { ...corsHeaders, "Content-Type": "application/json" } }
      );
    }

    return new Response(
      JSON.stringify({
        access_token: sessionData.session.access_token,
        refresh_token: sessionData.session.refresh_token,
        expires_in: sessionData.session.expires_in,
        user: {
          id: userId,
          email,
          full_name: name,
        },
      }),
      { status: 200, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : "Internal server error";
    const status = error instanceof SsoExchangeError ? error.status : getErrorStatus(message);
    if (!(error instanceof SsoExchangeError)) console.error("SSO login error:", error);
    return new Response(
      JSON.stringify({ error: message }),
      { status, headers: { ...corsHeaders, "Content-Type": "application/json" } }
    );
  }
});
