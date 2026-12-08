import { PairingError, redeemPairingCode } from "@corral/client/auth-client";
import { useState } from "react";
import { Button, ContentLane, FormError, FormField, Input } from "../../common/ui/index.ts";

export function formatPairingError(error: unknown): string {
  if (error instanceof PairingError) {
    if (error.status === 429) {
      return error.retryAfterSeconds !== undefined
        ? `Too many attempts. Try again in ${error.retryAfterSeconds} s.`
        : "Too many attempts. Try again shortly.";
    }
    if (error.status === 401 || error.status === 400) {
      return "Invalid or expired pairing code.";
    }
    return `Pairing failed (${error.code}).`;
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "Could not reach the server.";
}

export interface PairingScreenProps {
  httpOrigin: string;
  initialError?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  onPaired: () => void;
}

export function PairingScreen({
  httpOrigin,
  initialError,
  fetchImpl,
  onPaired,
}: PairingScreenProps) {
  const [code, setCode] = useState("");
  const [deviceName, setDeviceName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | undefined>(initialError);

  const trimmed = code.trim();
  const trimmedName = deviceName.trim();

  async function submit() {
    if (trimmed === "" || submitting) return;
    setSubmitting(true);
    setError(undefined);
    try {
      await redeemPairingCode(
        httpOrigin,
        { code: trimmed, ...(trimmedName.length > 0 ? { deviceName: trimmedName } : {}) },
        fetchImpl,
      );
      onPaired();
    } catch (caught) {
      setError(formatPairingError(caught));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 items-start justify-center overflow-y-auto p-6 sm:items-center">
      <ContentLane className="visual-notice gap-4 p-6">
        <div className="visual-card-header">
          <p className="visual-card-eyebrow">Corral</p>
          <h1 className="visual-card-title">Pair this device</h1>
        </div>
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <FormField label="Pairing code">
            <Input
              value={code}
              onChange={(event) => {
                setCode(event.target.value);
                if (error !== undefined) setError(undefined);
              }}
              aria-invalid={error !== undefined}
              placeholder="XXXX-XXXX-XXXX"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="characters"
              spellCheck={false}
              autoFocus
              disabled={submitting}
            />
          </FormField>
          <FormField label="Device name">
            <Input
              value={deviceName}
              onChange={(event) => setDeviceName(event.target.value)}
              placeholder="Optional (e.g. Work iPhone)"
              maxLength={64}
              autoComplete="off"
              disabled={submitting}
            />
          </FormField>
          {error !== undefined && <FormError>{error}</FormError>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={trimmed === "" || submitting}>
              {submitting ? "Connecting..." : "Connect"}
            </Button>
          </div>
        </form>
      </ContentLane>
    </div>
  );
}
