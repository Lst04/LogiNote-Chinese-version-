/** PDF text sanitization mirrored from the desktop parser (src/electron/pdf.ts). */
const KANGXI_MAP: Record<string, string> = {
  '\u2f64': '用',
  '\u2f1b': '力',
  '\u2f56': '厂',
  '\u2f4d': '十',
  '\u2f6c': '目',
  '\u2ea5': '又',
  '\u2e93': '日',
  '\u2f88': '马',
  '\u2f92': '鱼',
  '\u2e9f': '亠',
  '\u2f82': '页',
  '\u2f7d': '页',
};

/** 通用兼容区字符映射（全角字母数字等） */
const COMPAT_MAP: Record<string, string> = {
  '\uff02': '"',
  '\u300c': '"',
  '\u300d': '"',
  '\u201c': '"',
  '\u201d': '"',
  '\u2018': "'",
  '\u2019': "'",
  '\u3000': ' ',
  '\u3001': ',',
  '\u3002': '.',
};

/** 清理抽取文本：映射已知乱码但绝不删除未知的合法 Unicode 字符。 */
export function sanitizePdfText(text: string): string {
  let out = text;
  // 统一换行为 \n
  out = out.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  // Compatibility normalization destroys mathematical meaning (²→2, ₁→1, 𝑥→x).
  // Keep canonical normalization; fold only full-width ASCII, never math glyphs.
  out = out.normalize('NFC').replace(/[\uFF01-\uFF5E]/gu,
    (char) => String.fromCharCode(char.charCodeAt(0) - 0xFEE0));
  // 康熙部首 + 已知标点映射。未收录的部首或标点原样保留，交给质量检查提示人工复核。
  out = out.replace(
    /[\u2e80-\u2eff\u2f00-\u2fdf\uff00-\uff5e\u3000-\u303f\u2018\u2019\u201c\u201d]/g,
    (ch) => KANGXI_MAP[ch] ?? COMPAT_MAP[ch] ?? ch,
  );
  // 删除退格 U+0008 及其它无意义 C0 控制符（0x00-0x08、0x0B、0x0C、0x0E-0x1F、0x7F）。
  // 注意：必须保留 \t(0x09) 与 \n(0x0A)，否则会抹掉换行导致段落分块失效。
  out = out.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  // 删除零宽字符、行/段分隔符、BOM
  out = out.replace(/[\u200b-\u200f\u2028\u2029\u2060\ufeff]/g, '');
  // 水平空白归一（tab / 空格 → 单空格），保留换行
  out = out.replace(/[ \t\u00a0]+/g, ' ');
  // 连续空行收敛为单个空行
  out = out.replace(/\n{3,}/g, '\n\n');
  return out.trim();
}
