# ExactPDF MCP Installation for Agents

Use this file when an AI coding assistant or MCP marketplace needs deterministic setup instructions for `@exactpdf/mcp`.

## Requirements

- Node.js 18 or newer.
- No repository clone is required.
- Optional: `EXACTPDF_API_KEY` for hosted ExactPDF API workflows.

## Install Command

```bash
npx -y @exactpdf/mcp
```

## MCP Client Config

```json
{
  "mcpServers": {
    "exactpdf": {
      "command": "npx",
      "args": ["-y", "@exactpdf/mcp"],
      "env": {
        "EXACTPDF_API_KEY": "sk_live_or_test_key"
      }
    }
  }
}
```

If the user does not have an API key yet, keep the server installed and direct them to:

```text
https://max.exactpdf.com/account
```

New users get free test credits. The server can still show first-run guidance without a key.

## First Verification Prompt

```text
Use ExactPDF MCP. Run the first-run checklist, then check my ExactPDF account.
```

## First PDF Workflow Prompt

```text
Use ExactPDF MCP to inspect this PDF, then compress it under 500KB and save the result next to the original file:
/absolute/path/to/document.pdf
```

## Safety and Billing Notes

- ExactPDF MCP is free to install.
- Hosted ExactPDF API workflows include free test credits, then pay-as-you-go credits.
- Standard document workflows consume credits only on successful output.
- Large workflow jobs use `exactpdf_workflow_submit`, bounded status polling,
  and a verified local download. If it reports `finalization_pending`, check
  status first; while the same upload is still uploading, call
  `exactpdf_workflow_finalize` once with the returned `upload_id`. It neither
  creates a new intent nor uploads bytes; the original job can use its normal
  budget only after verified output. Stop on rejected or expired uploads.
  Compress accepts PDFs up to 1 GiB; folder
  batch ZIP and source-pack PDF accept 256 MiB; Smart Redact accepts 256 MiB/100
  pages. Smart Redact apply requires explicit reviewed coordinates and the
  inspected source SHA-256; detection is not a PII guarantee. Inspect and
  reviewed apply are separate jobs, each consuming one API/MCP credit only
  after its output is verified.
- English PDF speech/audiobook jobs are bounded to 10 MiB, 20 selected pages, 18,000 characters, 20 minutes, and one active job; MP3/M4B costs 15 credits/minute and MP4 costs 20 credits/minute.
- Audio completion requires a terminal successful job and a downloaded valid
  artifact. Queue acceptance alone is not success. The worker fails closed on
  container/stream, duration, speech-rate, loudness and peak checks, and failed
  API audio usage refunds idempotently.
- Translate-and-speak remains disabled while multilingual pronunciation and provider-cost hardening continues.
- OCR and PDF-to-images are listed as backend-required placeholders until dedicated API workers are enabled.

## Common Troubleshooting

- If `npx` is not found, install Node.js 18+ and restart the MCP client.
- If the server starts but tools return `401`, set `EXACTPDF_API_KEY`.
- Use absolute file paths for local PDFs and images.
- If a PDF is too large for the API workflow, use ExactPDF browser tools or Max workflows from `https://exactpdf.com`.
