/**
 * 文件解析
 *
 * 浏览器只负责挑文件，解析放在服务端：
 *   - 纯文本 / 代码 / JSON / CSV  → 直接 UTF-8 解码
 *   - 图片                       → base64 data URL（走 vision 模型）
 *   - PDF                        → 解 FlateDecode 流后抽取文本（尽力而为）
 *   - DOCX                       → 读 zip 里的 word/document.xml
 * 解析不出文本时明确告知，而不是塞一堆乱码给模型。
 */

export interface Attachment {
  kind: 'text' | 'image';
  name: string;
  mime: string;
  size: number;
  text?: string;
  dataUrl?: string;
  note?: string;
}

export const MAX_FILE_BYTES = 12 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 6 * 1024 * 1024;
export const MAX_TEXT_CHARS = 120_000;

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'conf',
  'log', 'xml', 'html', 'htm', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx',
  'vue', 'svelte', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'swift', 'c', 'h', 'cpp', 'hpp', 'cs',
  'php', 'sh', 'bash', 'zsh', 'sql', 'graphql', 'gql', 'dockerfile', 'makefile', 'env', 'tex',
]);

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}

function latin1(bytes: Uint8Array): string {
  let out = '';
  const chunk = 0x2000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
  }
  return out;
}

function toBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

async function inflate(bytes: Uint8Array, raw = false): Promise<Uint8Array> {
  const stream = new Blob([bytes]).stream().pipeThrough(
    new DecompressionStream(raw ? 'deflate-raw' : 'deflate')
  );
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

function decodeText(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8').decode(bytes);
  return text.replace(/^\uFEFF/, '').replace(/\u0000/g, '');
}

function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 4096);
  let nulls = 0;
  for (const byte of sample) if (byte === 0) nulls += 1;
  return sample.length > 0 && nulls / sample.length > 0.02;
}

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/* ------------------------------------------------------------------ */
/* PDF                                                                 */
/* ------------------------------------------------------------------ */

const PDF_ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  '(': '(',
  ')': ')',
  '\\': '\\',
};

function decodePdfString(raw: string): string {
  return raw.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_match, esc: string) => {
    if (/^[0-7]+$/.test(esc)) return String.fromCharCode(parseInt(esc, 8));
    return PDF_ESCAPES[esc] ?? esc;
  });
}

function decodeHexString(raw: string): string {
  const hex = raw.replace(/[^0-9a-fA-F]/g, '');
  let out = '';
  for (let i = 0; i + 1 < hex.length; i += 2) {
    out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
  }
  return out;
}

function pdfBlockText(block: string): string {
  // 按出现顺序抓「字符串字面量 / 十六进制串 / 数组 / 换行定位算子」
  const token =
    /\((?:\\[\s\S]|[^\\)])*\)|<[0-9A-Fa-f\s]+>|\[(?:[^\[\]\\]|\\.)*\]|\bT[dD]\b|\bT\*/g;
  let out = '';
  let previousWasText = false;
  let match: RegExpExecArray | null;
  while ((match = token.exec(block))) {
    const value = match[0];
    if (value.startsWith('(')) {
      if (previousWasText) out += ' ';
      out += decodePdfString(value.slice(1, -1));
      previousWasText = true;
    } else if (value.startsWith('<')) {
      if (previousWasText) out += ' ';
      out += decodeHexString(value.slice(1, -1));
      previousWasText = true;
    } else if (value.startsWith('[')) {
      let joined = '';
      const inner = value.slice(1, -1);
      const piece =
        /\((?:\\[\s\S]|[^\\)])*\)|<[0-9A-Fa-f\s]+>/g;
      let sub: RegExpExecArray | null;
      while ((sub = piece.exec(inner))) {
        const item = sub[0];
        joined += item.startsWith('(')
          ? decodePdfString(item.slice(1, -1))
          : decodeHexString(item.slice(1, -1));
      }
      if (joined) {
        if (previousWasText) out += ' ';
        out += joined;
        previousWasText = true;
      }
    } else {
      out += '\n';
      previousWasText = false;
    }
  }
  return out;
}

/** 文本可信度：控制字符太多说明是 CID 编码，抽出来也是乱码 */
function looksLikeText(text: string): boolean {
  const stripped = text.replace(/\s/g, '');
  if (stripped.length < 8) return false;
  let good = 0;
  for (const char of stripped) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 0x20 && code !== 0x7f) good += 1;
  }
  return good / stripped.length > 0.85;
}

async function extractPdf(bytes: Uint8Array): Promise<string> {
  const source = latin1(bytes);
  let collected = '';
  let cursor = 0;
  let streams = 0;

  while (streams < 400) {
    const start = source.indexOf('stream', cursor);
    if (start < 0) break;
    const dict = source.slice(Math.max(0, start - 800), start);
    let dataStart = start + 6;
    if (source[dataStart] === '\r') dataStart += 1;
    if (source[dataStart] === '\n') dataStart += 1;
    const end = source.indexOf('endstream', dataStart);
    if (end < 0) break;
    cursor = end + 9;
    streams += 1;

    const rawText = source.slice(dataStart, end);
    if (rawText.length > 5_000_000) continue;
    let content = rawText;
    if (/\/FlateDecode/.test(dict)) {
      try {
        content = latin1(await inflate(toBytes(rawText)));
      } catch {
        continue;
      }
    }
    if (!/\bBT\b/.test(content)) continue;
    for (const block of content.split(/\bBT\b/).slice(1)) {
      collected += `${pdfBlockText(block.split(/\bET\b/)[0] ?? '')}\n`;
    }
  }

  const cleaned = collected
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!looksLikeText(cleaned)) return '';
  return cleaned;
}

/* ------------------------------------------------------------------ */
/* DOCX（最小 zip 读取器）                                             */
/* ------------------------------------------------------------------ */

function readUint32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
    0
  );
}

function readUint16(bytes: Uint8Array, offset: number): number {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

async function readZipEntry(bytes: Uint8Array, entryName: string): Promise<Uint8Array | null> {
  let eocd = -1;
  const floor = Math.max(0, bytes.length - 66000);
  for (let i = bytes.length - 22; i >= floor; i -= 1) {
    if (readUint32(bytes, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) return null;

  const count = readUint16(bytes, eocd + 10);
  let cursor = readUint32(bytes, eocd + 16);

  for (let i = 0; i < count; i += 1) {
    if (readUint32(bytes, cursor) !== 0x02014b50) return null;
    const method = readUint16(bytes, cursor + 10);
    const compressedSize = readUint32(bytes, cursor + 20);
    const nameLength = readUint16(bytes, cursor + 28);
    const extraLength = readUint16(bytes, cursor + 30);
    const commentLength = readUint16(bytes, cursor + 32);
    const localOffset = readUint32(bytes, cursor + 42);
    const name = latin1(bytes.subarray(cursor + 46, cursor + 46 + nameLength));

    if (name === entryName) {
      const localNameLength = readUint16(bytes, localOffset + 26);
      const localExtraLength = readUint16(bytes, localOffset + 28);
      const dataStart = localOffset + 30 + localNameLength + localExtraLength;
      const data = bytes.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return data;
      if (method === 8) {
        try {
          return await inflate(data, true);
        } catch {
          return null;
        }
      }
      return null;
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  return null;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&');
}

async function extractDocx(bytes: Uint8Array): Promise<string> {
  const xmlBytes = await readZipEntry(bytes, 'word/document.xml');
  if (!xmlBytes) return '';
  const xml = new TextDecoder('utf-8').decode(xmlBytes);
  const text = xml
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:br\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '');
  return decodeEntities(text)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/* ------------------------------------------------------------------ */
/* 入口                                                                */
/* ------------------------------------------------------------------ */

export interface ExtractOptions {
  /** 图片是否走 data URL（非 vision 模型可以关掉省流量） */
  allowImage?: boolean;
}

export async function extractFile(
  file: File,
  options: ExtractOptions = {}
): Promise<Attachment> {
  const name = file.name || 'file';
  const mime = file.type || 'application/octet-stream';
  const size = file.size;
  const ext = extensionOf(name);

  if (size > MAX_FILE_BYTES) {
    throw new Error(`「${name}」超过 ${Math.round(MAX_FILE_BYTES / 1024 / 1024)}MB 上限`);
  }

  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
    if (options.allowImage === false) {
      throw new Error('当前模型不支持图片，请先切换到支持视觉的模型');
    }
    if (size > MAX_IMAGE_BYTES) {
      throw new Error(`图片「${name}」超过 ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)}MB 上限`);
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const type = mime.startsWith('image/') ? mime : `image/${ext === 'jpg' ? 'jpeg' : ext}`;
    return {
      kind: 'image',
      name,
      mime: type,
      size,
      dataUrl: `data:${type};base64,${toBase64(bytes)}`,
    };
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  let text = '';

  if (ext === 'pdf' || mime === 'application/pdf') {
    text = await extractPdf(bytes);
    if (!text) {
      return {
        kind: 'text',
        name,
        mime,
        size,
        text: '',
        note: '未能提取到 PDF 文本（可能是扫描件或使用了特殊字体编码），可以改用 .txt / .md，或直接粘贴内容',
      };
    }
  } else if (ext === 'docx' || mime.includes('wordprocessingml')) {
    text = await extractDocx(bytes);
    if (!text) {
      return {
        kind: 'text',
        name,
        mime,
        size,
        text: '',
        note: '未能读取 DOCX 内容，可以另存为 .txt 后重试',
      };
    }
  } else if (TEXT_EXTENSIONS.has(ext) || mime.startsWith('text/') || mime.includes('json')) {
    if (looksBinary(bytes)) throw new Error(`「${name}」看起来是二进制文件，暂不支持`);
    text = decodeText(bytes);
  } else if (!looksBinary(bytes)) {
    text = decodeText(bytes);
  } else {
    throw new Error(`暂不支持「${ext || mime}」格式，请上传文本、PDF、DOCX 或图片`);
  }

  const truncated = text.length > MAX_TEXT_CHARS;
  return {
    kind: 'text',
    name,
    mime,
    size,
    text: truncated ? text.slice(0, MAX_TEXT_CHARS) : text,
    note: truncated ? `内容过长，已截断到 ${MAX_TEXT_CHARS} 字符` : undefined,
  };
}
