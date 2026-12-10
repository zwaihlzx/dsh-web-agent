import assert from 'node:assert/strict'
import test from 'node:test'
import { extractPdf } from '../src/web/pdf.ts'

// 最小单页 PDF，unpdf 能解析（无 xref 也能容错重建）。
const minimalPdf = Buffer.from([
  '%PDF-1.4',
  '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj',
  '4 0 obj<</Length 44>>stream',
  'BT /F1 24 Tf 100 700 Td (Hello PDF) Tj ET',
  'endstream',
  'endobj',
  '5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj',
  'trailer<</Root 1 0 R/Size 6>>',
  '%%EOF',
].join('\n'))

test('pdftotext 缺失时降级到 unpdf，返回带页码的正文', async () => {
  const previous = process.env.DSH_PDFTOTEXT
  process.env.DSH_PDFTOTEXT = '/nonexistent/pdftotext'
  try {
    const pages = await extractPdf(minimalPdf, new AbortController().signal)
    assert.equal(pages.length, 1)
    assert.equal(pages[0].page, 1)
    assert.match(pages[0].text, /Hello PDF/)
  } finally {
    if (previous === undefined) delete process.env.DSH_PDFTOTEXT
    else process.env.DSH_PDFTOTEXT = previous
  }
})
