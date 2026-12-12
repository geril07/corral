import { toast } from "../../common/ui/index.ts";

export function reportFailure(message: string) {
  toast.add({ title: message, type: "error", priority: "high" });
}
