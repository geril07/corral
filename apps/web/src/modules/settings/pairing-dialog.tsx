import type { PairingCodeInfo, ServerEndpointInfo } from "@corral/protocol/rpc";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useAttempt } from "../../common/hooks/use-attempt.ts";
import { useNow } from "../../common/hooks/use-now.ts";
import { copyText } from "../../common/lib/clipboard.ts";
import {
  Button,
  Combobox,
  ComboboxButton,
  ComboboxContent,
  ComboboxItem,
  ComboboxList,
  FormError,
  QrCode,
  TaskDialog,
  toast,
} from "../../common/ui/index.ts";

function formatRemaining(now: number, expiresAt: number): string {
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function endpointLabel(endpoint: ServerEndpointInfo): string {
  if (endpoint.kind === "https-domain") return endpoint.label;
  return `${endpoint.kind === "tailscale" ? "Tailscale" : "LAN"} · ${endpoint.label}`;
}

/** One toast is the copy answer; a refusal is high priority, so the region announces it at once. */
async function copyLabeledText(label: string, value: string): Promise<void> {
  const outcome = await copyText(value, `${label} copied`);
  const failed = outcome.outcome === "refused";
  toast.add({
    title: outcome.message,
    type: failed ? "error" : "success",
    priority: failed ? "high" : "low",
    timeout: 3000,
  });
}

export function PairingDialog({
  endpoints,
  accessSupported,
  loadPairingCode,
  onClose,
}: {
  endpoints: readonly ServerEndpointInfo[];
  accessSupported: boolean;
  loadPairingCode: () => Promise<PairingCodeInfo>;
  onClose: () => void;
}) {
  const now = useNow(1000);
  const [pairing, setPairing] = useState<PairingCodeInfo | undefined>(undefined);
  const [selectedOrigin, setSelectedOrigin] = useState<string | undefined>(
    () => endpoints[0]?.origin,
  );
  const { run, pending, message: error } = useAttempt();
  const closed = useRef(false);
  // The mount effect must mint one code, not one per loader identity. Any caller whose api reads
  // return fresh proxies (oRPC does) can hand over a new loader on every render, and a request
  // keyed on it would loop: request, render, request. A retry uses the latest loader.
  const loadLatest = useRef(loadPairingCode);
  useLayoutEffect(() => {
    loadLatest.current = loadPairingCode;
  });
  const request = useCallback(() => {
    void run(async () => {
      setPairing(undefined);
      const code = await loadLatest.current();
      if (!closed.current) setPairing(code);
    });
  }, [run]);
  useEffect(() => {
    closed.current = false;
    request();
    return () => {
      closed.current = true;
    };
  }, [request]);
  const loading = pending || (pairing === undefined && error === undefined);
  const expired = pairing !== undefined && now >= pairing.expiresAt;

  // The endpoints can change while the dialog stays open (a domain removed elsewhere). Falling
  // back to the first endpoint keeps the picker, QR and copy link on one address. The choice
  // survives a new code: it names the address the user wants, not anything about the code.
  const selectedEndpoint =
    endpoints.find((endpoint) => endpoint.origin === selectedOrigin) ?? endpoints[0];
  const codeOrigin =
    pairing !== undefined && pairing.url !== null ? new URL(pairing.url).origin : undefined;
  const targetOrigin = selectedEndpoint?.origin ?? codeOrigin;
  const activeUrl =
    pairing === undefined
      ? undefined
      : targetOrigin === undefined
        ? (pairing.url ?? undefined)
        : `${targetOrigin}/#/pair?code=${pairing.code}`;

  return (
    <TaskDialog
      title="Pair device"
      onClose={onClose}
      // The exit animation keeps the dialog mounted for another 200 ms; drop a pending answer as
      // soon as the user asks to close, not only when the unmount cleanup runs.
      beforeClose={() => {
        closed.current = true;
        return true;
      }}
    >
      {loading ? (
        <div className="flex flex-col items-center gap-4">
          <p className="m-0 text-sm text-muted-foreground" role="status">
            Generating...
          </p>
        </div>
      ) : pairing === undefined ? (
        <div className="flex flex-col items-center gap-3">
          {error !== undefined && <FormError>{error}</FormError>}
          <Button onClick={request}>Retry</Button>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-4">
          {endpoints.length > 1 && (
            <div className="flex w-full flex-col gap-1">
              <span className="text-xs text-muted-foreground">Reach via</span>
              <Combobox
                items={endpoints.map((endpoint) => endpoint.origin)}
                value={selectedEndpoint?.origin ?? null}
                onValueChange={(value) => {
                  if (typeof value === "string") setSelectedOrigin(value);
                }}
              >
                <ComboboxButton layout="bounded" size="default" aria-label="Reach via">
                  {selectedEndpoint === undefined
                    ? "Choose an address"
                    : endpointLabel(selectedEndpoint)}
                </ComboboxButton>
                <ComboboxContent align="start" layout="anchor">
                  <ComboboxList>
                    {endpoints.map((endpoint) => (
                      <ComboboxItem key={endpoint.origin} value={endpoint.origin}>
                        {endpointLabel(endpoint)}
                      </ComboboxItem>
                    ))}
                  </ComboboxList>
                </ComboboxContent>
              </Combobox>
            </div>
          )}

          {activeUrl !== undefined ? (
            <div className="flex flex-col items-center gap-1">
              <QrCode value={activeUrl} />
              {targetOrigin !== undefined && (
                <code className="font-mono text-xs text-muted-foreground">{targetOrigin}</code>
              )}
            </div>
          ) : (
            <p className="m-0 text-xs leading-relaxed text-muted-foreground">
              {accessSupported
                ? "No pairing link is available while listening locally only. Add an HTTPS domain above, or start the server with --host 0.0.0.0."
                : "No pairing link is available while listening locally only. Start the server with --host 0.0.0.0 or --public-url to include a link."}
            </p>
          )}

          <div className="flex flex-col items-center gap-1">
            <code className="font-mono text-base">{pairing.code}</code>
            <p className="m-0 text-xs text-muted-foreground" role="status">
              {expired ? "Code expired" : `Expires in ${formatRemaining(now, pairing.expiresAt)}`}
            </p>
          </div>

          <div className="flex flex-wrap justify-center gap-2">
            {expired ? (
              <Button onClick={request}>Generate new code</Button>
            ) : (
              <>
                {activeUrl !== undefined && (
                  <Button variant="outline" onClick={() => void copyLabeledText("Link", activeUrl)}>
                    Copy link
                  </Button>
                )}
                <Button
                  variant="outline"
                  onClick={() => void copyLabeledText("Code", pairing.code)}
                >
                  Copy code
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </TaskDialog>
  );
}
