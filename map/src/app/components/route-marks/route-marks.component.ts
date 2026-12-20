import { Component, input, output } from '@angular/core';
import {
  ROUTE_MARK_KEYS,
  RouteMarkKey,
  RouteMarks,
  routeMarkLabel,
} from '../../models/route.model';

@Component({
  selector: 'app-route-marks',
  templateUrl: './route-marks.component.html',
  styleUrl: './route-marks.component.scss',
})
export class RouteMarksComponent {
  readonly marks = input.required<RouteMarks>();
  readonly disabled = input(false);
  /** Which marks to show; the details header leaves out "text" (it is the status there). */
  readonly keys = input<readonly RouteMarkKey[]>(ROUTE_MARK_KEYS);
  readonly marksChange = output<RouteMarks>();

  protected readonly label = routeMarkLabel;

  protected onToggle(key: RouteMarkKey, checked: boolean): void {
    if (this.disabled()) {
      return;
    }
    this.marksChange.emit({ ...this.marks(), [key]: checked });
  }

  protected onCheckboxChange(key: RouteMarkKey, event: Event): void {
    const target = event.target as HTMLInputElement;
    this.onToggle(key, target.checked);
  }
}
