import { Component } from '@angular/core';
import { HutMapComponent } from './components/hut-map/hut-map.component';

@Component({
  selector: 'app-root',
  imports: [HutMapComponent],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {}
