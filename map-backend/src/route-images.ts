import { createHash } from 'node:crypto';
import { createReadStream, constants as fsConstants } from 'node:fs';
import { access, mkdir, open, readdir, rename, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { exiftool } from 'exiftool-vendored';
import { DATA_DIR } from './db.js';

export type MediaKind = 'image' | 'video' | 'raw';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp']);
const VIDEO_EXTENSIONS = new Set(['.mp4']);
const RAW_EXTENSIONS = new Set(['.rw2']);

const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.rw2': 'image/x-panasonic-rw2',
};

const PREVIEW_DIR = path.join(DATA_DIR, 'media-previews');
const PREVIEW_TAGS = ['PreviewImage', 'JpgFromRaw', 'ThumbnailImage'] as const;

const previewInflight = new Map<string, Promise<string>>();

export function mediaKindForName(name: string): MediaKind | null {
  const ext = path.extname(name).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) {
    return 'image';
  }
  if (VIDEO_EXTENSIONS.has(ext)) {
    return 'video';
  }
  if (RAW_EXTENSIONS.has(ext)) {
    return 'raw';
  }
  return null;
}

export function isMediaFileName(name: string): boolean {
  return mediaKindForName(name) !== null;
}

export function mimeTypeForMedia(name: string): string {
  return MIME_TYPES[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Resolve a basename under folder. Returns null if the name escapes the folder
 * or is not an allowed media filename.
 */
export function resolveMediaPath(folder: string, name: string): string | null {
  const base = path.basename(name);
  if (!base || base !== name || base === '.' || base === '..') {
    return null;
  }
  if (!isMediaFileName(base)) {
    return null;
  }

  const folderResolved = path.resolve(folder);
  const fileResolved = path.resolve(folderResolved, base);
  const relative = path.relative(folderResolved, fileResolved);

  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    return null;
  }

  return fileResolved;
}

export async function listMediaNames(folder: string): Promise<string[]> {
  const entries = await readdir(folder, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && isMediaFileName(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

export async function assertReadableFile(filePath: string): Promise<void> {
  await access(filePath, fsConstants.R_OK);
}

export function createFileBodyStream(
  filePath: string,
  options?: { start?: number; end?: number },
): ReadableStream {
  const nodeStream = createReadStream(filePath, options);
  return Readable.toWeb(nodeStream) as ReadableStream;
}

function previewCacheKey(filePath: string, mtimeMs: number, size: number): string {
  return createHash('sha256').update(`${filePath}|${mtimeMs}|${size}`).digest('hex');
}

async function fileLooksLikeJpeg(filePath: string): Promise<boolean> {
  try {
    const handle = await open(filePath, 'r');
    try {
      const buf = Buffer.alloc(3);
      const { bytesRead } = await handle.read(buf, 0, 3, 0);
      return bytesRead >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

async function extractWithExiftool(sourcePath: string, destPath: string): Promise<boolean> {
  for (const tag of PREVIEW_TAGS) {
    try {
      const buffer = await exiftool.extractBinaryTagToBuffer(tag, sourcePath);
      if (!buffer || buffer.length < 100) {
        continue;
      }
      if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
        continue;
      }
      const tempPath = `${destPath}.${process.pid}.tmp`;
      await writeFile(tempPath, buffer);
      await rename(tempPath, destPath);
      return true;
    } catch {
      // try next tag
    }
  }

  try {
    await exiftool.extractJpgFromRaw(sourcePath, destPath);
    if (await fileLooksLikeJpeg(destPath)) {
      return true;
    }
  } catch {
    // fall through
  }

  return false;
}

function runMagick(sourcePath: string, destPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(
      'magick',
      [sourcePath, '-auto-orient', '-quality', '85', destPath],
      { windowsHide: true, stdio: 'ignore' },
    );
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0));
  });
}

async function generateRawPreview(sourcePath: string, destPath: string): Promise<void> {
  await mkdir(path.dirname(destPath), { recursive: true });

  if (await extractWithExiftool(sourcePath, destPath)) {
    return;
  }

  const tempPath = `${destPath}.${process.pid}.tmp.jpg`;
  if (await runMagick(sourcePath, tempPath)) {
    await rename(tempPath, destPath);
    return;
  }

  throw new Error(
    'Failed to generate RW2 preview (install ImageMagick `magick` if embedded JPEG is missing)',
  );
}

/**
 * Returns path to a cached JPEG preview for an RW2 file.
 * Regenerates when source mtime/size changes.
 */
export async function getRawPreviewPath(sourcePath: string): Promise<string> {
  const info = await stat(sourcePath);
  const key = previewCacheKey(sourcePath, info.mtimeMs, info.size);
  const destPath = path.join(PREVIEW_DIR, `${key}.jpg`);

  try {
    await access(destPath, fsConstants.R_OK);
    return destPath;
  } catch {
    // generate below
  }

  const existing = previewInflight.get(destPath);
  if (existing) {
    return existing;
  }

  const promise = generateRawPreview(sourcePath, destPath).then(() => destPath);
  previewInflight.set(destPath, promise);
  try {
    return await promise;
  } finally {
    previewInflight.delete(destPath);
  }
}

export function parseByteRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | null {
  if (!header || size <= 0) {
    return null;
  }

  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) {
    return null;
  }

  const startRaw = match[1];
  const endRaw = match[2];
  let start: number;
  let end: number;

  if (startRaw === '' && endRaw === '') {
    return null;
  }

  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) {
      return null;
    }
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startRaw);
    end = endRaw === '' ? size - 1 : Number(endRaw);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= size) {
    return null;
  }

  end = Math.min(end, size - 1);
  return { start, end };
}

export async function endMediaTools(): Promise<void> {
  await exiftool.end();
}
