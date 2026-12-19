import { Switch as Primitive } from "@base-ui/react/switch";

export function Switch(
  props: Pick<Primitive.Root.Props, "aria-label" | "checked" | "onCheckedChange" | "disabled">,
) {
  return (
    <Primitive.Root
      {...props}
      className="inline-flex h-4 w-7 shrink-0 items-center rounded-full bg-layer-03 p-0.5 ring-1 ring-inset ring-border data-checked:bg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-disabled:opacity-50"
    >
      <Primitive.Thumb className="size-3 rounded-full bg-muted-foreground data-checked:translate-x-3 data-checked:bg-primary-foreground transition-transform duration-(--motion-control) ease-enter motion-reduce:transition-none" />
    </Primitive.Root>
  );
}
