import { Injectable, signal } from '@angular/core';

export interface Toast {
  id: number;
  message: string;
  actionLabel?: string;
  action?: () => void;
}

const DEFAULT_DURATION_MS = 8000;

/** One short message at a time, optionally with an action such as "Rückgängig". */
@Injectable({ providedIn: 'root' })
export class ToastService {
  readonly current = signal<Toast | null>(null);
  private nextId = 1;
  private timer: ReturnType<typeof setTimeout> | undefined;

  show(message: string, options: { actionLabel?: string; action?: () => void; durationMs?: number } = {}): void {
    clearTimeout(this.timer);
    const toast: Toast = { id: this.nextId++, message, actionLabel: options.actionLabel, action: options.action };
    this.current.set(toast);
    this.timer = setTimeout(() => this.dismiss(toast.id), options.durationMs ?? DEFAULT_DURATION_MS);
  }

  runAction(): void {
    const toast = this.current();
    this.dismiss();
    toast?.action?.();
  }

  dismiss(id?: number): void {
    if (id === undefined || this.current()?.id === id) {
      clearTimeout(this.timer);
      this.current.set(null);
    }
  }
}
