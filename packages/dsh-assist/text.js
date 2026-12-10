export function splitWechatText(input, maxBytes = 4000) {
  const chunks = []; let value = '', bytes = 0;
  for (const char of String(input ?? '')) {
    const length = Buffer.byteLength(char, 'utf8');
    if (bytes + length > maxBytes && value) { chunks.push(value); value = ''; bytes = 0; }
    value += char; bytes += length;
  }
  if (value.trim()) chunks.push(value);
  return chunks;
}
export function wechatPlainText(input) {
  return String(input ?? '').replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/```[a-zA-Z0-9_-]*\n?/g, '').replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1').replace(/__([^_]+)__/g, '$1').replace(/`([^`\n]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\((\S+?)\)/g, (_, label, url) => label === url ? url : `${label}（${url}）`)
    .replace(/^\s*>\s?/gm, '').replace(/\n{3,}/g, '\n\n').trim();
}
