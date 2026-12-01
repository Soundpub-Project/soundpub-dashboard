import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.49.1'

type SoundpubClient = SupabaseClient<any, 'soundpub'>

export type PendingRow = { line: number; values: Record<string, string> }
export type ValidationResult = {
  resolvedRows: Record<string, unknown>[]
  errors: { line: number; message: string }[]
}
export type BatchValidator = (rows: PendingRow[]) => Promise<ValidationResult>

export class BatchInputError extends Error {
  status?: number

  constructor(message: string, status = 400) {
    super(message)
    this.name = 'BatchInputError'
    this.status = status
  }
}

const TABLE = 'royalty_upload_batches'
const SUMMARY_COLUMNS = 'id,filename,original_filename,replace_existing,replace_mode,status,revision,row_count,error_count,created_at,updated_at'
const MAX_ROWS = 50_000
const MAX_BATCHES = 100
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CANONICAL_FIELDS = [
  'period', 'isrc', 'upc', 'title', 'artist', 'label_name', 'platform',
  'country', 'sales_type', 'sales_unit', 'net_revenue',
] as const
type BatchStatus = 'pending' | 'ready' | 'completed' | 'cancelled'
type BatchRecord = {
  id: string
  actor_id: string
  filename: string
  original_filename: string
  replace_existing: boolean
  replace_mode: string
  status: BatchStatus
  revision: number
  row_count: number
  error_count: number
  rows: PendingRow[]
  errors: { line: number; message: string }[]
  result: unknown
  created_at: string
  updated_at: string
}

const summary = (batch: BatchRecord) => ({
  id: batch.id,
  filename: batch.filename,
  original_filename: batch.original_filename,
  replace_existing: batch.replace_existing,
  replace_mode: batch.replace_mode,
  status: batch.status,
  revision: batch.revision,
  row_count: batch.row_count,
  error_count: batch.error_count,
  created_at: batch.created_at,
  updated_at: batch.updated_at,
})

function fail(message: string, status = 400): never {
  throw new BatchInputError(message, status)
}

function record(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(context + ' must be an object')
  return value as Record<string, unknown>
}

function exactFields(value: Record<string, unknown>, allowed: readonly string[], context: string): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) fail(context + ' contains unsupported fields')
}

function requiredText(value: unknown, field: string, max = 255): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    fail(field + ' must be non-empty text of at most ' + max + ' characters without control characters')
  }
  return value.trim()
}

function parseRevision(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1 || (value as number) >= 2147483647) fail('Invalid batch revision')
  return value as number
}

function parseBatchId(value: unknown): string {
  const id = requiredText(value, 'batchId', 36)
  if (!UUID.test(id)) fail('batchId must be a UUID')
  return id.toLowerCase()
}

function parseRows(value: unknown): PendingRow[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_ROWS) {
    fail('rows must contain 1 to ' + MAX_ROWS + ' records')
  }
  return value.map((entry, index) => {
    const item = record(entry, 'Row ' + (index + 1))
    exactFields(item, ['line', 'values'], 'Row ' + (index + 1))
    if (!Number.isSafeInteger(item.line) || (item.line as number) < 1) fail('Row line must be a positive integer')
    const values = record(item.values, 'Row values')
    exactFields(values, CANONICAL_FIELDS, 'Row values')
    if (Object.keys(values).length !== CANONICAL_FIELDS.length || CANONICAL_FIELDS.some(key => typeof values[key] !== 'string')) {
      fail('Each row must contain exactly 11 canonical string values')
    }
    for (const [key, raw] of Object.entries(values)) {
      if ((raw as string).includes('\u0000')) fail('Row ' + item.line + ' field ' + key + ' contains a null character, which cannot be stored in PostgreSQL JSONB')
    }
    return { line: item.line as number, values: values as Record<string, string> }
  })
}

async function getOwned(service: SoundpubClient, actorId: string, batchId: string): Promise<BatchRecord> {
  const { data, error } = await service.from(TABLE).select('*').eq('id', batchId).eq('actor_id', actorId)
    .neq('status', 'cancelled').maybeSingle()
  if (error) throw new Error('Failed to load upload batch')
  if (!data) fail('Upload batch not found', 404)
  return data as BatchRecord
}

async function saveRevision(
  service: SoundpubClient,
  actorId: string,
  batchId: string,
  expectedRevision: number,
  values: Record<string, unknown>,
): Promise<BatchRecord> {
  const { data, error } = await service.from(TABLE).update(values)
    .eq('id', batchId).eq('actor_id', actorId).eq('revision', expectedRevision)
    .in('status', ['pending', 'ready']).select('*').maybeSingle()
  if (error) throw new Error('Failed to update upload batch')
  if (!data) fail('Upload batch changed; reload and retry', 409)
  return data as BatchRecord
}

async function hashIdempotencyKey(batch: BatchRecord, resolvedRows: Record<string, unknown>[]): Promise<string> {
  const payload = JSON.stringify({
    originalFilename: batch.original_filename,
    replaceExisting: batch.replace_existing,
    replaceMode: batch.replace_mode,
    rows: resolvedRows,
  })
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

async function processReady(
  service: SoundpubClient,
  actorId: string,
  batch: BatchRecord,
  validator: BatchValidator,
  validated?: ValidationResult,
): Promise<Record<string, unknown>> {
  if (batch.status === 'completed') return { success: true, batch: summary(batch), result: batch.result }

  let validation: ValidationResult
  try {
    validation = validated ?? await validator(batch.rows)
  } catch (error) {
    console.error('Royalty batch validation failed', batch.id, error)
    const processingError = 'Validasi belum berhasil. Coba proses batch lagi.'
    return { success: true, batch: summary(batch), processingError }
  }

  const validationErrors = validation.errors
  if (validationErrors.length) {
    const updated = await saveRevision(service, actorId, batch.id, batch.revision, {
      status: 'pending', errors: validationErrors, error_count: validationErrors.length,
      revision: batch.revision + 1, updated_at: new Date().toISOString(),
    })
    return { success: true, batch: summary(updated) }
  }

  if (validation.resolvedRows.length !== batch.row_count) throw new Error('Validated royalty row count differs from batch')
  const idempotencyKey = await hashIdempotencyKey(batch, validation.resolvedRows)
  try {
    const { data: result, error } = await service.rpc('finalize_royalty_upload_batch', {
      p_batch_id: batch.id,
      p_actor_id: actorId,
      p_revision: batch.revision,
      p_rows: validation.resolvedRows,
      p_idempotency_key: idempotencyKey,
    })
    if (error) throw error
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof (result as Record<string, unknown>).success !== 'boolean') {
      throw new Error('Invalid commit response')
    }
    const latest = await getOwned(service, actorId, batch.id)
    if (latest.status === 'completed') return { success: true, batch: summary(latest), result: latest.result ?? result }
    return { success: true, batch: summary(latest), result }
  } catch (error) {
    console.error('Royalty batch finalization failed', batch.id, error)
    const processingError = 'Impor final belum berhasil. Coba proses batch lagi.'
    const latest = await getOwned(service, actorId, batch.id)
    if (latest.status === 'completed') return { success: true, batch: summary(latest), result: latest.result }
    return { success: true, batch: summary(latest), processingError }
  }
}

export async function handleBatch(
  body: Record<string, unknown>,
  service: SoundpubClient,
  actorId: string,
  validate: BatchValidator,
): Promise<Record<string, unknown>> {
  const action = body.action
  if (typeof action !== 'string') fail('action is required')

  if (action === 'list') {
    exactFields(body, ['action', 'limit', 'offset'], 'Request')
    const limit = body.limit === undefined ? 50 : body.limit
    const offset = body.offset === undefined ? 0 : body.offset
    if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_BATCHES) fail('limit must be between 1 and ' + MAX_BATCHES)
    if (!Number.isSafeInteger(offset) || (offset as number) < 0) fail('offset must be a non-negative integer')
    const { data, error } = await service.from(TABLE).select(SUMMARY_COLUMNS).eq('actor_id', actorId)
      .neq('status', 'cancelled')
      .order('status', { ascending: false }).order('created_at', { ascending: false }).order('id')
      .range(offset as number, (offset as number) + (limit as number) - 1)
    if (error) throw new Error('Failed to list upload batches')
    return { success: true, batches: data ?? [] }
  }

  if (action === 'get') {
    exactFields(body, ['action', 'batchId'], 'Request')
    const batchId = parseBatchId(body.batchId)
    const batch = await getOwned(service, actorId, batchId)
    const valuesByLine = new Map(batch.rows.map(row => [row.line, row.values]))
    return {
      success: true,
      batch: {
        ...summary(batch),
        errors: batch.errors.map(error => ({
          ...error,
          values: valuesByLine.get(error.line),
        })),
      },
    }
  }

  if (action === 'cancel') {
    exactFields(body, ['action', 'batchId', 'revision'], 'Request')
    const batchId = parseBatchId(body.batchId)
    const revision = parseRevision(body.revision)
    const { data, error } = await service.from(TABLE).update({
      status: 'cancelled', revision: revision + 1, rows: [], errors: [],
      row_count: 0, error_count: 0, result: null, updated_at: new Date().toISOString(),
    }).eq('id', batchId).eq('actor_id', actorId).eq('revision', revision)
      .in('status', ['pending', 'ready']).select('id').maybeSingle()
    if (error) throw new Error('Failed to cancel upload batch')
    if (data) return { success: true }

    const { data: current, error: lookupError } = await service.from(TABLE).select('status')
      .eq('id', batchId).eq('actor_id', actorId).maybeSingle()
    if (lookupError) throw new Error('Failed to check upload batch')
    if (!current) fail('Batch tidak ditemukan.', 404)
    if (current.status === 'cancelled') return { success: true }
    if (current.status === 'completed') fail('Batch sudah selesai dan tidak bisa dihapus di sini.', 409)
    fail('Versi batch sudah berubah. Periksa daftar sebelum menghapus lagi.', 409)
  }

  if (action === 'create') {
    exactFields(body, ['action', 'batchId', 'filename', 'originalFilename', 'replaceExisting', 'replaceMode', 'rows'], 'Request')
    const batchId = parseBatchId(body.batchId)
    const filename = requiredText(body.filename, 'filename')
    const originalFilename = body.originalFilename === undefined ? filename : requiredText(body.originalFilename, 'originalFilename')
    if ([filename, originalFilename].some(name => /[\\/]/.test(name) || name === '.' || name === '..')) fail('Filenames must not contain paths')
    const replaceExisting = body.replaceExisting === undefined ? false : body.replaceExisting
    if (typeof replaceExisting !== 'boolean') fail('replaceExisting must be boolean')
    const replaceMode = body.replaceMode === undefined ? 'filename_period' : body.replaceMode
    if (replaceMode !== 'filename_period' && replaceMode !== 'period') fail('Invalid replaceMode')
    const rows = parseRows(body.rows)
    if (new Set(rows.map(row => row.line)).size !== rows.length) fail('Rows contain duplicate line numbers')
    const { data: existing, error: lookupError } = await service.from(TABLE).select('*')
      .eq('id', batchId).eq('actor_id', actorId).maybeSingle()
    if (lookupError) throw new Error('Failed to check upload batch')
    if (existing) {
      const batch = existing as BatchRecord
      if (batch.status === 'cancelled') fail('Batch sudah dihapus. Pilih ulang CSV untuk membuat batch baru.', 409)
      if (batch.filename !== filename || batch.original_filename !== originalFilename ||
        batch.replace_existing !== replaceExisting || batch.replace_mode !== replaceMode) {
        fail('batchId already exists with different immutable metadata', 409)
      }
      return batch.status === 'ready'
        ? await processReady(service, actorId, batch, validate)
        : { success: true, batch: summary(batch), ...(batch.status === 'completed' ? { result: batch.result } : {}) }
    }

    const { data, error } = await service.from(TABLE).insert({
      id: batchId, actor_id: actorId, filename, original_filename: originalFilename,
      replace_existing: replaceExisting, replace_mode: replaceMode, status: 'ready', revision: 1,
      row_count: rows.length, error_count: 0, rows, errors: [],
    }).select('*').maybeSingle()
    if (error?.code === '23505') {
      // A concurrent retry may have inserted the same client UUID.
      const raced = await getOwned(service, actorId, batchId)
      if (raced.filename !== filename || raced.original_filename !== originalFilename ||
        raced.replace_existing !== replaceExisting || raced.replace_mode !== replaceMode) {
        fail('batchId already exists with different immutable metadata', 409)
      }
      return { success: true, batch: summary(raced), ...(raced.status === 'completed' ? { result: raced.result } : {}) }
    }
    if (error || !data) throw new Error('Failed to create upload batch')
    return await processReady(service, actorId, data as BatchRecord, validate)
  }

  if (action === 'repair') {
    exactFields(body, ['action', 'batchId', 'revision', 'rows'], 'Request')
    const batchId = parseBatchId(body.batchId)
    const revision = parseRevision(body.revision)
    const replacements = parseRows(body.rows)
    const batch = await getOwned(service, actorId, batchId)
    if (batch.status === 'completed') fail('Completed upload batches cannot be repaired', 409)
    if (batch.revision !== revision) fail('Upload batch revision is stale', 409)
    const errorLines = new Set(batch.errors.map(error => error.line))
    const replacementLines = new Set<number>()
    for (const row of replacements) {
      if (replacementLines.has(row.line)) fail('Repair rows contain duplicate line numbers')
      if (!errorLines.has(row.line)) fail('Repair rows may only replace lines currently in error')
      replacementLines.add(row.line)
    }
    const byLine = new Map(replacements.map(row => [row.line, row]))
    const merged = batch.rows.map(row => byLine.get(row.line) ?? row)
    const validation = await validate(merged)
    const errors = validation.errors
    const saved = await saveRevision(service, actorId, batch.id, revision, {
      rows: merged, row_count: merged.length, errors, error_count: errors.length,
      status: errors.length ? 'pending' : 'ready', revision: revision + 1, updated_at: new Date().toISOString(),
    })
    return saved.status === 'ready'
      ? await processReady(service, actorId, saved, validate, validation)
      : { success: true, batch: summary(saved) }
  }

  if (action === 'finalize') {
    exactFields(body, ['action', 'batchId', 'revision'], 'Request')
    const batchId = parseBatchId(body.batchId)
    const revision = parseRevision(body.revision)
    const batch = await getOwned(service, actorId, batchId)
    if (batch.status === 'completed') return { success: true, batch: summary(batch), result: batch.result }
    if (batch.revision !== revision) fail('Upload batch revision is stale', 409)
    if (batch.status === 'pending' && batch.error_count > 0) fail('Upload batch has unresolved row errors', 409)
    if (batch.status !== 'ready') fail('Upload batch is not ready to finalize', 409)
    return await processReady(service, actorId, batch, validate)
  }

  fail('Unsupported batch action')
}
