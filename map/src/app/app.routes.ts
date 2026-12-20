import { Routes } from '@angular/router';

/**
 * Every book entry has its own URL. There is no router outlet: the shell shows the map, the
 * tour details or a chapter from BookNavigationService, which reads the URL.
 */
export const routes: Routes = [
  { path: '', pathMatch: 'full', children: [] },
  { path: 'tour/:id', children: [] },
  { path: 'kapitel/:id', children: [] },
  { path: '**', redirectTo: '' },
];
