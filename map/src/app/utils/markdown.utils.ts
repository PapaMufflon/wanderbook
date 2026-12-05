import { marked } from 'marked';

/**
 * Renders article Markdown to HTML for the preview. The result is bound with `[innerHTML]`,
 * so Angular's sanitizer strips scripts, event handlers and unsafe URLs.
 */
export function renderMarkdown(text: string): string {
  return marked.parse(text, { async: false, gfm: true, breaks: true });
}
