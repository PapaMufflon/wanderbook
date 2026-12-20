import { NgTemplateOutlet } from '@angular/common';
import {
  ChangeDetectorRef,
  Component,
  ElementRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { ResearchItem } from '../../models/route.model';
import {
  DropPlace,
  Outline,
  OutlineEdit,
  OutlineItem,
  change,
  collapsedSummary,
  contains,
  find,
  indent,
  insertAfter,
  mergeWithPrevious,
  move,
  moveTo,
  newItem,
  outdent,
  pastedLines,
  remove,
  split,
  splitLinks,
  visible,
} from '../../utils/outline.utils';

const UNDO_DEPTH = 100;
const DRAG_TYPE = 'application/x-wanderbook-research-line';

/** Key hints, shown as the section label's tooltip. */
export const RESEARCH_KEY_HINTS =
  'Enter neue Zeile · Tab/Shift+Tab einrücken · Ctrl+. falten · Alt+Shift+↑↓ verschieben · Ctrl+Z rückgängig · Esc fertig';

/**
 * Research notes as an outline: nested lines that fold, URLs clickable, one line at a time
 * edited in a text box. Keys follow the usual outliners. Ported from the EcoLogic Dashboard's
 * todo tile, without done boxes, waiting dates and images.
 */
@Component({
  selector: 'app-research-outline',
  imports: [NgTemplateOutlet],
  templateUrl: './research-outline.component.html',
  styleUrl: './research-outline.component.scss',
  host: {
    '[class.research-outline--readonly]': 'readonly()',
    '[attr.aria-busy]': 'readonly() || null',
  },
})
export class ResearchOutlineComponent {
  readonly items = input.required<ResearchItem[]>();
  /** Changing it (e.g. another route) starts a fresh undo history. */
  readonly resetKey = input<string | null>(null);
  /** While set (e.g. the research assistant is editing), the outline can't be changed here. */
  readonly readonly = input(false);
  readonly itemsChange = output<ResearchItem[]>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly changeDetector = inject(ChangeDetectorRef);

  protected readonly root = signal<Outline>([]);
  protected readonly editingId = signal<string | null>(null);
  protected readonly dropMark = signal<{ id: string; place: DropPlace } | null>(null);
  protected readonly draggingId = signal<string | null>(null);

  private undoStack: Outline[] = [];
  private redoStack: Outline[] = [];
  /** The line whose typing the last undo snapshot already covers. */
  private typingIn: string | null = null;
  /** The last outline sent out; the same one coming back in is not a reset. */
  private emitted: Outline | null = null;
  private lastResetKey: string | null = null;
  /** A rebuild is about to move the focus: blur from the old box must not end editing. */
  private focusPending = false;

  constructor() {
    effect(() => {
      const items = this.items();
      const key = this.resetKey();
      untracked(() => {
        if (key !== this.lastResetKey) {
          this.lastResetKey = key;
          this.undoStack = [];
          this.redoStack = [];
          this.typingIn = null;
          this.editingId.set(null);
        }
        if (items !== this.emitted) {
          this.root.set(items);
        }
      });
    });

    effect(() => {
      if (this.readonly()) {
        untracked(() => this.endEdit());
      }
    });
  }

  protected segments(text: string) {
    return splitLinks(text);
  }

  protected summary(item: OutlineItem): string | null {
    return collapsedSummary(item);
  }

  // --- Editing -------------------------------------------------------------------------------

  /** A click on the text edits it with the caret where the click was; a click on a link opens it. */
  protected onTextMouseDown(event: MouseEvent, item: OutlineItem): void {
    if (event.button !== 0 || (event.target as HTMLElement).closest('a')) {
      return;
    }
    event.preventDefault();
    const caret = caretFromPoint(event.currentTarget as HTMLElement, event.clientX, event.clientY);
    this.beginEdit(item.id, caret ?? item.text.length);
  }

  protected beginEdit(id: string, caret: number): void {
    this.editingId.set(id);
    this.focusEditor(id, caret);
  }

  protected onEditorBlur(item: OutlineItem): void {
    if (this.focusPending || this.editingId() !== item.id) {
      return;
    }
    this.endEdit();
  }

  private endEdit(): void {
    this.editingId.set(null);
    this.typingIn = null;
  }

  protected onEditorInput(event: Event, item: OutlineItem): void {
    const text = (event.target as HTMLTextAreaElement).value;
    if (this.typingIn !== item.id) {
      this.remember();
      this.typingIn = item.id;
    }
    this.commit(change(this.root(), item.id, (it) => ({ ...it, text })));
  }

  protected onEditorKeydown(event: KeyboardEvent, item: OutlineItem): void {
    const box = event.target as HTMLTextAreaElement;
    const caret = box.selectionStart;
    const collapsedSelection = box.selectionStart === box.selectionEnd;
    const atStart = collapsedSelection && caret === 0;
    const atEnd = collapsedSelection && caret === box.value.length;
    const ctrl = event.ctrlKey || event.metaKey;
    const key = event.key;

    const run = (action: () => void): void => {
      event.preventDefault();
      action();
    };

    if (key === 'Enter' && !ctrl && !event.shiftKey && !event.altKey) {
      run(() => this.apply(split(this.root(), item.id, caret), caret));
    } else if (key === 'Tab' && !ctrl && !event.altKey) {
      run(() =>
        this.apply(
          event.shiftKey ? outdent(this.root(), item.id) : indent(this.root(), item.id),
          caret,
        ),
      );
    } else if (key === 'Backspace' && atStart && !ctrl && !event.altKey && !event.shiftKey) {
      run(() => this.apply(mergeWithPrevious(this.root(), item.id), 0));
    } else if ((key === 'ArrowUp' || key === 'ArrowDown') && event.altKey && event.shiftKey) {
      run(() => this.apply(move(this.root(), item.id, key === 'ArrowUp'), caret));
    } else if (
      (key === 'ArrowUp' || key === 'ArrowDown') &&
      !ctrl &&
      !event.altKey &&
      !event.shiftKey
    ) {
      // Let the box move within a wrapped line first; leave it only when the caret didn't move.
      const before = caret;
      setTimeout(() => {
        if (
          this.editingId() === item.id &&
          box.selectionStart === before &&
          box.selectionEnd === before
        ) {
          this.navigate(item.id, key === 'ArrowUp' ? -1 : 1, before);
        }
      });
    } else if (key === 'ArrowLeft' && atStart && !ctrl && !event.altKey && !event.shiftKey) {
      if (this.navigate(item.id, -1, Number.MAX_SAFE_INTEGER)) {
        event.preventDefault();
      }
    } else if (key === 'ArrowRight' && atEnd && !ctrl && !event.altKey && !event.shiftKey) {
      if (this.navigate(item.id, 1, 0)) {
        event.preventDefault();
      }
    } else if (ctrl && key === '.') {
      run(() => {
        if (item.children.length > 0) {
          this.setCollapsed(item.id, !item.collapsed);
        }
      });
    } else if (ctrl && !event.altKey && key.toLowerCase() === 'z') {
      run(() => (event.shiftKey ? this.redo() : this.undo()));
    } else if (ctrl && !event.altKey && key.toLowerCase() === 'y') {
      run(() => this.redo());
    } else if (key === 'Escape') {
      run(() => {
        this.endEdit();
        box.blur();
      });
    }
  }

  /** Text with line breaks becomes one line each, below this one (or in its place when it is empty). */
  protected onEditorPaste(event: ClipboardEvent, item: OutlineItem): void {
    const text = event.clipboardData?.getData('text/plain') ?? '';
    if (!text.includes('\n')) {
      return;
    }
    const lines = pastedLines(text).map((line) => newItem(line));
    if (lines.length === 0) {
      return;
    }
    event.preventDefault();
    const current = find(this.root(), item.id);
    const edit = insertAfter(this.root(), item.id, lines);
    const replace = !!current && current.text.length === 0 && current.children.length === 0;
    const root = replace ? remove(edit.root, item.id).root : edit.root;
    this.apply({ root, focus: edit.focus, caret: edit.caret }, Number.MAX_SAFE_INTEGER);
  }

  // --- Folding -------------------------------------------------------------------------------

  protected toggleCollapsed(item: OutlineItem): void {
    this.setCollapsed(item.id, !item.collapsed);
  }

  /** Not an undo step: folding is just looking. */
  private setCollapsed(id: string, collapsed: boolean): void {
    this.commit(change(this.root(), id, (it) => ({ ...it, collapsed: collapsed || undefined })));
    if (collapsed && this.editingId() && this.editingId() !== id) {
      // The line being edited may now be hidden below the folded one.
      const item = find(this.root(), id);
      if (item && contains(item, this.editingId()!)) {
        this.beginEdit(id, item.text.length);
      }
    }
  }

  // --- Outside edits -----------------------------------------------------------------------

  /** Takes an outline changed elsewhere (the research assistant) as one undoable step. */
  applyExternal(items: ResearchItem[]): void {
    if (items === this.root()) {
      return;
    }
    this.remember();
    this.typingIn = null;
    this.emitted = items;
    this.root.set(items);
    const editing = this.editingId();
    if (editing && !find(items, editing)) {
      this.endEdit();
    }
  }

  // --- New line ------------------------------------------------------------------------------

  /** "+ New note": edits the last line if it is still empty, else adds one. */
  add(): void {
    const lines = visible(this.root());
    const last = lines[lines.length - 1];
    if (
      last &&
      last.depth === 0 &&
      last.item.text.length === 0 &&
      last.item.children.length === 0
    ) {
      this.beginEdit(last.item.id, 0);
      return;
    }
    this.apply(insertAfter(this.root(), null, [newItem()]), 0);
  }

  // --- Drag and drop -------------------------------------------------------------------------

  protected onGripDragStart(event: DragEvent, item: OutlineItem): void {
    if (!event.dataTransfer) {
      return;
    }
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(DRAG_TYPE, item.id);
    event.dataTransfer.setData('text/plain', item.text);
    const line = (event.target as HTMLElement).closest('.research-outline__line');
    if (line) {
      event.dataTransfer.setDragImage(line, 12, 12);
    }
    this.draggingId.set(item.id);
  }

  protected onGripDragEnd(): void {
    this.draggingId.set(null);
    this.dropMark.set(null);
  }

  protected onLineDragOver(event: DragEvent, target: OutlineItem): void {
    const place = this.dropPlaceOf(event, target);
    if (!place) {
      return;
    }
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    const mark = this.dropMark();
    if (mark?.id !== target.id || mark.place !== place) {
      this.dropMark.set({ id: target.id, place });
    }
  }

  protected onLineDragLeave(event: DragEvent, target: OutlineItem): void {
    const line = event.currentTarget as HTMLElement;
    if (!line.contains(event.relatedTarget as Node | null) && this.dropMark()?.id === target.id) {
      this.dropMark.set(null);
    }
  }

  protected onLineDrop(event: DragEvent, target: OutlineItem): void {
    const place = this.dropPlaceOf(event, target);
    const dragged = this.draggingId();
    this.dropMark.set(null);
    this.draggingId.set(null);
    if (!place || !dragged) {
      return;
    }
    event.preventDefault();
    this.apply(
      { ...moveTo(this.root(), dragged, target.id, place), focus: this.editingId() },
      Number.MAX_SAFE_INTEGER,
    );
  }

  /**
   * The upper half of a line drops above it, the lower half below it, or as the first child
   * when its children are showing. Null for the dragged line itself and its children.
   */
  private dropPlaceOf(event: DragEvent, target: OutlineItem): DropPlace | null {
    const draggedId = this.draggingId();
    if (!draggedId || !event.dataTransfer?.types.includes(DRAG_TYPE)) {
      return null;
    }
    const dragged = find(this.root(), draggedId);
    if (!dragged || contains(dragged, target.id)) {
      return null;
    }
    const line = event.currentTarget as HTMLElement;
    const rect = line.getBoundingClientRect();
    if (event.clientY < rect.top + rect.height / 2) {
      return 'before';
    }
    return target.children.length > 0 && !target.collapsed ? 'firstChild' : 'after';
  }

  // --- Undo ----------------------------------------------------------------------------------

  private undo(): void {
    const previous = this.undoStack.pop();
    if (!previous) {
      return;
    }
    this.redoStack.push(this.root());
    this.restored(previous);
  }

  private redo(): void {
    const next = this.redoStack.pop();
    if (!next) {
      return;
    }
    this.undoStack.push(this.root());
    this.restored(next);
  }

  private restored(root: Outline): void {
    this.typingIn = null;
    this.commit(root);
    const editing = this.editingId();
    if (editing && find(root, editing) && visible(root).some((line) => line.item.id === editing)) {
      this.focusEditor(editing, Number.MAX_SAFE_INTEGER);
    } else {
      this.endEdit();
    }
  }

  private remember(): void {
    this.undoStack.push(this.root());
    if (this.undoStack.length > UNDO_DEPTH) {
      this.undoStack.shift();
    }
    this.redoStack = [];
  }

  // --- Plumbing ------------------------------------------------------------------------------

  private apply(edit: OutlineEdit, caret: number): void {
    if (edit.root === this.root()) {
      if (edit.focus === this.editingId()) {
        return;
      }
    } else {
      this.remember();
      this.commit(edit.root);
    }
    this.typingIn = null;
    if (edit.focus) {
      this.editingId.set(edit.focus);
      this.focusEditor(edit.focus, edit.caret ?? caret);
    } else {
      this.endEdit();
    }
  }

  private commit(root: Outline): void {
    this.root.set(root);
    this.emitted = root;
    this.itemsChange.emit(root as ResearchItem[]);
  }

  /** ↑/↓ and ←/→ past the end of a line; false at the first or last line. */
  private navigate(id: string, direction: -1 | 1, caret: number): boolean {
    const lines = visible(this.root());
    const at = lines.findIndex((line) => line.item.id === id);
    const target = at < 0 ? undefined : lines[at + direction];
    if (!target) {
      return false;
    }
    this.typingIn = null;
    this.beginEdit(target.item.id, caret);
    return true;
  }

  /**
   * Renders and focuses the line's box right away, the caret clamped to its text: keys typed
   * right after Enter or Tab must land in the new box, not in the one that is going away.
   */
  private focusEditor(id: string, caret: number): void {
    this.focusPending = true;
    try {
      this.changeDetector.detectChanges();
    } finally {
      this.focusPending = false;
    }
    const box = this.host.nativeElement.querySelector<HTMLTextAreaElement>(
      `textarea[data-line-id="${CSS.escape(id)}"]`,
    );
    if (!box) {
      return;
    }
    box.focus();
    const at = Math.min(caret, box.value.length);
    box.setSelectionRange(at, at);
  }
}

/** The character offset under the pointer within `container`'s text, or null when unknown. */
function caretFromPoint(container: HTMLElement, x: number, y: number): number | null {
  const doc = container.ownerDocument as Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
  };
  let node: Node | null = null;
  let offset = 0;
  const position = doc.caretPositionFromPoint?.(x, y);
  if (position) {
    node = position.offsetNode;
    offset = position.offset;
  } else {
    const range = doc.caretRangeFromPoint?.(x, y);
    if (range) {
      node = range.startContainer;
      offset = range.startOffset;
    }
  }
  if (!node || !container.contains(node)) {
    return null;
  }
  const range = doc.createRange();
  range.setStart(container, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}
