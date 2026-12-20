import { Component, inject } from '@angular/core';
import { ToastService } from '../../services/toast.service';

/** Short message at the bottom, e.g. "Kapitel entfernt · Rückgängig". */
@Component({
  selector: 'app-toast',
  template: `
    <div class="toast-region" role="status" aria-live="polite">
      @if (toasts.current(); as toast) {
        <div class="toast">
          <span class="toast__message">{{ toast.message }}</span>
          @if (toast.actionLabel) {
            <button type="button" class="toast__action" (click)="toasts.runAction()">
              {{ toast.actionLabel }}
            </button>
          }
          <button
            type="button"
            class="toast__close"
            aria-label="Hinweis schliessen"
            (click)="toasts.dismiss()"
          >
            ×
          </button>
        </div>
      }
    </div>
  `,
  styles: `
    .toast-region {
      position: fixed;
      bottom: 1.25rem;
      left: 50%;
      z-index: 1300;
      transform: translateX(-50%);
    }

    .toast {
      display: flex;
      align-items: center;
      gap: 0.75rem;
      padding: 0.55rem 0.6rem 0.55rem 0.95rem;
      border-radius: 0.35rem;
      background: #1a2b36;
      box-shadow: 0 2px 10px rgb(0 0 0 / 25%);
      font-size: 0.8125rem;
      color: #fff;
    }

    .toast__action {
      padding: 0.2rem 0.4rem;
      border: none;
      border-radius: 0.2rem;
      background: transparent;
      font: inherit;
      font-weight: 600;
      color: #8fd0f7;
      cursor: pointer;
    }

    .toast__action:hover,
    .toast__close:hover {
      background: rgb(255 255 255 / 12%);
    }

    .toast__close {
      width: 1.5rem;
      height: 1.5rem;
      padding: 0;
      border: none;
      border-radius: 0.2rem;
      background: transparent;
      font-size: 1rem;
      color: #c5d3dc;
      cursor: pointer;
    }
  `,
})
export class ToastComponent {
  protected readonly toasts = inject(ToastService);
}
