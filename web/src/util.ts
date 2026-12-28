import { marked } from 'marked';
import DOMPurify from 'dompurify';

marked.setOptions({ gfm: true, breaks: false });

export function renderMarkdown(source: string): string {
  const html = marked.parse(source, { async: false }) as string;
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}

export type Heading = { level: number; text: string; line: number };

export function outline(source: string): Heading[] {
  const headings: Heading[] = [];
  let inFence = false;
  source.split('\n').forEach((line, index) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence) return;
    const match = /^(#{1,6})\s+(.*)$/.exec(line);
    if (match) {
      headings.push({ level: match[1].length, text: match[2].replace(/[*_`~]/g, '').trim(), line: index });
    }
  });
  return headings;
}

export function documentStats(source: string) {
  const words = source.trim() ? source.trim().split(/\s+/).length : 0;
  const chars = source.length;
  const lines = source ? source.split('\n').length : 0;
  const tasks = (source.match(/^\s*[-*]\s+\[[ xX]\]/gm) || []).length;
  const doneTasks = (source.match(/^\s*[-*]\s+\[[xX]\]/gm) || []).length;
  const links = (source.match(/\[[^\]]*\]\([^)]+\)/g) || []).length;
  const headings = outline(source).length;
  const readingMinutes = Math.max(1, Math.round(words / 220));
  return { words, chars, lines, tasks, doneTasks, links, headings, readingMinutes };
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function relativeTime(timestamp: number): string {
  const diff = Date.now() - timestamp;
  if (!Number.isFinite(diff)) return '';
  if (diff < 60_000) return "à l'instant";
  if (diff < 3_600_000) return `il y a ${Math.round(diff / 60_000)} min`;
  if (diff < 86_400_000) return `il y a ${Math.round(diff / 3_600_000)} h`;
  return new Date(timestamp).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}
