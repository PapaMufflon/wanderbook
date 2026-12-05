import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown.utils';

describe('renderMarkdown', () => {
  it('renders headings, emphasis and lists', () => {
    const html = renderMarkdown('# Gipfel\n\n**steil** und *schön*\n\n- eins\n- zwei');
    expect(html).toContain('<h1>Gipfel</h1>');
    expect(html).toContain('<strong>steil</strong>');
    expect(html).toContain('<em>schön</em>');
    expect(html).toContain('<li>eins</li>');
  });

  it('keeps single line breaks', () => {
    expect(renderMarkdown('a\nb')).toContain('<br>');
  });

  it('returns an empty string for empty input', () => {
    expect(renderMarkdown('').trim()).toBe('');
  });
});
