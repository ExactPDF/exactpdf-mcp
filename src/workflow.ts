import { randomUUID } from 'node:crypto'
import { mkdir, open, stat, unlink } from 'node:fs/promises'
import { isAbsolute, extname, join } from 'node:path'

export const GCS_CHUNK_BYTES = 8 * 1024 * 1024
export const GCS_CHUNK_GRANULARITY = 256 * 1024
export const WORKFLOW_LIMITS = {
    compress: { maxBytes: 1024 ** 3, extension: 'pdf', contentType: 'application/pdf', maxCredits: 1 },
    folder_batch: { maxBytes: 256 * 1024 ** 2, extension: 'zip', contentType: 'application/zip', maxCredits: 100 },
    source_pack: { maxBytes: 256 * 1024 ** 2, extension: 'pdf', contentType: 'application/pdf', maxCredits: 1 },
    smart_redact: { maxBytes: 256 * 1024 ** 2, extension: 'pdf', contentType: 'application/pdf', maxCredits: 1, maxPages: 100 },
} as const

export type WorkflowKind = keyof typeof WORKFLOW_LIMITS
export type WorkflowOptions = Record<string, unknown>
export type Fetcher = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export interface WorkflowApi {
    apiFetch(path: string, init?: RequestInit): Promise<Response>
    gcsFetch?: Fetcher
    outputDir: string
}

export interface WorkflowJob {
    id: string
    workflow: WorkflowKind
    status: string
    progress_pct?: number
    input_bytes?: number | null
    output_bytes?: number | null
    metrics?: Record<string, unknown>
    inspection?: RedactionInspection
    /** Smart Redaction apply only: server-built verification summary and counts. */
    verification?: RedactionVerification
    error_code?: string | null
    created_at?: string
    started_at?: string | null
    finished_at?: string | null
    result_url?: string | null
}

export interface RedactionInspection {
    source_sha256: string
    regions: Array<{ page: number; kind?: string; region: { x: number; y: number; width: number; height: number } }>
}

export interface RedactionVerification {
    state: 'verified' | 'blocked' | 'unverified'
    qualified?: boolean
    summary: string
    checks_passed?: number
    checks_run?: number
    page_count?: number
    approved_regions?: number
    regions_with_searchable_text?: number
    regions_without_machine_readable_text?: number
    approved_terms_checked?: number
    output_sha256?: string
    failed_check?: string
    limitations?: string[]
}

export type WorkflowSubmissionState = 'queued' | 'already_queued' | 'in_progress' | 'existing'
export type WorkflowFinalizationState = Exclude<WorkflowSubmissionState, 'existing'>

export interface WorkflowRecovery {
    uploadId: string
    jobId: string
    state: 'finalization_pending'
}

export class WorkflowClientError extends Error {
    constructor(readonly code: string, message: string, readonly recovery?: WorkflowRecovery) {
        super(message)
        this.name = 'WorkflowClientError'
    }
}

export function isWorkflowKind(value: unknown): value is WorkflowKind {
    return typeof value === 'string' && Object.hasOwn(WORKFLOW_LIMITS, value)
}

export function validateGcsSessionUrl(raw: string): URL {
    const url = strictGcsUrl(raw)
    if (!url.pathname.startsWith('/upload/') || !url.searchParams.get('upload_id')) {
        throw new WorkflowClientError('unsafe_upload_url', 'Server returned an invalid GCS resumable upload URL.')
    }
    return url
}

export function validateGcsResultUrl(raw: string): URL {
    const url = strictGcsUrl(raw)
    if (url.pathname.startsWith('/upload/')) {
        throw new WorkflowClientError('unsafe_result_url', 'Server returned an upload URL as a result URL.')
    }
    return url
}

function strictGcsUrl(raw: string): URL {
    let url: URL
    try {
        url = new URL(raw)
    } catch {
        throw new WorkflowClientError('unsafe_gcs_url', 'Server returned an invalid storage URL.')
    }
    if (
        url.protocol !== 'https:' ||
        url.hostname.toLowerCase() !== 'storage.googleapis.com' ||
        url.port ||
        url.username ||
        url.password ||
        !url.pathname.startsWith('/')
    ) {
        throw new WorkflowClientError('unsafe_gcs_url', 'Server returned a storage URL outside the ExactPDF GCS allowlist.')
    }
    return url
}

export function validateWorkflowSubmission(input: {
    workflow: unknown
    path: string
    options: unknown
    maxCredits: unknown
    idempotencyKey: string
}): { workflow: WorkflowKind; path: string; options: WorkflowOptions; maxCredits: number } {
    if (!isWorkflowKind(input.workflow)) throw new WorkflowClientError('invalid_workflow', 'workflow must be compress, folder_batch, source_pack, or smart_redact.')
    if (typeof input.path !== 'string') throw new WorkflowClientError('invalid_path', 'path must be an absolute local file path.')
    if (!isAbsolute(input.path)) throw new WorkflowClientError('invalid_path', 'path must be an absolute local file path.')
    if (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey || input.idempotencyKey.length > 256) {
        throw new WorkflowClientError('idempotency_key_required', 'A bounded idempotency_key is required. Reuse it only to retry the identical request.')
    }
    if (!input.options || typeof input.options !== 'object' || Array.isArray(input.options)) {
        throw new WorkflowClientError('invalid_options', 'options must be an object.')
    }
    const options = input.options as WorkflowOptions
    if (typeof input.maxCredits !== 'number' || !Number.isSafeInteger(input.maxCredits)) {
        throw new WorkflowClientError('invalid_credit_budget', 'max_credits must be an integer.')
    }
    const maxCredits = input.maxCredits
    const max = WORKFLOW_LIMITS[input.workflow].maxCredits
    if (maxCredits < 1 || maxCredits > max || (input.workflow !== 'folder_batch' && maxCredits !== 1)) {
        throw new WorkflowClientError('invalid_credit_budget', input.workflow === 'folder_batch'
            ? 'folder_batch max_credits must be an integer from 1 to 100.'
            : `${input.workflow} requires max_credits of exactly 1.`)
    }
    validateWorkflowOptions(input.workflow, options)
    return { workflow: input.workflow, path: input.path, options, maxCredits }
}

export function validateWorkflowOptions(workflow: WorkflowKind, options: WorkflowOptions): void {
    const keys = Object.keys(options)
    if (workflow === 'compress' || workflow === 'folder_batch') {
        if (keys.some(key => key !== 'targetId' && key !== 'customTargetBytes')) {
            throw new WorkflowClientError('invalid_options', 'Only targetId and customTargetBytes are supported for compression workflows.')
        }
        if (options.customTargetBytes !== undefined && (!Number.isSafeInteger(options.customTargetBytes) || Number(options.customTargetBytes) < 1024 || Number(options.customTargetBytes) > 1024 ** 3)) {
            throw new WorkflowClientError('invalid_options', 'customTargetBytes must be an integer from 1 KiB to 1 GiB.')
        }
        return
    }
    if (workflow === 'source_pack') {
        if (keys.some(key => key !== 'mode') || (options.mode !== undefined && !['rag', 'developer', 'academic'].includes(String(options.mode)))) {
            throw new WorkflowClientError('invalid_options', 'source_pack only accepts mode: rag, developer, or academic.')
        }
        return
    }
    if (keys.some(key => !['mode', 'regions', 'sourceSha256', 'reviewed'].includes(key))) {
        throw new WorkflowClientError('invalid_options', 'Unsupported smart_redact option.')
    }
    if (options.mode === 'inspect') return
    if (options.mode !== 'apply' || options.reviewed !== true) {
        throw new WorkflowClientError('review_required', 'Smart Redact apply requires reviewed: true after inspection; it never auto-applies detected regions.')
    }
    if (typeof options.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(options.sourceSha256)) {
        throw new WorkflowClientError('review_required', 'Smart Redact apply requires the exact sourceSha256 returned by inspect.')
    }
    if (!Array.isArray(options.regions) || options.regions.length < 1 || options.regions.length > 2000) {
        throw new WorkflowClientError('review_required', 'Smart Redact apply requires 1–2,000 explicit reviewed regions.')
    }
    for (const item of options.regions) {
        if (!isSafeRegion(item)) throw new WorkflowClientError('invalid_redaction_region', 'Redaction regions must be normalized coordinates on pages 1–100.')
    }
}

export async function submitWorkflowFromFile(input: {
    api: WorkflowApi
    workflow: WorkflowKind
    path: string
    options: WorkflowOptions
    maxCredits: number
    idempotencyKey: string
}): Promise<{ uploadId: string; jobId: string; state: WorkflowSubmissionState }> {
    const checked = validateWorkflowSubmission({
        workflow: input.workflow, path: input.path, options: input.options,
        maxCredits: input.maxCredits, idempotencyKey: input.idempotencyKey,
    })
    const info = await stat(checked.path)
    if (!info.isFile()) throw new WorkflowClientError('invalid_path', 'path must name a regular local file.')
    if (info.size < 1 || info.size > WORKFLOW_LIMITS[checked.workflow].maxBytes) {
        throw new WorkflowClientError('input_too_large', `${checked.workflow} input exceeds its local hard limit.`)
    }

    const init = await input.api.apiFetch('/api/v1/workflow-jobs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': input.idempotencyKey, Accept: 'application/json' },
        body: JSON.stringify({ workflow: checked.workflow, inputBytes: info.size, options: checked.options, maxCredits: checked.maxCredits }),
    })
    const initBody = await readJsonResponse(init, 'workflow init') as { upload?: { id?: unknown; job_id?: unknown; session_uri?: unknown; state?: unknown } }
    if (!init.ok) throw apiError(init.status, initBody, 'workflow init')
    const upload = initBody.upload
    if (!upload || !isUuid(upload.id) || !isUuid(upload.job_id)) {
        throw new WorkflowClientError('invalid_init_response', 'Workflow init returned an invalid upload/job identity.')
    }
    const uploadId = upload.id
    const jobId = upload.job_id
    // An idempotent replay deliberately has no reusable GCS capability. Return
    // only the safe identity so the caller can poll, never create another job.
    if (upload.state === 'existing' && upload.session_uri == null) {
        return { uploadId, jobId, state: 'existing' }
    }
    if (upload.state !== 'created' || typeof upload.session_uri !== 'string') {
        throw new WorkflowClientError('existing_upload', 'This idempotency key already has an upload session without a reusable URI. Do not create another job; inspect the returned job with workflow status or start a new intent after expiry.')
    }

    const sessionUrl = validateGcsSessionUrl(upload.session_uri)
    try {
        await uploadFileInGcsChunks({
            path: checked.path, size: info.size, contentType: WORKFLOW_LIMITS[checked.workflow].contentType,
            sessionUrl, fetcher: input.api.gcsFetch ?? fetch,
        })
    } catch (error) {
        await cancelGcsSession(sessionUrl, input.api.gcsFetch ?? fetch).catch(() => undefined)
        throw error
    }
    let finalize: Response
    let finalBody: { job?: { id?: unknown; status?: unknown } }
    try {
        finalize = await input.api.apiFetch(`/api/v1/workflow-jobs/${encodeURIComponent(uploadId)}`, {
            method: 'POST', headers: { Accept: 'application/json' },
        })
        finalBody = await readJsonResponse(finalize, 'workflow finalize') as { job?: { id?: unknown; status?: unknown } }
    } catch {
        throw recoverableFinalizeError(uploadId, jobId)
    }
    if (!finalize.ok) throw recoverableFinalizeError(uploadId, jobId)
    if (!finalBody.job || !isUuid(finalBody.job.id) || !['queued', 'already_queued', 'in_progress'].includes(String(finalBody.job.status))) {
        throw new WorkflowClientError('invalid_finalize_response', 'Workflow finalize returned an invalid job state.')
    }
    return { uploadId, jobId: finalBody.job.id, state: finalBody.job.status as WorkflowFinalizationState }
}

/**
 * Finalize an already-uploaded workflow without creating an intent, re-uploading
 * bytes, or exposing the resumable GCS capability. The server owns idempotency
 * for this upload id and may return an already queued/in-progress job.
 */
export async function finalizeWorkflowUpload(input: {
    api: WorkflowApi
    uploadId: string
}): Promise<{ uploadId: string; jobId: string; state: WorkflowFinalizationState }> {
    if (!isUuid(input.uploadId)) throw new WorkflowClientError('invalid_upload_id', 'upload_id must be a UUID.')
    const response = await input.api.apiFetch(`/api/v1/workflow-jobs/${encodeURIComponent(input.uploadId)}`, {
        method: 'POST', headers: { Accept: 'application/json' },
    })
    const body = await readJsonResponse(response, 'workflow finalization') as { job?: { id?: unknown; status?: unknown } }
    if (!response.ok) throw apiError(response.status, body, 'workflow finalization')
    if (!body.job || !isUuid(body.job.id) || !['queued', 'already_queued', 'in_progress'].includes(String(body.job.status))) {
        throw new WorkflowClientError('invalid_finalize_response', 'Workflow finalization returned an invalid job state.')
    }
    return {
        uploadId: input.uploadId,
        jobId: body.job.id,
        state: body.job.status as WorkflowFinalizationState,
    }
}

function recoverableFinalizeError(uploadId: string, jobId: string): WorkflowClientError {
    return new WorkflowClientError(
        'workflow_finalize_recoverable',
        'Upload completed but finalization was not confirmed. Poll this job before any new submission; an expired upload session cannot be resumed.',
        { uploadId, jobId, state: 'finalization_pending' },
    )
}

export function workflowRecoveryNext(state: 'existing' | WorkflowRecovery['state']): string {
    if (state === 'existing') {
        return 'Call exactpdf_workflow_status with this job_id. Its upload session URI is intentionally unavailable; do not submit the same intent again. If it remains uploading through expiry, it cannot be resumed.'
    }
    return 'Call exactpdf_workflow_status with this job_id first. If it remains uploading, call exactpdf_workflow_finalize once with this upload_id; do not submit again. Stop if the upload is rejected or expired.'
}

export async function uploadFileInGcsChunks(input: {
    path: string
    size: number
    contentType: 'application/pdf' | 'application/zip'
    sessionUrl: URL
    fetcher: Fetcher
}): Promise<void> {
    if (!Number.isSafeInteger(input.size) || input.size < 1) throw new WorkflowClientError('invalid_input_size', 'Invalid local file size.')
    if (GCS_CHUNK_BYTES > 8 * 1024 * 1024 || GCS_CHUNK_BYTES % GCS_CHUNK_GRANULARITY !== 0) {
        throw new Error('Invalid static GCS chunk configuration')
    }
    const handle = await open(input.path, 'r')
    try {
        let offset = 0
        while (offset < input.size) {
            const byteCount = Math.min(GCS_CHUNK_BYTES, input.size - offset)
            if (offset + byteCount < input.size && byteCount % GCS_CHUNK_GRANULARITY !== 0) {
                throw new Error('Non-final GCS chunk must be a 256 KiB multiple')
            }
            const buffer = Buffer.allocUnsafe(byteCount)
            const { bytesRead } = await handle.read(buffer, 0, byteCount, offset)
            if (bytesRead !== byteCount) throw new WorkflowClientError('local_file_changed', 'Local file changed while uploading; no workflow was finalized.')
            const end = offset + byteCount - 1
            // Deliberately no Authorization header: a GCS session URI is the scoped capability.
            const response = await input.fetcher(input.sessionUrl, {
                method: 'PUT',
                // GCS uses a non-redirect 308 acknowledgement without Location.
                // Node fetch treats redirect:error as a failure even for that valid response.
                redirect: 'manual',
                headers: {
                    'Content-Length': String(byteCount),
                    'Content-Range': `bytes ${offset}-${end}/${input.size}`,
                    'Content-Type': input.contentType,
                },
                body: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength),
            })
            const finalChunk = end + 1 === input.size
            if (response.headers.get('location')) {
                throw new WorkflowClientError('gcs_upload_redirect', 'GCS resumable upload returned an unexpected redirect target.')
            }
            if (finalChunk && ![200, 201].includes(response.status)) {
                throw new WorkflowClientError('gcs_upload_failed', `GCS resumable upload failed with HTTP ${response.status}.`)
            }
            if (!finalChunk && (response.status !== 308 || response.headers.get('range') !== `bytes=0-${end}`)) {
                throw new WorkflowClientError('gcs_upload_failed', `GCS resumable upload did not acknowledge bytes through ${end}.`)
            }
            offset += byteCount
        }
    } finally {
        await handle.close()
    }
}

export async function cancelGcsSession(sessionUrl: URL, fetcher: Fetcher): Promise<void> {
    validateGcsSessionUrl(sessionUrl.toString())
    const response = await fetcher(sessionUrl, {
        method: 'DELETE', redirect: 'error', headers: { 'Content-Length': '0' },
    })
    if (![204, 404, 410, 499].includes(response.status)) {
        throw new WorkflowClientError('gcs_cancel_failed', `GCS resumable upload cancellation failed with HTTP ${response.status}.`)
    }
}

export async function getWorkflowJob(api: WorkflowApi, jobId: string): Promise<WorkflowJob> {
    if (!isUuid(jobId)) throw new WorkflowClientError('invalid_job_id', 'job_id must be a UUID.')
    const response = await api.apiFetch(`/api/v1/workflow-jobs/${encodeURIComponent(jobId)}`, {
        headers: { Accept: 'application/json' },
    })
    const body = await readJsonResponse(response, 'workflow status') as { job?: unknown }
    if (!response.ok) throw apiError(response.status, body, 'workflow status')
    return parseWorkflowJob(body.job)
}

export async function pollWorkflowTerminal(input: {
    api: WorkflowApi
    jobId: string
    maxPolls: number
    signal?: AbortSignal
    sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>
}): Promise<WorkflowJob> {
    if (!Number.isSafeInteger(input.maxPolls) || input.maxPolls < 1 || input.maxPolls > 30) {
        throw new WorkflowClientError('invalid_poll_limit', 'max_polls must be an integer from 1 to 30.')
    }
    const sleep = input.sleep ?? defaultSleep
    let job: WorkflowJob | undefined
    for (let attempt = 0; attempt < input.maxPolls; attempt++) {
        if (input.signal?.aborted) throw new WorkflowClientError('poll_cancelled', 'Local polling was cancelled; the remote workflow was not cancelled.')
        job = await getWorkflowJob(input.api, input.jobId)
        if (isTerminal(job.status)) return job
        if (attempt + 1 < input.maxPolls) await sleep(1000, input.signal)
    }
    return job!
}

export async function downloadWorkflowResult(input: { api: WorkflowApi; job: WorkflowJob }): Promise<string> {
    if (input.job.status !== 'succeeded') throw new WorkflowClientError('result_not_ready', 'Only succeeded workflow jobs can be downloaded.')
    if (typeof input.job.result_url !== 'string') throw new WorkflowClientError('result_unavailable', 'No verified result URL is available for this job.')
    // A redaction is downloadable only with a server-verified report.
    if (input.job.workflow === 'smart_redact' && input.job.verification?.state !== 'verified') {
        throw new WorkflowClientError('result_unavailable', 'Redaction verification is missing or failed; the download is withheld.')
    }
    const url = validateGcsResultUrl(input.job.result_url)
    // No ExactPDF API key is sent to signed GCS result URLs.
    const response = await (input.api.gcsFetch ?? fetch)(url, { redirect: 'error' })
    if (!response.ok || !response.body) throw new WorkflowClientError('result_download_failed', `Result download failed with HTTP ${response.status}.`)
    return saveResponseExclusively(response, input.api.outputDir, outputFilename(input.job))
}

export async function saveResponseExclusively(response: Response, directory: string, filename: string): Promise<string> {
    await mkdir(directory, { recursive: true })
    const safe = filename.replace(/[\\/\u0000-\u001f]/g, '_').replace(/^\.+$/, '').slice(0, 180) || 'exactpdf-result.bin'
    const extension = extname(safe)
    const stem = extension ? safe.slice(0, -extension.length) : safe
    let path = join(directory, safe)
    let handle: Awaited<ReturnType<typeof open>>
    for (let attempt = 0; ; attempt++) {
        try {
            handle = await open(path, 'wx')
            break
        } catch (error) {
            if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error
            path = join(directory, `${stem}-${randomUUID()}${extension}`)
        }
    }
    try {
        const reader = response.body?.getReader()
        if (!reader) throw new WorkflowClientError('result_download_failed', 'Result download did not include a body.')
        while (true) {
            const { done, value } = await reader.read()
            if (done) break
            await handle.write(value)
        }
        return path
    } catch (error) {
        await handle.close()
        await unlink(path).catch(() => undefined)
        throw error
    } finally {
        await handle.close().catch(() => undefined)
    }
}

export function toPublicWorkflowStatus(job: WorkflowJob): Record<string, unknown> {
    const result: Record<string, unknown> = {
        id: job.id, workflow: job.workflow, status: job.status,
        progress_pct: job.progress_pct ?? null, input_bytes: job.input_bytes ?? null,
        output_bytes: job.output_bytes ?? null, metrics: job.metrics ?? {},
        error_code: job.error_code ?? null, created_at: job.created_at ?? null,
        started_at: job.started_at ?? null, finished_at: job.finished_at ?? null,
        result_available: job.status === 'succeeded' && typeof job.result_url === 'string' &&
            (job.workflow !== 'smart_redact' || job.verification?.state === 'verified'),
    }
    if (job.workflow === 'smart_redact' && job.inspection) result.inspection = job.inspection
    if (job.workflow === 'smart_redact' && job.verification) result.verification = job.verification
    return result
}

function parseWorkflowJob(raw: unknown): WorkflowJob {
    if (!raw || typeof raw !== 'object') throw new WorkflowClientError('invalid_status_response', 'Workflow status returned no job.')
    const job = raw as Record<string, unknown>
    if (!isUuid(job.id) || !isWorkflowKind(job.workflow) || typeof job.status !== 'string') {
        throw new WorkflowClientError('invalid_status_response', 'Workflow status returned an invalid job.')
    }
    const parsed: WorkflowJob = {
        id: job.id, workflow: job.workflow, status: job.status,
        progress_pct: numberOrUndefined(job.progress_pct), input_bytes: numberOrNull(job.input_bytes),
        output_bytes: numberOrNull(job.output_bytes), metrics: safeMetrics(job.metrics),
        error_code: typeof job.error_code === 'string' ? job.error_code : null,
        created_at: typeof job.created_at === 'string' ? job.created_at : undefined,
        started_at: typeof job.started_at === 'string' ? job.started_at : null,
        finished_at: typeof job.finished_at === 'string' ? job.finished_at : null,
        result_url: typeof job.result_url === 'string' ? job.result_url : null,
    }
    if (job.workflow === 'smart_redact' && job.inspection !== undefined) parsed.inspection = parseInspection(job.inspection)
    if (job.workflow === 'smart_redact' && job.verification !== undefined) parsed.verification = parseVerification(job.verification)
    return parsed
}

const VERIFICATION_COUNT_KEYS = ['checks_passed', 'checks_run', 'page_count', 'approved_regions', 'regions_with_searchable_text', 'regions_without_machine_readable_text', 'approved_terms_checked'] as const

function parseVerification(raw: unknown): RedactionVerification {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new WorkflowClientError('invalid_status_response', 'Workflow status returned malformed verification.')
    const value = raw as Record<string, unknown>
    if (!['verified', 'blocked', 'unverified'].includes(String(value.state)) || typeof value.summary !== 'string' || value.summary.length > 600) {
        throw new WorkflowClientError('invalid_status_response', 'Workflow status returned malformed verification.')
    }
    const result: RedactionVerification = { state: value.state as RedactionVerification['state'], summary: value.summary }
    if (typeof value.qualified === 'boolean') result.qualified = value.qualified
    for (const key of VERIFICATION_COUNT_KEYS) {
        const count = value[key]
        if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) result[key] = count
    }
    if (typeof value.output_sha256 === 'string' && /^[a-f0-9]{64}$/.test(value.output_sha256)) result.output_sha256 = value.output_sha256
    if (typeof value.failed_check === 'string' && /^[a-z_]{1,48}$/.test(value.failed_check)) result.failed_check = value.failed_check
    if (Array.isArray(value.limitations)) result.limitations = value.limitations.filter((item): item is string => typeof item === 'string' && item.length <= 300).slice(0, 8)
    return result
}

function parseInspection(raw: unknown): RedactionInspection {
    if (!raw || typeof raw !== 'object') throw new WorkflowClientError('invalid_inspection', 'Smart Redact inspection was malformed.')
    const inspection = raw as Record<string, unknown>
    if (typeof inspection.source_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(inspection.source_sha256) || !Array.isArray(inspection.regions) || inspection.regions.length > 2000 || inspection.regions.some(item => !isSafeRegion(item))) {
        throw new WorkflowClientError('invalid_inspection', 'Smart Redact inspection was malformed.')
    }
    return { source_sha256: inspection.source_sha256, regions: inspection.regions as RedactionInspection['regions'] }
}

function isSafeRegion(raw: unknown): raw is RedactionInspection['regions'][number] {
    if (!raw || typeof raw !== 'object') return false
    const item = raw as Record<string, unknown>
    const region = item.region
    if (!Number.isInteger(item.page) || Number(item.page) < 1 || Number(item.page) > 100 || !region || typeof region !== 'object') return false
    const { x, y, width, height } = region as Record<string, unknown>
    return [x, y, width, height].every(value => typeof value === 'number' && Number.isFinite(value)) &&
        Number(x) >= 0 && Number(y) >= 0 && Number(width) > 0 && Number(height) > 0 &&
        Number(x) + Number(width) <= 1 && Number(y) + Number(height) <= 1
}

function safeMetrics(raw: unknown): Record<string, string | number | boolean> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
    const result: Record<string, string | number | boolean> = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value)) result[key] = value
        else if (typeof value === 'boolean') result[key] = value
        else if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) result[key] = value
    }
    return result
}

function numberOrUndefined(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function numberOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function isUuid(value: unknown): value is string {
    return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function outputFilename(job: WorkflowJob): string {
    if (job.workflow === 'folder_batch' || job.workflow === 'source_pack') return `exactpdf-${job.workflow}.zip`
    return job.workflow === 'smart_redact' ? 'exactpdf-redacted.pdf' : 'exactpdf-compressed.pdf'
}

function isTerminal(status: string): boolean {
    return status === 'succeeded' || status === 'failed' || status === 'cancelled'
}

async function readJsonResponse(response: Response, label: string): Promise<unknown> {
    const text = await response.text()
    try {
        return JSON.parse(text)
    } catch {
        throw new WorkflowClientError('invalid_server_response', `${label} did not return JSON.`)
    }
}

function apiError(status: number, body: unknown, label: string): WorkflowClientError {
    const code = body && typeof body === 'object' && typeof (body as Record<string, unknown>).code === 'string'
        ? (body as Record<string, unknown>).code as string
        : 'workflow_request_failed'
    return new WorkflowClientError(code, `${label} failed with HTTP ${status}.`)
}

function defaultSleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(resolve, milliseconds)
        signal?.addEventListener('abort', () => {
            clearTimeout(timeout)
            reject(new WorkflowClientError('poll_cancelled', 'Local polling was cancelled; the remote workflow was not cancelled.'))
        }, { once: true })
    })
}
