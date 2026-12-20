import { Component, ElementRef, Injector, afterNextRender, effect, inject } from '@angular/core';
import { ConfirmService } from '../../services/confirm.service';

/** Modal yes/no question; the title names what it is about. Styled like the route name dialog. */
@Component({
  selector: 'app-confirm-dialog',
  template: `
    @if (confirm.pending(); as request) {
      <div class="confirm-backdrop" role="presentation" (click)="confirm.answer(false)">
        <div
          class="confirm"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="confirm-title"
          aria-describedby="confirm-message"
          (click)="$event.stopPropagation()"
          (keydown.escape)="confirm.answer(false)"
        >
          <h2 id="confirm-title" class="confirm__title">{{ request.title }}</h2>
          <p id="confirm-message" class="confirm__message">{{ request.message }}</p>
          <div class="confirm__actions">
            <button
              type="button"
              class="confirm__btn confirm__btn--primary"
              [class.confirm__btn--danger]="request.danger"
              (click)="confirm.answer(true)"
            >
              {{ request.confirmLabel }}
            </button>
            <button type="button" class="confirm__btn confirm__cancel" (click)="confirm.answer(false)">
              Abbrechen
            </button>
          </div>
        </div>
      </div>
    }
  `,
  styles: `
    .confirm-backdrop {
      position: fixed;
      inset: 0;
      z-index: 1250;
      display: flex;
      align-items: center;
      justify-content: center;
      background: rgb(0 0 0 / 35%);
    }

    .confirm {
      width: min(24rem, calc(100% - 2rem));
      padding: 1rem;
      border-radius: 0.35rem;
      background: #fff;
      box-shadow: 0 4px 16px rgb(0 0 0 / 20%);
    }

    .confirm__title {
      margin: 0;
      font-size: 1rem;
      color: #1a2b36;
      overflow-wrap: anywhere;
    }

    .confirm__message {
      margin: 0.6rem 0 0;
      font-size: 0.8125rem;
      line-height: 1.45;
      color: #3d5160;
    }

    .confirm__actions {
      display: flex;
      gap: 0.5rem;
      margin-top: 0.95rem;
    }

    .confirm__btn {
      padding: 0.45rem 0.75rem;
      border: 1px solid #c5d3dc;
      border-radius: 0.25rem;
      background: #fff;
      font-size: 0.8125rem;
      cursor: pointer;
    }

    .confirm__btn--primary {
      border-color: #3d9fd9;
      background: #3d9fd9;
      color: #fff;
    }

    .confirm__btn--danger {
      border-color: #a12828;
      background: #a12828;
    }
  `,
})
export class ConfirmDialogComponent {
  protected readonly confirm = inject(ConfirmService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  constructor() {
    // Focus "Abbrechen" first, so Enter right after a click doesn't delete by accident.
    effect(() => {
      if (this.confirm.pending()) {
        afterNextRender(
          () => this.host.nativeElement.querySelector<HTMLElement>('.confirm__cancel')?.focus(),
          { injector: this.injector },
        );
      }
    });
  }
}
