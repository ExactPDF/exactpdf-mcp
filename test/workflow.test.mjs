import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  GCS_CHUNK_BYTES,
  GCS_CHUNK_GRANULARITY,
  WORKFLOW_LIMITS,
  WorkflowClientError,
  downloadWorkflowResult,
  finalizeWorkflowUpload,
  getWorkflowJob,
  submitWorkflowFromFile,
  toPublicWorkflowStatus,
  uploadFileInGcsChunks,
  validateGcsResultUrl,
  validateGcsSessionUrl,
  validateWorkflowSubmission,
  workflowRecoveryNext,
} from '../dist/workflow.js'

const jobId = '11111111-1111-4111-8111-111111111111'
const uploadId = '22222222-2222-4222-8222-222222222222'
const sourceSha = 'a'.repeat(64)

async function fixture(bytes = 1024) {
  const directory = await mkdtemp(join(tmpdir(), 'exactpdf-mcp-workflow-'))
  const path = join(directory, 'input.pdf')
  await writeFile(path, Buffer.alloc(bytes, 7))
  return { directory, path }
}

test('rejects malicious or non-session GCS URLs before any upload/download', () => {
  for (const url of [
    'http://storage.googleapis.com/upload/storage/v1?upload_id=x',
    'https://evil.example/upload/storage/v1?upload_id=x',
    'https://attacker@storage.googleapis.com/upload/storage/v1?upload_id=x',
    'https://storage.googleapis.com/upload/storage/v1',
  ]) {
    assert.throws(() => validateGcsSessionUrl(url), WorkflowClientError)
  }
  assert.throws(() => validateGcsResultUrl('https://storage.googleapis.com/upload/storage/v1?upload_id=x'), WorkflowClientError)
  assert.throws(() => validateGcsResultUrl('https://evil.example/result'), WorkflowClientError)
})

test('validates workflow limits, explicit folder credit cap, and reviewed redaction apply', () => {
  assert.equal(WORKFLOW_LIMITS.compress.maxBytes, 1024 ** 3)
  assert.equal(WORKFLOW_LIMITS.folder_batch.maxBytes, 256 * 1024 ** 2)
  assert.equal(WORKFLOW_LIMITS.folder_batch.maxCredits, 100)
  assert.equal(WORKFLOW_LIMITS.source_pack.maxBytes, 256 * 1024 ** 2)
  assert.equal(WORKFLOW_LIMITS.smart_redact.maxBytes, 256 * 1024 ** 2)
  assert.equal(WORKFLOW_LIMITS.smart_redact.maxPages, 100)
  assert.throws(() => validateWorkflowSubmission({
    workflow: 'folder_batch', path: '/tmp/input.zip', options: {}, maxCredits: 101, idempotencyKey: 'batch-1',
  }), /1 to 100/)
  assert.throws(() => validateWorkflowSubmission({
    workflow: 'smart_redact', path: '/tmp/input.pdf', options: { mode: 'apply' }, maxCredits: 1, idempotencyKey: 'redact-1',
  }), /reviewed: true/)
  assert.throws(() => validateWorkflowSubmission({
    workflow: 'smart_redact', path: '/tmp/input.pdf', options: {
      mode: 'apply', reviewed: true, sourceSha256: sourceSha, regions: [{ page: 101, region: { x: 0, y: 0, width: 1, height: 1 } }],
    }, maxCredits: 1, idempotencyKey: 'redact-2',
  }), /normalized coordinates/)
  assert.doesNotThrow(() => validateWorkflowSubmission({
    workflow: 'smart_redact', path: '/tmp/input.pdf', options: { mode: 'inspect' }, maxCredits: 1, idempotencyKey: 'redact-3',
  }))
})

test('streams 8 MiB then 256 KiB GCS chunks with no API authorization header', async () => {
  const { directory, path } = await fixture(GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY)
  const calls = []
  try {
    await uploadFileInGcsChunks({
      path,
      size: GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY,
      contentType: 'application/pdf',
      sessionUrl: validateGcsSessionUrl('https://storage.googleapis.com/upload/storage/v1/b/hot/o?upload_id=opaque'),
      fetcher: async (_url, init) => {
        calls.push(init)
        return new Response('', calls.length === 1
          ? { status: 308, headers: { range: `bytes=0-${GCS_CHUNK_BYTES - 1}` } }
          : { status: 201 })
      },
    })
    assert.equal(calls.length, 2)
    assert.equal(calls[0].headers['Content-Length'], String(GCS_CHUNK_BYTES))
    assert.equal(calls[0].headers['Content-Range'], `bytes 0-${GCS_CHUNK_BYTES - 1}/${GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY}`)
    assert.equal(calls[1].headers['Content-Length'], String(GCS_CHUNK_GRANULARITY))
    assert.equal(calls[0].headers['Content-Type'], 'application/pdf')
    assert.equal(calls[0].headers.Authorization, undefined)
    assert.equal(calls[0].headers.authorization, undefined)
    assert.equal(calls[0].redirect, 'manual')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('native fetch accepts a real GCS-style 308 without Location and validates its exact range', async () => {
  const { directory, path } = await fixture(GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY)
  const ranges = []
  const server = createServer((request, response) => {
    ranges.push(request.headers['content-range'])
    request.resume()
    if (ranges.length === 1) response.writeHead(308, { Range: `bytes=0-${GCS_CHUNK_BYTES - 1}` }).end()
    else response.writeHead(201).end()
  })
  try {
    await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()))
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const localUrl = `http://127.0.0.1:${address.port}/resumable`
    await uploadFileInGcsChunks({
      path,
      size: GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY,
      contentType: 'application/pdf',
      sessionUrl: validateGcsSessionUrl('https://storage.googleapis.com/upload/storage/v1/b/hot/o?upload_id=opaque'),
      fetcher: (_url, init) => fetch(localUrl, init),
    })
    assert.deepEqual(ranges, [
      `bytes 0-${GCS_CHUNK_BYTES - 1}/${GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY}`,
      `bytes ${GCS_CHUNK_BYTES}-${GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY - 1}/${GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY}`,
    ])
  } finally {
    await new Promise(resolve => server.close(resolve))
    await rm(directory, { recursive: true, force: true })
  }
})

test('resumable uploads reject any Location header instead of following it', async () => {
  const { directory, path } = await fixture(GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY)
  try {
    await assert.rejects(
      () => uploadFileInGcsChunks({
        path, size: GCS_CHUNK_BYTES + GCS_CHUNK_GRANULARITY, contentType: 'application/pdf',
        sessionUrl: validateGcsSessionUrl('https://storage.googleapis.com/upload/storage/v1/b/hot/o?upload_id=opaque'),
        fetcher: async () => new Response('', { status: 308, headers: { range: `bytes=0-${GCS_CHUNK_BYTES - 1}`, location: 'https://evil.example/next' } }),
      }),
      error => error instanceof WorkflowClientError && error.code === 'gcs_upload_redirect',
    )
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('submits init/upload/finalize without exposing the GCS bearer URL or API key to GCS', async () => {
  const { directory, path } = await fixture()
  const apiCalls = []
  const gcsCalls = []
  try {
    const result = await submitWorkflowFromFile({
      api: {
        outputDir: directory,
        apiFetch: async (route, init = {}) => {
          apiCalls.push([route, init])
          if (route === '/api/v1/workflow-jobs') {
            return Response.json({ upload: { id: uploadId, job_id: jobId, state: 'created', session_uri: 'https://storage.googleapis.com/upload/storage/v1/b/hot/o?upload_id=opaque-secret' } })
          }
          return Response.json({ job: { id: jobId, status: 'queued' } }, { status: 202 })
        },
        gcsFetch: async (_url, init = {}) => {
          gcsCalls.push(init)
          return new Response('', { status: 201 })
        },
      },
      workflow: 'compress', path, options: {}, maxCredits: 1, idempotencyKey: 'compress-intent-1',
    })
    assert.deepEqual(result, { uploadId, jobId, state: 'queued' })
    assert.equal(JSON.stringify(result).includes('opaque-secret'), false)
    assert.equal(gcsCalls[0].headers.Authorization, undefined)
    assert.equal(apiCalls.length, 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('idempotent existing upload returns safe IDs for polling without GCS or finalize replay', async () => {
  const { directory, path } = await fixture()
  const apiCalls = []; let gcsCalled = false
  try {
    const result = await submitWorkflowFromFile({
      api: {
        outputDir: directory,
        apiFetch: async (route) => {
          apiCalls.push(route)
          return Response.json({ upload: { id: uploadId, job_id: jobId, state: 'existing', session_uri: null } })
        },
        gcsFetch: async () => { gcsCalled = true; return new Response('', { status: 201 }) },
      },
      workflow: 'compress', path, options: {}, maxCredits: 1, idempotencyKey: 'compress-existing-1',
    })
    assert.deepEqual(result, { uploadId, jobId, state: 'existing' })
    assert.deepEqual(apiCalls, ['/api/v1/workflow-jobs'])
    assert.equal(gcsCalled, false)
    assert.match(workflowRecoveryNext(result.state), /exactpdf_workflow_status/)
    assert.match(workflowRecoveryNext(result.state), /cannot be resumed/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('finalization failure exposes safe recovery IDs without replaying init or GCS upload', async () => {
  const { directory, path } = await fixture()
  const apiCalls = []; let gcsCalls = 0
  try {
    await assert.rejects(
      () => submitWorkflowFromFile({
        api: {
          outputDir: directory,
          apiFetch: async (route) => {
            apiCalls.push(route)
            if (route === '/api/v1/workflow-jobs') return Response.json({ upload: { id: uploadId, job_id: jobId, state: 'created', session_uri: 'https://storage.googleapis.com/upload/storage/v1/b/hot/o?upload_id=opaque-secret' } })
            return Response.json({ error: 'try later', code: 'workflow_unavailable' }, { status: 503 })
          },
          gcsFetch: async () => { gcsCalls += 1; return new Response('', { status: 201 }) },
        },
        workflow: 'compress', path, options: {}, maxCredits: 1, idempotencyKey: 'compress-finalize-recovery-1',
      }),
      error => error instanceof WorkflowClientError &&
        error.code === 'workflow_finalize_recoverable' &&
        JSON.stringify(error.recovery) === JSON.stringify({ uploadId, jobId, state: 'finalization_pending' }),
    )
    assert.deepEqual(apiCalls, ['/api/v1/workflow-jobs', `/api/v1/workflow-jobs/${uploadId}`])
    assert.equal(gcsCalls, 1)
    const next = workflowRecoveryNext('finalization_pending')
    assert.match(next, /exactpdf_workflow_status/)
    assert.match(next, /exactpdf_workflow_finalize/)
    assert.match(next, /rejected or expired/)
    assert.equal(next.includes('opaque-secret'), false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('same-upload finalization posts only the validated upload ID and never initializes or uploads bytes', async () => {
  const apiCalls = []; let gcsCalled = false
  const api = {
    outputDir: tmpdir(),
    apiFetch: async (route, init = {}) => {
      apiCalls.push([route, init])
      return Response.json({ job: { id: jobId, status: 'queued' } }, { status: 202 })
    },
    gcsFetch: async () => { gcsCalled = true; throw new Error('must not upload') },
  }
  const first = await finalizeWorkflowUpload({ api, uploadId })
  const replay = await finalizeWorkflowUpload({ api, uploadId })
  assert.deepEqual(first, { uploadId, jobId, state: 'queued' })
  assert.deepEqual(replay, { uploadId, jobId, state: 'queued' })
  assert.deepEqual(apiCalls.map(([route]) => route), [
    `/api/v1/workflow-jobs/${uploadId}`,
    `/api/v1/workflow-jobs/${uploadId}`,
  ])
  assert.equal(apiCalls.every(([, init]) => init.method === 'POST'), true)
  assert.equal(gcsCalled, false)
  await assert.rejects(
    () => finalizeWorkflowUpload({ api, uploadId: 'not-a-uuid' }),
    error => error instanceof WorkflowClientError && error.code === 'invalid_upload_id',
  )
  assert.equal(apiCalls.length, 2)
})

test('same-upload finalization stops on rejected or expired responses without GCS activity', async () => {
  for (const [status, code] of [[404, 'upload_not_found'], [410, 'upload_expired']]) {
    let gcsCalled = false
    const api = {
      outputDir: tmpdir(),
      apiFetch: async () => Response.json({ error: 'Upload is no longer finalizable', code }, { status }),
      gcsFetch: async () => { gcsCalled = true; throw new Error('must not upload') },
    }
    await assert.rejects(
      () => finalizeWorkflowUpload({ api, uploadId }),
      error => error instanceof WorkflowClientError && error.code === code,
    )
    assert.equal(gcsCalled, false)
  }
})

test('privacy-safe inspection emits only SHA and normalized regions, never a result URL', async () => {
  const api = {
    outputDir: tmpdir(),
    apiFetch: async () => Response.json({ job: {
      id: jobId, workflow: 'smart_redact', status: 'succeeded', result_url: 'https://storage.googleapis.com/hot/redaction.json?signature=opaque',
      inspection: { source_sha256: sourceSha, regions: [{ page: 1, region: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }] },
      metrics: { source_sha256: sourceSha, findings: 'forbidden' },
    } }),
  }
  const publicStatus = toPublicWorkflowStatus(await getWorkflowJob(api, jobId))
  assert.deepEqual(publicStatus.inspection, { source_sha256: sourceSha, regions: [{ page: 1, region: { x: 0.1, y: 0.2, width: 0.3, height: 0.4 } }] })
  assert.equal('result_url' in publicStatus, false)
  assert.equal(JSON.stringify(publicStatus).includes('forbidden'), false)
})

test('failed or nonterminal jobs cannot cause an output download', async () => {
  let gcsCalled = false
  await assert.rejects(
    () => downloadWorkflowResult({
      api: { outputDir: tmpdir(), gcsFetch: async () => { gcsCalled = true; return new Response() }, apiFetch: async () => new Response() },
      job: { id: jobId, workflow: 'compress', status: 'failed', result_url: 'https://storage.googleapis.com/hot/output.pdf?signature=opaque' },
    }),
    /Only succeeded/,
  )
  assert.equal(gcsCalled, false)
})

test('passes the server verification through and withholds unverified redaction downloads', async () => {
  const base = { id: jobId, workflow: 'smart_redact', status: 'succeeded', result_url: 'https://storage.googleapis.com/bucket/object?X-Goog-Signature=abc' }
  const verified = { state: 'verified', summary: 'Verified: 15 of 15 checks passed on 1 page.', checks_passed: 15, checks_run: 15, page_count: 1, output_sha256: 'b'.repeat(64), limitations: ['x'] }
  const status = toPublicWorkflowStatus({ ...base, verification: verified })
  assert.equal(status.result_available, true)
  assert.deepEqual(status.verification, verified)
  for (const verification of [undefined, { state: 'unverified', summary: 'Download withheld.' }]) {
    const job = { ...base, ...(verification ? { verification } : {}) }
    assert.equal(toPublicWorkflowStatus(job).result_available, false)
    await assert.rejects(() => downloadWorkflowResult({ api: { outputDir: tmpdir() }, job }), (error) => error instanceof WorkflowClientError && error.code === 'result_unavailable')
  }
})
