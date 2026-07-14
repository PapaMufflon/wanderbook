import { Component, computed, input } from '@angular/core';

@Component({
  selector: 'app-map-progress-overlay',
  templateUrl: './map-progress-overlay.component.html',
  styleUrl: './map-progress-overlay.component.scss',
})
export class MapProgressOverlayComponent {
  readonly message = input('Loading…');
  readonly progress = input<number | null>(null);

  protected readonly progressPercent = computed(() => {
    const value = this.progress();
    return value == null ? 0 : Math.round(value * 100);
  });
}
