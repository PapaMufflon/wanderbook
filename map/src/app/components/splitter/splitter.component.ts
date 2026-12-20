import { Component, HostBinding, HostListener, effect, input, output, untracked } from '@angular/core';

const KEY_STEP = 16;
const KEY_STEP_LARGE = 64;
/** px a drag has to go past the limit before the section collapses, so it doesn't happen by accident. */
const COLLAPSE_SNAP = 48;

/** The section before the divider (above / left) or the one after it (below / right). */
export type SplitterSide = 'before' | 'after';

/**
 * A draggable divider between two sections. It doesn't size anything itself: it reports the
 * new size of the section before it (above for `row`, left for `column`) and the parent applies it.
 *
 * Sections that may collapse (`collapsible`) do so when the divider is dragged well past the
 * limit, or moved once more with the arrow keys at the limit; dragging back out restores them.
 * Projected content (e.g. a restore button) sits on the line.
 */
@Component({
  selector: 'app-splitter',
  template: '<span class="splitter__line" aria-hidden="true"></span><ng-content />',
  styleUrl: './splitter.component.scss',
})
export class SplitterComponent {
  /** `row`: a horizontal line between sections stacked on top of each other. */
  readonly orientation = input<'row' | 'column'>('row');
  /** Current size of the section before the divider, in px. */
  readonly size = input.required<number>();
  readonly min = input(0);
  readonly max = input(Number.POSITIVE_INFINITY);
  readonly label = input('Resize');
  /** Which sides may collapse to nothing. */
  readonly collapsible = input<readonly SplitterSide[]>([]);
  /** The side that is collapsed right now, if any. */
  readonly collapsed = input<SplitterSide | null>(null);

  readonly sizeChange = output<number>();
  /** Double-click: back to the default size. */
  readonly reset = output<void>();
  /** The divider went past the limit on a collapsible side. */
  readonly collapse = output<SplitterSide>();

  private drag: { pointerId: number; start: number; startSize: number } | null = null;
  /**
   * The size last reported, until the parent's new `size` comes back: key presses quicker than
   * a render then build on each other instead of all starting from the same old size.
   */
  private reported: { size: number; side: SplitterSide | null } | null = null;

  constructor() {
    effect(() => {
      this.size();
      this.collapsed();
      untracked(() => (this.reported = null));
    });
  }

  private current(): number {
    return this.reported?.size ?? this.size();
  }

  private currentSide(): SplitterSide | null {
    return this.reported ? this.reported.side : this.collapsed();
  }

  @HostBinding('attr.role') protected readonly role = 'separator';
  @HostBinding('attr.tabindex') protected readonly tabindex = 0;

  @HostBinding('attr.aria-orientation')
  protected get ariaOrientation(): string {
    // A row divider is a horizontal line.
    return this.orientation() === 'row' ? 'horizontal' : 'vertical';
  }

  @HostBinding('attr.aria-label')
  protected get ariaLabel(): string {
    return this.label();
  }

  @HostBinding('attr.aria-valuenow')
  protected get ariaValueNow(): number {
    return Math.round(this.size());
  }

  @HostBinding('class.splitter--row')
  protected get isRow(): boolean {
    return this.orientation() === 'row';
  }

  @HostBinding('class.splitter--column')
  protected get isColumn(): boolean {
    return this.orientation() === 'column';
  }

  @HostBinding('class.splitter--dragging')
  protected get isDragging(): boolean {
    return this.drag !== null;
  }

  @HostListener('pointerdown', ['$event'])
  protected onPointerDown(event: PointerEvent): void {
    // Buttons on the line (restore) are clicked, not dragged.
    if (event.button !== 0 || (event.target as Element).closest('button')) {
      return;
    }
    const host = event.currentTarget as HTMLElement;
    host.setPointerCapture(event.pointerId);
    this.drag = { pointerId: event.pointerId, start: this.coordinate(event), startSize: this.size() };
    event.preventDefault();
  }

  @HostListener('pointermove', ['$event'])
  protected onPointerMove(event: PointerEvent): void {
    if (!this.drag || event.pointerId !== this.drag.pointerId) {
      return;
    }
    this.emit(this.drag.startSize + this.coordinate(event) - this.drag.start, COLLAPSE_SNAP);
  }

  @HostListener('pointerup', ['$event'])
  @HostListener('pointercancel', ['$event'])
  protected onPointerUp(event: PointerEvent): void {
    if (!this.drag || event.pointerId !== this.drag.pointerId) {
      return;
    }
    (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    this.drag = null;
  }

  @HostListener('dblclick', ['$event'])
  protected onDoubleClick(event: MouseEvent): void {
    if ((event.target as Element).closest('button')) {
      return;
    }
    this.reset.emit();
  }

  @HostListener('keydown', ['$event'])
  protected onKeydown(event: KeyboardEvent): void {
    if ((event.target as Element).closest('button')) {
      return;
    }
    const step = event.shiftKey ? KEY_STEP_LARGE : KEY_STEP;
    const [less, more] = this.orientation() === 'row' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
    // From a collapsed side, one step the other way brings the section back at its limit.
    const side = this.currentSide();
    const base =
      side === 'before' ? this.min() - step : side === 'after' ? this.max() + step : this.current();
    if (event.key === less) {
      this.emit(base - step, 0);
    } else if (event.key === more) {
      this.emit(base + step, 0);
    } else if (event.key === 'Home') {
      this.emit(this.min(), 0);
    } else if (event.key === 'End' && Number.isFinite(this.max())) {
      this.emit(this.max(), 0);
    } else {
      return;
    }
    event.preventDefault();
  }

  private coordinate(event: PointerEvent): number {
    return this.orientation() === 'row' ? event.clientY : event.clientX;
  }

  /** Collapses a side when `size` is more than `snap` past its limit, else reports the clamped size. */
  private emit(size: number, snap: number): void {
    const min = this.min();
    const max = Math.max(min, this.max());
    const side: SplitterSide | null =
      size < min - snap ? 'before' : size > max + snap ? 'after' : null;
    if (side && this.collapsible().includes(side)) {
      if (this.currentSide() !== side) {
        // On the way here the drag passed the limit; keep the size it started with for the restore.
        const start = this.drag?.startSize;
        if (start !== undefined && start >= min && start <= max && start !== this.size()) {
          this.sizeChange.emit(start);
        }
        this.reported = { size: this.current(), side };
        this.collapse.emit(side);
      }
      return;
    }
    const clamped = Math.min(Math.max(size, min), max);
    if (clamped !== this.current() || this.currentSide()) {
      this.reported = { size: clamped, side: null };
      this.sizeChange.emit(clamped);
    }
  }
}
