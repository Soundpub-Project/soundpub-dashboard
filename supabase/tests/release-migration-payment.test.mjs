import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

function loadFunction(name, client, env) {
  const source = readFileSync(new URL(`../functions/${name}/index.ts`, import.meta.url), 'utf8')
    .replace(/^import .*\r?\n/, '');
  let handler;
  runInNewContext(stripTypeScriptTypes(source), {
    createClient: () => client,
    Deno: { env: { get: (key) => env[key] }, serve: (fn) => { handler = fn; } },
    Response,
    btoa,
    console: { log() {}, warn() {}, error() {} },
    fetch: () => assert.fail('External Xendit call was not expected'),
  });
  return handler;
}

const environment = {
  SUPABASE_URL: 'https://supabase.example.test',
  SUPABASE_ANON_KEY: 'mock-anon',
  SUPABASE_SERVICE_ROLE_KEY: 'mock-service',
  XENDIT_SECRET_KEY: 'mock-secret',
  XENDIT_WEBHOOK_TOKEN: 'mock-callback',
};

test('invoice creation stops before payment lookup for a migrating release', async () => {
  let actor = 'owner';
  const client = {
    auth: { getUser: async () => ({ data: { user: { id: actor } } }) },
    from(table) {
      if (table === 'user_roles') {
        return { select: () => ({ eq: async () => ({ data: [{ role: 'artist' }] }) }) };
      }
      assert.equal(table, 'releases');
      return {
        select() { return this; },
        eq() { return this; },
        async single() { return { data: { status: 'migrating', created_by: 'owner' } }; },
      };
    },
  };
  const handler = loadFunction('create-xendit-invoice', client, environment);
  const invoiceRequest = () => new Request('https://example.test', {
    method: 'POST',
    headers: { Authorization: 'Bearer mock-session' },
    body: JSON.stringify({ release_id: 'release-1' }),
  });
  const response = await handler(invoiceRequest());
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /proses migrasi/);

  actor = 'other-user';
  const denied = await handler(invoiceRequest());
  assert.equal(denied.status, 403);
  assert.doesNotMatch((await denied.json()).error, /proses migrasi/);
});

test('paid invoice updates the payment and preserves a migrating release', async () => {
  const releaseExclusions = [];
  let paymentStatus;
  const client = {
    from(table) {
      return {
        select() { return this; },
        eq() { return this; },
        neq(field, value) {
          assert.equal(table, 'releases');
          assert.equal(field, 'status');
          releaseExclusions.push(value);
          return this;
        },
        update(value) {
          if (table === 'release_payments') paymentStatus = value.status;
          if (table === 'releases') assert.equal(value.status, 'pending_paid');
          return this;
        },
        in() { return { data: [] }; },
        insert() { return { error: null }; },
        async maybeSingle() {
          return { data: table === 'release_payments' ? { id: 'payment-1' } : null };
        },
        async single() {
          return { data: { id: 'payment-1', status: 'pending', user_id: 'artist', release_id: 'release-1', amount: 50000, currency: 'IDR' } };
        },
      };
    },
  };
  const handler = loadFunction('xendit-webhook', client, environment);
  const response = await handler(new Request('https://example.test', {
    method: 'POST',
    headers: { 'x-callback-token': 'mock-callback' },
    body: JSON.stringify({ id: 'invoice-1', status: 'PAID', amount: 50000, currency: 'IDR' }),
  }));
  assert.equal(response.status, 200, await response.text());
  assert.equal(paymentStatus, 'paid');
  assert.deepEqual(releaseExclusions, ['active', 'migrating']);
});
