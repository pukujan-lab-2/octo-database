/**
 * PDF reading for file ingest (issue #365).
 *
 * Each page is rendered to PNG (poppler `pdftoppm`) and sent to a reader model
 * (PaddleOCR-VL served by llama.cpp `llama-server`, OpenAI-compatible) that returns
 * the page as Markdown with table rows kept together. The PDF's own text layer
 * (`pdftotext`) is read as well: it is the fallback when no reader is configured,
 * and the reference the number check compares passages against.
 *
 * Env:
 *   OCTO_READER_URL     OpenAI-compatible base URL, e.g. http://host.docker.internal:8090/v1.
 *                       Several comma-separated URLs are tried in order; each file uses
 *                       the first one that answers (e.g. a GPU machine, then a local one).
 *   OCTO_READER_MODEL   model name sent to the server (default paddleocr-vl)
 *   OCTO_READER_PROMPT  task prompt (default "OCR:")
 */

import { execFile } from 'child_process';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';

const run = promisify(execFile);

export interface ReaderConfig {
  /** Reader base URLs in the order they are tried. */
  baseUrls: string[];
  model: string;
  prompt: string;
}

export function loadReaderConfigFromEnv(): ReaderConfig | null {
  const baseUrls = (process.env['OCTO_READER_URL'] ?? '')
    .split(',')
    .map((url) => url.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (baseUrls.length === 0) return null;
  return {
    baseUrls,
    model: process.env['OCTO_READER_MODEL'] ?? 'paddleocr-vl',
    prompt: process.env['OCTO_READER_PROMPT'] ?? 'OCR:',
  };
}

/**
 * Returns the first reader that answers `GET /models` within a few seconds. A
 * reader that starts its model on demand (llama-swap) answers this before the
 * model is loaded, so a cold GPU machine still wins over a warm fallback.
 */
export async function pickReaderUrl(baseUrls: string[]): Promise<string> {
  for (const baseUrl of baseUrls) {
    try {
      const response = await fetch(`${baseUrl}/models`, { signal: AbortSignal.timeout(5000) });
      if (response.ok) return baseUrl;
    } catch {
      // Unreachable (machine off or asleep): try the next one.
    }
  }
  throw new Error(`no reader answered: ${baseUrls.join(', ')}`);
}

export interface PdfPage {
  page: number;
  /** The PDF's own text layer for this page (empty for a scan). */
  textLayer: string;
  /** Reader Markdown, or null when no reader is configured. */
  markdown: string | null;
  /** Rendered page PNG when rendered for the reader or multimodal page indexing. */
  png?: Buffer | null;
}

/** Sends one page image to the reader and returns its Markdown. */
export async function readPageImage(config: ReaderConfig, baseUrl: string, png: Buffer): Promise<string> {
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: config.model,
      temperature: 0,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${png.toString('base64')}` } },
            { type: 'text', text: config.prompt },
          ],
        },
      ],
    }),
    signal: AbortSignal.timeout(10 * 60 * 1000),
  });
  if (!response.ok) {
    throw new Error(`reader returned ${response.status}: ${(await response.text()).slice(0, 200)}`);
  }
  const body = (await response.json()) as { choices?: Array<{ message?: { content?: string } }> };
  return body.choices?.[0]?.message?.content ?? '';
}

/**
 * Reads every page of a PDF: its text layer always, reader Markdown when a
 * reader is configured, and rendered page PNGs when `reader` is set or
 * `options.renderPages` is true (used by multimodal PDF page indexing).
 * Pages are numbered from 1, as in the PDF.
 */
export async function readPdf(
  bytes: Buffer,
  reader: ReaderConfig | null,
  options?: { renderPages?: boolean }
): Promise<PdfPage[]> {
  const dir = await mkdtemp(join(tmpdir(), 'octo-pdf-'));
  try {
    const pdf = join(dir, 'in.pdf');
    await writeFile(pdf, bytes);

    const { stdout } = await run('pdftotext', ['-layout', '-enc', 'UTF-8', pdf, '-'], {
      maxBuffer: 256 * 1024 * 1024,
    });
    // pdftotext ends every page with a form feed.
    const layers = stdout.split('\f');
    if (layers.length > 1 && layers[layers.length - 1]!.trim() === '') layers.pop();

    const pages: PdfPage[] = layers.map((textLayer, i) => ({ page: i + 1, textLayer, markdown: null }));
    if (!reader && !options?.renderPages) return pages;

    try {
      await run('pdftoppm', ['-r', '150', '-png', pdf, join(dir, 'p')], { maxBuffer: 16 * 1024 * 1024 });
    } catch (err) {
      // Rendering is mandatory when the OCR reader is active, but best-effort
      // when only requested for optional multimodal page embeddings.
      if (reader) throw err;
      return pages;
    }

    // pdftoppm names pages p-1.png or p-01.png depending on the page count.
    const images = (await readdir(dir))
      .map((name) => ({ name, page: Number(/^p-(\d+)\.png$/.exec(name)?.[1]) }))
      .filter((f) => Number.isInteger(f.page) && f.page > 0)
      .sort((a, b) => a.page - b.page);

    const baseUrl = reader ? await pickReaderUrl(reader.baseUrls) : null;
    for (const image of images) {
      const png = await readFile(join(dir, image.name));
      const markdown = reader && baseUrl ? await readPageImage(reader, baseUrl, png) : null;
      const existing = pages[image.page - 1];
      if (existing) {
        if (markdown !== null) existing.markdown = markdown;
        existing.png = png;
      } else {
        pages[image.page - 1] = { page: image.page, textLayer: '', markdown, png };
      }
    }
    return pages.filter(Boolean);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
