import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import {
  sortableKeyboardCoordinates,
  SortableContext,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { GripVertical } from "lucide-react";
import type { ReactNode } from "react";

export function SortableRows({
  ids,
  onReorder,
  children,
}: {
  ids: string[];
  onReorder: (from: number, to: number) => void;
  children: ReactNode;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      onDragEnd={({ active, over }) => {
        if (!over || active.id === over.id) return;
        const from = ids.indexOf(String(active.id));
        const to = ids.indexOf(String(over.id));
        if (from >= 0 && to >= 0) onReorder(from, to);
      }}
    >
      <SortableContext items={ids} strategy={verticalListSortingStrategy}>
        {children}
      </SortableContext>
    </DndContext>
  );
}

export function SortableRow({
  id,
  label,
  selected,
  children,
}: {
  id: string;
  label: string;
  selected: boolean;
  children: ReactNode;
}) {
  const {
    setNodeRef,
    setActivatorNodeRef,
    attributes,
    listeners,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  return (
    <div
      ref={setNodeRef}
      style={{
        transform: CSS.Translate.toString(transform && { ...transform, x: 0 }),
        transition,
      }}
      className={`visual-sortable-row group/sortable relative flex items-center border-b border-border ps-1 pe-3 ${isDragging ? "z-10 bg-layer-02 shadow-floating" : selected ? "bg-layer-02" : "hover:bg-hover"}`}
      onPointerDown={(event) => {
        if (!(event.target as Element).closest('[role="switch"]'))
          listeners?.onPointerDown?.(event);
      }}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        aria-label={`Reorder ${label}`}
        onKeyDown={(event) => listeners?.onKeyDown?.(event)}
        className="flex h-8 w-4 shrink-0 touch-none cursor-grab items-center justify-center rounded-sm text-faint opacity-0 group-hover/sortable:opacity-100 focus-visible:opacity-100 focus-visible:outline-ring active:cursor-grabbing pointer-coarse:opacity-100"
      >
        <GripVertical aria-hidden className="size-3.5" />
      </button>
      {children}
    </div>
  );
}
