import { Component, ViewEncapsulation, computed, input } from '@angular/core';
import { renderMarkdown } from '../../utils/markdown.utils';

/**
 * Read-only rendering of Markdown text. The HTML goes through `[innerHTML]`, so Angular's
 * sanitizer strips scripts, event handlers and unsafe URLs.
 */
@Component({
  selector: 'app-markdown-preview',
  template: `
    @if (text().trim()) {
      <div [innerHTML]="html()"></div>
    } @else {
      <p class="markdown-preview__empty">{{ emptyLabel() }}</p>
    }
  `,
  styleUrl: './markdown-preview.component.scss',
  encapsulation: ViewEncapsulation.None,
  host: {
    class: 'markdown-preview',
    tabindex: '0',
    role: 'region',
    '[attr.aria-label]': 'label()',
  },
})
export class MarkdownPreviewComponent {
  readonly text = input.required<string>();
  readonly label = input('Article preview');
  readonly emptyLabel = input('Nothing to preview yet.');

  protected readonly html = computed(() => renderMarkdown(this.text()));
}
