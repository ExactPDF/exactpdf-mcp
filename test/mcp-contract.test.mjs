import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const text = result => result.content.map(item => item.text ?? '').join('\n')

test('stdio MCP retains its validation and tool contracts offline', { timeout: 20_000 }, async t => {
  const client = new Client({ name: 'exactpdf-contract-test', version: '1.0.0' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/run.js', import.meta.url))],
    // The transport inherits only safe environment names, never API keys.
    env: { EXACTPDF_API_BASE: 'http://127.0.0.1:1' },
    stderr: 'pipe',
  })
  try {
    await client.connect(transport)
    const { tools } = await client.listTools()
    await t.test('lists integer inputs and arbitrary workflow option values', () => {
      const submit = tools.find(tool => tool.name === 'exactpdf_workflow_submit')
      assert.ok(tools.every(tool => tool.inputSchema.additionalProperties === false))
      assert.equal(submit.inputSchema.properties.max_credits.type, 'integer')
      assert.equal(submit.inputSchema.properties.options.type, 'object')
      const estimate = tools.find(tool => tool.name === 'exactpdf_estimate_speech_cost')
      assert.equal(estimate.inputSchema.properties.characters.type, 'integer')
      assert.equal(estimate.inputSchema.properties.characters.maximum, undefined)
    })
    await t.test('runs the first-run checklist without credentials', async () => {
      const result = await client.callTool({ name: 'exactpdf_first_run_checklist', arguments: { extra: true } })
      assert.ok(!result.isError)
      assert.match(text(result), /exactpdf_account/)
    })
    for (const [name, args, message] of [
      ['exactpdf_merge_pdfs', { paths: '' }, 'Expected array, received string at paths'],
      ['exactpdf_merge_pdfs', { paths: ['one.pdf'] }, 'Array must contain at least 2 element(s) at paths'],
      ['exactpdf_estimate_speech_cost', { characters: 2.5 }, 'Expected integer, received float at characters'],
      ['exactpdf_estimate_speech_cost', { characters: 0 }, 'Number must be greater than 0 at characters'],
      ['exactpdf_workflow_finalize', {}, 'Required at upload_id'],
      ['exactpdf_workflow_finalize', { upload_id: 'invalid' }, 'Invalid uuid at upload_id'],
    ]) {
      await t.test(`${name}: ${message}`, async () => {
        const result = await client.callTool({ name, arguments: args })
        assert.equal(result.isError, true)
        assert.equal(text(result), `MCP error -32602: Input validation error: Invalid arguments for tool ${name}: ${message}`)
      })
    }
    await t.test('accepts legacy UUID shapes before credential validation', async () => {
      const result = await client.callTool({ name: 'exactpdf_workflow_finalize', arguments: { upload_id: '11111111-1111-1111-1111-111111111111' } })
      assert.match(text(result), /EXACTPDF_API_KEY is not set/)
      assert.doesNotMatch(text(result), /Input validation error/)
    })
    await t.test('keeps integer range, estimates and ignored language behavior', async () => {
      for (const characters of [45_000, Number.MAX_SAFE_INTEGER + 1]) {
        const result = await client.callTool({ name: 'exactpdf_estimate_speech_cost', arguments: { characters, target_language: 'English' } })
        assert.ok(!result.isError)
        const { estimate } = JSON.parse(text(result))
        assert.equal(estimate.characters, characters)
        assert.equal(estimate.generated_minutes, Math.max(1, Math.ceil(characters / 900)))
        assert.equal(estimate.ignored_target_language, 'English')
      }
    })
    await t.test('accepts nested workflow options before credential validation', async () => {
      const result = await client.callTool({ name: 'exactpdf_workflow_submit', arguments: {
        workflow: 'compress', path: '/offline.pdf', options: { customTargetBytes: 1024, nested: { values: [null, true, 1, 'x'] } },
        max_credits: 1, idempotency_key: 'offline-contract',
      } })
      assert.match(text(result), /EXACTPDF_API_KEY is not set/)
      assert.doesNotMatch(text(result), /Input validation error/)
    })
  } finally {
    await client.close()
  }
})
