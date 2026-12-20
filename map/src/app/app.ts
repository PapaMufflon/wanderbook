import { Component, computed, inject } from '@angular/core';
import { BookSidebarComponent } from './components/book-sidebar/book-sidebar.component';
import { ChapterEditorComponent } from './components/chapter-editor/chapter-editor.component';
import { ConfirmDialogComponent } from './components/confirm-dialog/confirm-dialog.component';
import { HutMapComponent } from './components/hut-map/hut-map.component';
import { ToastComponent } from './components/toast/toast.component';
import { BookNavigationService } from './services/book-navigation.service';

/** Left: the book's table of contents. Right: map, tour details or a text chapter. */
@Component({
  selector: 'app-root',
  imports: [
    BookSidebarComponent,
    ChapterEditorComponent,
    ConfirmDialogComponent,
    HutMapComponent,
    ToastComponent,
  ],
  templateUrl: './app.html',
  styleUrl: './app.scss',
})
export class App {
  protected readonly navigation = inject(BookNavigationService);
  protected readonly chapterId = computed(() => {
    const selection = this.navigation.selection();
    return selection.kind === 'chapter' ? selection.id : null;
  });
}
