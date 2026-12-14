/** The email composer sends its message as an editor document (JSON), not as HTML. This turns it into the HTML a
 * mail client shows. Everything typed is escaped; anything a recipient would not receive is refused, not dropped. */

type Node = { type?: unknown; text?: unknown; attrs?: Record<string, unknown>; marks?: unknown; content?: unknown };
export class ComposerError extends Error {}

const escape = (value: unknown) => String(value).replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);
const object = (value: unknown): value is Node => !!value && typeof value === 'object' && !Array.isArray(value);
const MARKS = new Map(Object.entries({ bold: 'strong', italic: 'em', underline: 'u', strike: 's', code: 'code' }));
const BLOCKS = new Map(Object.entries({ bulletList: 'ul', taskList: 'ul', orderedList: 'ol', listItem: 'li', blockquote: 'blockquote', codeBlock: 'pre' }));
/** D1 refuses a value over 2 MB; escaping makes a message longer than what was typed. */
const LONGEST = 1_500_000;

function marked(text: string, marks: unknown): string {
  return (Array.isArray(marks) ? marks : []).filter(object).reduce((html, mark) => {
    const tag = MARKS.get(String(mark.type)), href = mark.type === 'link' ? String(mark.attrs?.href ?? '').trim() : '';
    if (tag) return `<${tag}>${html}</${tag}>`;
    if (mark.type !== 'link') return html;
    if (!/^(https?:\/\/|mailto:|tel:|sms:)/i.test(href)) throw new ComposerError(`the link "${href.slice(0, 80)}" does not work in an email. Use a full address that starts with https://`);
    return `<a href="${escape(href)}">${html}</a>`;
  }, text);
}

function render(node: unknown, depth: number): string {
  if (!object(node) || depth > 50) throw new ComposerError('the message could not be read');
  const inner = () => (Array.isArray(node.content) ? node.content : []).map(child => render(child, depth + 1)).join('');
  const type = String(node.type);
  if (type === 'text') return marked(escape(node.text ?? ''), node.marks);
  if (type === 'hardBreak') return '<br>';
  if (type === 'horizontalRule') return '<hr>';
  if (type === 'image' || type === 'uploadImage') throw new ComposerError('this CRM cannot send pictures yet. Remove the picture, or put a link to it in the message');
  if (type === 'heading') { const level = Math.min(3, Math.max(1, Number(node.attrs?.level) || 1)); return `<h${level}>${inner()}</h${level}>`; }
  if (type === 'orderedList' && Number(node.attrs?.start) > 1) return `<ol start="${Math.trunc(Number(node.attrs!.start))}">${inner()}</ol>`;
  // An empty paragraph is a blank line the writer left on purpose.
  if (type === 'paragraph') return `<p>${inner() || '<br>'}</p>`;
  if (type === 'taskItem') { const box = node.attrs?.checked === true ? '☑ ' : '☐ ', html = inner(); return `<li>${html.startsWith('<p>') ? `<p>${box}${html.slice(3)}` : box + html}</li>`; }
  const tag = BLOCKS.get(type);
  if (!tag) throw new ComposerError(`this CRM cannot send "${type.slice(0, 40)}" content`);
  return `<${tag}>${inner()}</${tag}>`;
}

/** The message as HTML, '' when nothing was written. A body that is not an editor document (an API caller's HTML) is returned as it came. */
export function composerHtml(body: string): string {
  let document: unknown;
  try { document = JSON.parse(body); } catch { return body; }
  if (!object(document) || document.type !== 'doc') return body;
  const html = (Array.isArray(document.content) ? document.content : []).map(node => render(node, 1)).join('');
  if (new TextEncoder().encode(html).length > LONGEST) throw new ComposerError('the message is too long');
  return /[^\s☐☑]/.test(html.replace(/<[^>]+>/g, '')) ? html : '';
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
/** The plain-text version of a composed message, with its lines and its typed characters kept. */
export function emailText(html: string): string {
  const lists: number[] = [];
  return html
  .replace(/<style[\s\S]*?<\/style>/gi, '')
  .replace(/<\/p>\s*<\/li>/gi, '</li>')
  .replace(/<(\/?)(ol|ul|li)\b([^>]*)>/gi, (_, close: string, tag: string, attributes: string) => {
    if (tag.toLowerCase() === 'li') return close ? '\n' : lists.at(-1) ? `${lists[lists.length - 1]++}. ` : '- ';
    if (close) lists.pop(); else lists.push(tag.toLowerCase() === 'ol' ? Number(/\bstart="(\d{1,6})"/i.exec(attributes)?.[1] ?? 1) : 0);
    // A list inside a list item starts on its own line.
    return lists.length > 1 && !close ? '\n' : '';
  })
  .replace(/<\/t[dh]>/gi, ' ')
  .replace(/<a [^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, label: string) => label.trim() === href ? label : `${label} (${href})`)
  .replace(/<br\s*\/?>|<\/(?:p|h[1-6]|blockquote|pre|div|tr)>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&(?:#(\d{1,7})|([a-z]+));/gi, (whole, code?: string, name?: string) => code ? String.fromCodePoint(Math.min(Number(code), 0x10ffff)) : ENTITIES[name!.toLowerCase()] ?? whole)
  .replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
