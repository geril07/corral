import { cloneElement, useId, type ReactElement, type ReactNode } from "react";
import { Field, FieldLabel } from "./field.tsx";

/** Connects the field label to the single control without repeating generated ids. */
export function FormField({
  label,
  children,
}: {
  label: ReactNode;
  children: ReactElement<{ id?: string }>;
}) {
  const id = useId();
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      {cloneElement(children, { id })}
    </Field>
  );
}
